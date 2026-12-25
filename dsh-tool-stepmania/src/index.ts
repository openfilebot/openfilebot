/**
 * dsh-tool-stepmania — StepMania / Etterna simfile & pack tools for DeepSeek Harness.
 *
 * Exposes three domain-specialist tools (mounted ONLY in the `acp-stepmania` profile):
 *   1. `stepmania_search`       — Query EtternaOnline pack catalog APIs by keyword/skillset.
 *   2. `stepmania_inspect_pack` — Parse `.sm`/`.ssc` simfiles, verify audio/art assets,
 *                                 check BPMs & chart meters, and produce the canonical
 *                                 Haven filename + <=2048B `payload.x` JSON for Arkiv.
 *   3. `stepmania_package_pack` — Deterministically package a verified StepMania directory
 *                                 into `PackName/SongName/...` inside `{pack}+{scope}+{mode}.smpack.zip`
 *                                 and compute its plaintext SHA-256 for Tier-1 Arkiv dedup.
 *
 * @module dsh-tool-stepmania
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { inspectStepmaniaDirectory, toHavenFieldSlug } from './simfile.ts'

export * from './simfile.ts'

const execFileAsync = promisify(execFile)

export const name = 'tool-stepmania'
export const inject = ['tools'] as const

export interface Config {
  readonly etternaApiUrl?: string
  readonly timeoutMs?: number
}

export const Config: z<Config> = z.object({
  etternaApiUrl: z.string().default('https://api.etternaonline.com/v2/packs'),
  timeoutMs: z.number().default(12_000),
})

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

async function createZipArchive(stagingParentDir: string, folderName: string, outputZipPath: string): Promise<void> {
  mkdirSync(dirname(outputZipPath), { recursive: true })
  if (existsSync(outputZipPath)) rmSync(outputZipPath, { force: true })

  // Prefer `python3 -m zipfile` (guaranteed in Dockerfile.mausbot alongside python3-mutagen)
  // with fallback to `zip -r` if python3 is unavailable.
  const pyScript = [
    'import os, sys, zipfile',
    'src_root, folder, dst = sys.argv[1], sys.argv[2], sys.argv[3]',
    'base = os.path.join(src_root, folder)',
    'files = []',
    'for r, ds, fs in os.walk(base):',
    '    ds.sort(); fs.sort()',
    '    for f in fs:',
    '        full = os.path.join(r, f)',
    '        rel = os.path.relpath(full, src_root).replace("\\\\", "/")',
    '        files.append((full, rel))',
    'with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as zf:',
    '    for full, rel in files:',
    '        zi = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))',
    '        zi.compress_type = zipfile.ZIP_DEFLATED',
    '        zi.external_attr = 0o644 << 16',
    '        with open(full, "rb") as fh:',
    '            zf.writestr(zi, fh.read())',
  ].join('\n')

  try {
    await execFileAsync('python3', ['-c', pyScript, stagingParentDir, folderName, outputZipPath], { timeout: 120_000 })
  } catch (pyErr) {
    try {
      await execFileAsync('zip', ['-r', '-q', outputZipPath, folderName], { cwd: stagingParentDir, timeout: 120_000 })
    } catch (zipErr) {
      const detail = zipErr instanceof Error ? zipErr.message : String(zipErr)
      const pyDetail = pyErr instanceof Error ? pyErr.message : String(pyErr)
      throw new Error(
        `stepmania_package_pack: failed to build zip archive at "${outputZipPath}" (python3 error: ${pyDetail}; zip error: ${detail}) — ensure python3 or zip is installed and outputDir is writable.`,
      )
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  const apiUrl = config.etternaApiUrl ?? 'https://api.etternaonline.com/v2/packs'
  const timeoutMs = config.timeoutMs ?? 12_000

  // ── Tool 1: stepmania_search ─────────────────────────────────────────
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'stepmania_search',
        description:
          'Search public StepMania / Etterna simfile pack catalogs (EtternaOnline API). '
          + 'Pass query (pack name, charter, or skillset keyword) and optional limit (1–25, default 10). '
          + 'Returns numbered hits with pack names, average MSD difficulty ratings, archive sizes, and direct download/mirror URLs. '
          + 'Next: pass a hit\'s downloadUrl to download_file, extract the archive, then inspect with stepmania_inspect_pack; if no hits or catalog fails, fall back to prowlarr_search.',
        parameters: {
          query: {
            type: 'string',
            description: 'Non-empty pack name, charter, or skillset keyword (e.g. "DDR", "ITG", "Otaku", "Stamina").',
          },
          limit: {
            type: 'number',
            description: 'Maximum results to return (integer 1–25; default 10).',
          },
        },
        output: {
          schema: { type: 'string' },
          render(_args: unknown, value: string) {
            return [{ type: 'text', text: value }] as never
          },
        },
        execute: async (args: { query: string; limit?: number }) => {
          const q = String(args.query ?? '').trim()
          if (!q) {
            return 'Provide a non-empty `query` string (e.g. "DDR", "ITG", "Stamina") to search StepMania packs, or call prowlarr_search for torrent indexers.'
          }
          const limit = Math.max(1, Math.min(25, Math.floor(Number(args.limit ?? 10) || 10)))
          try {
            const url = new URL(apiUrl)
            url.searchParams.set('filter[search]', q)
            url.searchParams.set('page[size]', String(limit))
            const res = await fetch(url, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(timeoutMs),
            })
            if (!res.ok) {
              return `EtternaOnline catalog returned HTTP ${res.status}. Fall back to prowlarr_search with query "${q} stepmania" or ask the user for a direct pack URL.`
            }
            const body = (await res.json()) as { data?: Array<Record<string, unknown>> }
            const items = Array.isArray(body?.data) ? body.data.slice(0, limit) : []
            if (items.length === 0) {
              return `No StepMania packs matched "${q}" on EtternaOnline. Try a broader pack keyword or search torrents via prowlarr_search with query "${q} stepmania".`
            }
            let hasDirectDownload = false
            const lines = items.map((entry, idx) => {
              const attrs = (entry['attributes'] ?? entry) as Record<string, unknown>
              const packName = String(attrs['name'] ?? attrs['packname'] ?? `pack-${idx + 1}`)
              const avg = attrs['overall'] ?? attrs['average'] ?? 'n/a'
              const sizeMb = attrs['size'] ? `${Math.round(Number(attrs['size']) / (1024 * 1024))} MB` : 'size unknown'
              const dl = String(attrs['download'] ?? attrs['mirror'] ?? '').trim()
              if (dl) hasDirectDownload = true
              return `${idx + 1}. ${packName} (MSD avg: ${avg}, ${sizeMb})${dl ? `\n   downloadUrl: ${dl}` : ''}`
            })
            const next = hasDirectDownload
              ? 'Next: pass a hit\'s downloadUrl to download_file, extract the archive, then validate with stepmania_inspect_pack before stepmania_package_pack.'
              : `Next: no direct downloadUrl was listed — search prowlarr_search with "${q} stepmania" or ask for a mirror URL.`
            return `StepMania Pack Hits for "${q}" (${items.length}):\n${lines.join('\n')}\n\n${next}`
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return `StepMania catalog probe failed (${msg}). Fall back to prowlarr_search or direct archive URL via download_file.`
          }
        },
        presentCall: args => ({
          card: 'generic',
          title: args?.query ? `Search StepMania packs: ${String(args.query).trim().slice(0, 50)}` : 'Search StepMania packs',
          kind: 'read',
        }),
      }),
    ),
  )

  // ── Tool 2: stepmania_inspect_pack ───────────────────────────────────
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'stepmania_inspect_pack',
        description:
          'Validate an unpacked StepMania pack or song directory on disk BEFORE packaging or sealing. '
          + 'Pass path (unpacked folder, not a .zip file) and optional packName override. '
          + 'Returns JSON with valid flag, song/chart counts, BPM range, difficulty summary, per-song issues, canonical Haven filename, and <=2048B arkivPayloadX (`grp: "haven.game.stepmania"`). '
          + 'Next: if valid is true, call stepmania_package_pack; if valid is false, fix the reported issues or acquire a complete release.',
        parameters: {
          path: {
            type: 'string',
            description: 'Path to the unpacked StepMania pack or song directory (must be an existing directory, not an unextracted archive).',
          },
          packName: {
            type: 'string',
            description: 'Optional human-readable pack title override (defaults to the directory name).',
          },
        },
        output: {
          schema: { type: 'string' },
          render(_args: unknown, value: string) {
            return [{ type: 'text', text: value }] as never
          },
        },
        execute: async (args: { path: string; packName?: string }) => {
          const rawPath = String(args.path ?? '').trim()
          if (!rawPath) {
            throw new Error(
              'stepmania_inspect_pack: path is required — pass the unpacked StepMania pack or song directory path.',
            )
          }
          const target = resolve(rawPath)
          const report = inspectStepmaniaDirectory(target, args.packName)
          const nextStep = report.valid
            ? 'Call stepmania_package_pack with sourceDir and outputDir to build the canonical .smpack.zip and compute sha256Plaintext for Tier-1 Arkiv dedup.'
            : 'Do not package or seal this directory yet — fix the reported issues (missing audio, #BPMS, or playable charts) or acquire a complete pack.'
          return JSON.stringify(
            {
              valid: report.valid,
              packName: report.packName,
              canonicalFilename: report.canonicalFilename,
              arkivGroup: 'haven.game.stepmania',
              contentType: 'application/zip',
              songCount: report.songCount,
              totalCharts: report.totalCharts,
              formats: report.formats,
              stepsTypes: report.stepsTypes,
              bpmRange: report.bpmRange,
              difficultySummary: report.difficultySummary,
              issues: report.issues,
              arkivPayloadX: report.arkivExtraPayload,
              nextStep,
            },
            null,
            2,
          )
        },
        presentCall: args => ({
          card: 'generic',
          title: args?.path ? `Inspect StepMania pack ${basename(String(args.path).trim())}` : 'Inspect StepMania pack',
          kind: 'read',
        }),
      }),
    ),
  )

  // ── Tool 3: stepmania_package_pack ───────────────────────────────────
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'stepmania_package_pack',
        description:
          'Validate and deterministically package an unpacked StepMania directory into `{pack}+{scope}+{mode}.smpack.zip` normalized under `<PackFolder>/<SongFolder>/*` (ready to unzip into StepMania/Etterna `Songs/`). '
          + 'Pass sourceDir (unpacked pack folder), outputDir (destination directory), and optional packName override; refuses invalid packs (missing audio, missing #BPMS, or 0 charts). '
          + 'Returns JSON with archivePath, canonicalFilename, bytes, sha256Plaintext, and arkivPayloadX. '
          + 'Next: dedup via arkiv_query on sha256_ct = sha256Plaintext, then seal (aol_seal if gated), pin (synapse_pin), and catalog (arkiv_create_entity).',
        parameters: {
          sourceDir: {
            type: 'string',
            description: 'Path to the unpacked StepMania pack or single-song directory to validate and package.',
          },
          outputDir: {
            type: 'string',
            description: 'Destination directory where the canonical `.smpack.zip` archive will be written (created if missing).',
          },
          packName: {
            type: 'string',
            description: 'Optional pack folder name override (defaults to sourceDir basename).',
          },
        },
        output: {
          schema: { type: 'string' },
          render(_args: unknown, value: string) {
            return [{ type: 'text', text: value }] as never
          },
        },
        execute: async (args: { sourceDir: string; outputDir: string; packName?: string }) => {
          const rawSrc = String(args.sourceDir ?? '').trim()
          const rawOut = String(args.outputDir ?? '').trim()
          if (!rawSrc) {
            throw new Error(
              'stepmania_package_pack: sourceDir is required — pass the unpacked StepMania pack directory (validate with stepmania_inspect_pack first).',
            )
          }
          if (!rawOut) {
            throw new Error(
              'stepmania_package_pack: outputDir is required — pass the destination directory where the .smpack.zip archive should be written.',
            )
          }
          const src = resolve(rawSrc)
          const outDir = resolve(rawOut)
          if (existsSync(outDir) && !statSync(outDir).isDirectory()) {
            throw new Error(
              `stepmania_package_pack: outputDir "${outDir}" is an existing file, not a directory — pass a directory path instead.`,
            )
          }
          const report = inspectStepmaniaDirectory(src, args.packName)
          if (!report.valid) {
            throw new Error(
              `Refusing to package invalid StepMania pack (${report.issues.join('; ') || 'validation failed'}) — run stepmania_inspect_pack to inspect issues and fix missing audio/#BPMS/charts or source another release.`,
            )
          }

          const stageRoot = mkdtempSync(join(tmpdir(), 'haven-smpack-'))
          try {
            const topFolder = toHavenFieldSlug(report.packName, 'stepmania_pack')
            const packStageDir = join(stageRoot, topFolder)
            mkdirSync(packStageDir, { recursive: true })

            for (const song of report.songs) {
              const songSrcDir = dirname(song.simfilePath)
              const destSongDir = join(packStageDir, basename(songSrcDir))
              cpSync(songSrcDir, destSongDir, { recursive: true })
            }

            const zipPath = join(outDir, report.canonicalFilename)
            await createZipArchive(stageRoot, topFolder, zipPath)
            const bytes = statSync(zipPath).size
            const sha256 = await sha256File(zipPath)

            return JSON.stringify(
              {
                archivePath: zipPath,
                canonicalFilename: report.canonicalFilename,
                bytes,
                sha256Plaintext: sha256,
                arkivGroup: 'haven.game.stepmania',
                contentType: 'application/zip',
                songCount: report.songCount,
                totalCharts: report.totalCharts,
                arkivPayloadX: report.arkivExtraPayload,
                nextStep:
                  'Run arkiv_query by sha256_ct = sha256Plaintext for Tier-1 dedup; if new, seal archivePath with aol_seal (when gated), pin with synapse_pin, and catalog via arkiv_create_entity using arkivGroup and arkivPayloadX.',
              },
              null,
              2,
            )
          } finally {
            rmSync(stageRoot, { recursive: true, force: true })
          }
        },
        presentCall: args => ({
          card: 'generic',
          title: args?.packName
            ? `Package StepMania pack "${String(args.packName).trim()}"`
            : args?.sourceDir
              ? `Package StepMania pack ${basename(String(args.sourceDir).trim())}`
              : 'Package StepMania pack',
          kind: 'execute',
        }),
      }),
    ),
  )
}
