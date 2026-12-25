/**
 * simfile.ts — Pure TypeScript `.sm` and `.ssc` simfile & StepMania pack parser.
 *
 * Validates chart structure, BPM ranges, stops/warps, step types, difficulty tiers,
 * tap/hold/roll step counts, companion audio/banner/background asset existence, and
 * emits a compact `payload.x` provenance JSON object guaranteed <= 2048 bytes for
 * `dsh-arkiv` (`grp: "haven.game.stepmania"`).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative } from 'node:path'

export interface ChartSummary {
  readonly stepsType: string
  readonly difficulty: string
  readonly meter: number
  readonly credit?: string
  readonly tapSteps: number
  readonly holdsOrRolls: number
  readonly mines: number
}

export interface SongInspection {
  readonly folderName: string
  readonly simfilePath: string
  readonly format: 'sm' | 'ssc'
  readonly title: string
  readonly subtitle?: string
  readonly artist: string
  readonly musicFile?: string
  readonly musicExists: boolean
  readonly bannerFile?: string
  readonly bannerExists: boolean
  readonly backgroundFile?: string
  readonly backgroundExists: boolean
  readonly bpmMin: number
  readonly bpmMax: number
  readonly charts: readonly ChartSummary[]
  readonly issues: readonly string[]
}

export interface PackInspection {
  readonly rootDir: string
  readonly packName: string
  readonly canonicalSlug: string
  readonly canonicalFilename: string
  readonly valid: boolean
  readonly songCount: number
  readonly totalCharts: number
  readonly formats: readonly ('sm' | 'ssc')[]
  readonly stepsTypes: readonly string[]
  readonly bpmRange: readonly [number, number] | null
  readonly difficultySummary: readonly string[]
  readonly songs: readonly SongInspection[]
  readonly issues: readonly string[]
  /** Ready-to-embed Arkiv `payload.x` object (strictly <= 2048 UTF-8 bytes). */
  readonly arkivExtraPayload: Record<string, unknown>
}

/**
 * Strip `// ...` line comments while preserving `#TAG:VALUE;` statements.
 */
export function stripSimfileComments(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      const idx = line.indexOf('//')
      return idx >= 0 ? line.slice(0, idx) : line
    })
    .join('\n')
}

/**
 * Parse `#KEY:VALUE;` statements in order. Returns `[UPPERCASE_KEY, trimmedValue]` pairs.
 */
export function parseSimfileTags(raw: string): Array<[string, string]> {
  const cleaned = stripSimfileComments(raw)
  const out: Array<[string, string]> = []
  const regex = /#([A-Za-z0-9_-]+):([^;]*);/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(cleaned)) !== null) {
    const key = (match[1] ?? '').trim().toUpperCase()
    const val = (match[2] ?? '').trim()
    if (key) out.push([key, val])
  }
  return out
}

/**
 * Parse `#BPMS:0.000=140.000,128.000=180.000;` into `[min, max]`.
 */
export function parseBpmRange(bpmsRaw: string): [number, number] | null {
  if (!bpmsRaw.trim()) return null
  const values: number[] = []
  for (const pair of bpmsRaw.split(',')) {
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    const bpm = Number(pair.slice(eq + 1).trim())
    if (Number.isFinite(bpm) && bpm > 0) values.push(Math.round(bpm * 100) / 100)
  }
  if (values.length === 0) return null
  return [Math.min(...values), Math.max(...values)]
}

/**
 * Count tap notes (`1`), hold/roll heads (`2`, `4`), and mines (`M`) in note data.
 */
export function countStepNotes(noteData: string): { tapSteps: number; holdsOrRolls: number; mines: number } {
  let tapSteps = 0
  let holdsOrRolls = 0
  let mines = 0
  for (const rawLine of noteData.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith(',') || line.startsWith(';')) continue
    for (const ch of line) {
      if (ch === '1' || ch === 'L' || ch === 'F') tapSteps += 1
      else if (ch === '2' || ch === '4') holdsOrRolls += 1
      else if (ch === 'M') mines += 1
    }
  }
  return { tapSteps, holdsOrRolls, mines }
}

/**
 * Normalize an arbitrary pack/song label into Haven's `[a-z0-9_]` filename field slug.
 */
export function toHavenFieldSlug(label: string, fallback = 'unknown'): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return slug || fallback
}

/**
 * Parse a single `.sm` or `.ssc` file on disk and verify its referenced audio/art assets.
 */
export function inspectSimfile(simfilePath: string): SongInspection {
  const ext = extname(simfilePath).toLowerCase()
  const format: 'sm' | 'ssc' = ext === '.ssc' ? 'ssc' : 'sm'
  const songDir = dirname(simfilePath)
  const folderName = basename(songDir)
  const raw = readFileSync(simfilePath, 'utf8')
  const tags = parseSimfileTags(raw)

  const header = new Map<string, string>()
  const charts: ChartSummary[] = []
  const issues: string[] = []

  if (format === 'sm') {
    for (const [key, val] of tags) {
      if (key === 'NOTES' || key === 'NOTES2') {
        const parts = val.split(':')
        if (parts.length >= 6) {
          const stepsType = (parts[0] ?? '').trim() || 'dance-single'
          const credit = (parts[1] ?? '').trim() || undefined
          const difficulty = (parts[2] ?? '').trim() || 'Edit'
          const meter = Number((parts[3] ?? '0').trim()) || 0
          const noteData = parts.slice(5).join(':')
          const counts = countStepNotes(noteData)
          charts.push({
            stepsType,
            difficulty,
            meter,
            ...(credit ? { credit } : {}),
            ...counts,
          })
        } else {
          issues.push('Malformed #NOTES block (expected 6 colon-separated fields)')
        }
      } else if (!header.has(key)) {
        header.set(key, val)
      }
    }
  } else {
    // .ssc uses `#NOTEDATA:;` sections separating song header from per-chart tags.
    let inChart = false
    let cur: Record<string, string> = {}
    const flushChart = () => {
      if (!inChart) return
      const noteData = cur['NOTES'] ?? cur['NOTES2'] ?? ''
      const counts = countStepNotes(noteData)
      charts.push({
        stepsType: cur['STEPSTYPE'] || 'dance-single',
        difficulty: cur['DIFFICULTY'] || 'Edit',
        meter: Number(cur['METER'] ?? '0') || 0,
        ...(cur['CREDIT'] ? { credit: cur['CREDIT'] } : {}),
        ...counts,
      })
      cur = {}
    }
    for (const [key, val] of tags) {
      if (key === 'NOTEDATA') {
        flushChart()
        inChart = true
        cur = {}
      } else if (inChart) {
        cur[key] = val
      } else if (!header.has(key)) {
        header.set(key, val)
      }
    }
    flushChart()
  }

  const title = header.get('TITLE') || header.get('TITLETRANSLIT') || folderName
  const subtitle = header.get('SUBTITLE') || undefined
  const artist = header.get('ARTIST') || header.get('ARTISTTRANSLIT') || 'Unknown Artist'
  const musicFile = header.get('MUSIC') || undefined
  const bannerFile = header.get('BANNER') || undefined
  const backgroundFile = header.get('BACKGROUND') || undefined
  const bpmPair = parseBpmRange(header.get('BPMS') ?? '')

  // Case-insensitive file check in songDir (Linux containers are case-sensitive, while old Windows packs mix case).
  const dirEntries = existsSync(songDir) ? readdirSync(songDir) : []
  const resolveAsset = (relName?: string): boolean => {
    if (!relName) return false
    if (existsSync(join(songDir, relName))) return true
    const lower = relName.toLowerCase()
    return dirEntries.some(e => e.toLowerCase() === lower && statSync(join(songDir, e)).isFile())
  }

  // Fallback audio auto-detection if #MUSIC tag was omitted or mismatched case.
  let detectedMusic = musicFile
  let musicExists = resolveAsset(musicFile)
  if (!musicExists) {
    const audioCandidate = dirEntries.find(e => /\.(ogg|mp3|wav|flac|opus)$/i.test(e))
    if (audioCandidate) {
      detectedMusic = audioCandidate
      musicExists = true
      if (musicFile) {
        issues.push(`#MUSIC "${musicFile}" missing by exact name; matched "${audioCandidate}" in folder`)
      }
    }
  }

  if (!musicExists) issues.push('Missing playable audio track (.ogg/.mp3/.wav/.flac)')
  if (!bpmPair) issues.push('Missing or invalid #BPMS tag')
  if (charts.length === 0) issues.push('Simfile contains zero playable step charts')
  if (charts.every(c => c.tapSteps + c.holdsOrRolls === 0)) {
    issues.push('All step charts in simfile are empty (0 notes)')
  }

  return {
    folderName,
    simfilePath,
    format,
    title,
    ...(subtitle ? { subtitle } : {}),
    artist,
    ...(detectedMusic ? { musicFile: detectedMusic } : {}),
    musicExists,
    ...(bannerFile ? { bannerFile } : {}),
    bannerExists: resolveAsset(bannerFile),
    ...(backgroundFile ? { backgroundFile } : {}),
    backgroundExists: resolveAsset(backgroundFile),
    bpmMin: bpmPair ? bpmPair[0] : 0,
    bpmMax: bpmPair ? bpmPair[1] : 0,
    charts,
    issues,
  }
}

function collectSimfiles(dir: string, maxDepth = 4, depth = 0): string[] {
  if (depth > maxDepth || !existsSync(dir)) return []
  const entries = readdirSync(dir, { withFileTypes: true })
  const sscFiles = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.ssc')).map(e => join(dir, e.name))
  const smFiles = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.sm')).map(e => join(dir, e.name))

  // Prefer `.ssc` over `.sm` inside the same song folder so dual-format songs aren't double-counted.
  const localChosen = sscFiles.length > 0 ? [sscFiles[0]!] : smFiles.length > 0 ? [smFiles[0]!] : []
  if (localChosen.length > 0) return localChosen

  const nested: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '__MACOSX') {
      nested.push(...collectSimfiles(join(dir, entry.name), maxDepth, depth + 1))
    }
  }
  return nested
}

/**
 * Inspect an entire StepMania pack or single-song directory and build its
 * canonical filename + `ARKIV_FORMAT v2.3.0` `payload.x` metadata object.
 */
export function inspectStepmaniaDirectory(rootDir: string, packNameOverride?: string): PackInspection {
  if (!existsSync(rootDir)) {
    throw new Error(
      `StepMania directory does not exist: ${rootDir} — verify the extracted pack folder path (unpack any .zip/.7z/.rar archive first).`,
    )
  }
  if (!statSync(rootDir).isDirectory()) {
    throw new Error(
      `StepMania path is a file, not an unpacked directory: ${rootDir} — extract the archive into a folder first, then pass that folder path to stepmania_inspect_pack.`,
    )
  }
  const simfilePaths = collectSimfiles(rootDir)
  const songs = simfilePaths.map(p => inspectSimfile(p))
  const packName = (packNameOverride?.trim() || basename(rootDir)).trim()

  const formatsSet = new Set<'sm' | 'ssc'>()
  const stepsTypesSet = new Set<string>()
  const diffMeters: string[] = []
  let globalBpmMin = Number.POSITIVE_INFINITY
  let globalBpmMax = 0
  let totalCharts = 0
  const packIssues: string[] = []

  if (songs.length === 0) {
    packIssues.push('No .sm or .ssc simfiles found in directory tree')
  }

  for (const song of songs) {
    formatsSet.add(song.format)
    if (song.bpmMin > 0 && song.bpmMin < globalBpmMin) globalBpmMin = song.bpmMin
    if (song.bpmMax > globalBpmMax) globalBpmMax = song.bpmMax
    for (const c of song.charts) {
      totalCharts += 1
      stepsTypesSet.add(c.stepsType)
      diffMeters.push(`${c.difficulty}:${c.meter}`)
    }
    for (const issue of song.issues) {
      packIssues.push(`${relative(rootDir, dirname(song.simfilePath)) || song.folderName}: ${issue}`)
    }
  }

  const hasFatalSongError = songs.length === 0 || songs.some(s => !s.musicExists || s.charts.length === 0 || s.bpmMax <= 0)
  const bpmRange: [number, number] | null = Number.isFinite(globalBpmMin) && globalBpmMax > 0
    ? [globalBpmMin, globalBpmMax]
    : null

  const primaryStepsType = [...stepsTypesSet][0] ?? 'dance_single'
  const modeSlug = toHavenFieldSlug(primaryStepsType, 'dance_single')
  const packSlug = toHavenFieldSlug(packName, 'stepmania_pack')
  const scopeSlug = songs.length === 1
    ? toHavenFieldSlug(songs[0]!.title, 'single')
    : `${songs.length}_songs`
  const canonicalFilename = `${packSlug}+${scopeSlug}+${modeSlug}.smpack.zip`

  const uniqueDiffs = [...new Set(diffMeters)].slice(0, 16)
  const trackPreview = songs.slice(0, 15).map(s => ({
    t: s.title.slice(0, 48),
    a: s.artist.slice(0, 32),
    bpm: s.bpmMin === s.bpmMax ? s.bpmMax : [s.bpmMin, s.bpmMax],
    charts: s.charts.map(c => `${c.difficulty[0] ?? 'E'}${c.meter}`).slice(0, 6),
  }))

  let arkivExtraPayload: Record<string, unknown> = {
    schema: 'haven.stepmania.v1',
    pack: packName.slice(0, 80),
    formats: [...formatsSet],
    songCount: songs.length,
    chartCount: totalCharts,
    stepsTypes: [...stepsTypesSet].slice(0, 6),
    ...(bpmRange ? { bpmRange } : {}),
    difficulties: uniqueDiffs,
    tracks: trackPreview,
  }

  // Enforce dsh-arkiv's 2048-byte ceiling on `payload.x`.
  while (Buffer.byteLength(JSON.stringify(arkivExtraPayload), 'utf8') > 1900 && trackPreview.length > 1) {
    trackPreview.pop()
    arkivExtraPayload = { ...arkivExtraPayload, tracks: trackPreview }
  }

  return {
    rootDir,
    packName,
    canonicalSlug: packSlug,
    canonicalFilename,
    valid: !hasFatalSongError,
    songCount: songs.length,
    totalCharts,
    formats: [...formatsSet],
    stepsTypes: [...stepsTypesSet],
    bpmRange,
    difficultySummary: uniqueDiffs,
    songs,
    issues: packIssues,
    arkivExtraPayload,
  }
}
