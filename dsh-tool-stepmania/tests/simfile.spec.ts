import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import { inspectSimfile, inspectStepmaniaDirectory, parseBpmRange, toHavenFieldSlug } from '../src/simfile.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-stepmania-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const SAMPLE_SM = `
#TITLE:MAX 300;
#SUBTITLE:(Super-Max-Me Mix);
#ARTIST:OMEGA;
#BANNER:banner.png;
#BACKGROUND:bg.png;
#MUSIC:max300.ogg;
#OFFSET:-0.028;
#BPMS:0.000=300.000;
#STOPS:140.000=1.200;
//---------------dance-single - Konami----------------
#NOTES:
     dance-single:
     Konami:
     Challenge:
     15:
     0.785,1.000,0.555,0.232,0.068:
1000
0100
0010
0001
,
2003
0000
3003
00M0
;
`

const SAMPLE_SSC = `
#VERSION:0.83;
#TITLE:Freedom Dive;
#ARTIST:xi;
#MUSIC:freedom_dive.ogg;
#BPMS:0.000=222.220;

#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Hard;
#METER:13;
#NOTES:
1010
0101
0000
1100
;

#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Challenge;
#METER:19;
#CREDIT:FourDims;
#NOTES:
1000
0100
0010
0001
2000
3000
;
`

describe('dsh-tool-stepmania simfile & pack inspector', () => {
  it('parses .sm charts, BPM ranges, step counts, and verifies audio files', () => {
    const root = makeTempDir()
    const songDir = join(root, 'DDR Extreme', 'MAX 300')
    mkdirSync(songDir, { recursive: true })
    writeFileSync(join(songDir, 'max300.sm'), SAMPLE_SM)
    writeFileSync(join(songDir, 'max300.ogg'), 'OggS-dummy-audio')
    writeFileSync(join(songDir, 'banner.png'), 'PNG-dummy')

    const song = inspectSimfile(join(songDir, 'max300.sm'))
    expect(song.format).toBe('sm')
    expect(song.title).toBe('MAX 300')
    expect(song.artist).toBe('OMEGA')
    expect(song.musicExists).toBe(true)
    expect(song.bannerExists).toBe(true)
    expect(song.backgroundExists).toBe(false)
    expect(song.bpmMin).toBe(300)
    expect(song.bpmMax).toBe(300)
    expect(song.charts).toHaveLength(1)
    expect(song.charts[0]).toMatchObject({
      stepsType: 'dance-single',
      difficulty: 'Challenge',
      meter: 15,
      tapSteps: 4,
      holdsOrRolls: 1,
      mines: 1,
    })
    expect(song.issues).toHaveLength(0)
  })

  it('parses .ssc multi-chart NOTEDATA blocks and produces <=2048B Arkiv payload.x', () => {
    const root = makeTempDir()
    const packDir = join(root, 'Stamina Masters Vol 4')
    const song1 = join(packDir, 'Freedom Dive')
    const song2 = join(packDir, 'MAX 300')
    mkdirSync(song1, { recursive: true })
    mkdirSync(song2, { recursive: true })
    writeFileSync(join(song1, 'fd.ssc'), SAMPLE_SSC)
    writeFileSync(join(song1, 'freedom_dive.ogg'), 'OggS-dummy')
    writeFileSync(join(song2, 'max300.sm'), SAMPLE_SM)
    writeFileSync(join(song2, 'max300.ogg'), 'OggS-dummy')

    const pack = inspectStepmaniaDirectory(packDir)
    expect(pack.valid).toBe(true)
    expect(pack.songCount).toBe(2)
    expect(pack.totalCharts).toBe(3)
    expect(pack.bpmRange).toEqual([222.22, 300])
    expect(pack.canonicalFilename).toBe('stamina_masters_vol_4+2_songs+dance_single.smpack.zip')
    expect(Buffer.byteLength(JSON.stringify(pack.arkivExtraPayload), 'utf8')).toBeLessThanOrEqual(2048)
    expect(pack.arkivExtraPayload['schema']).toBe('haven.stepmania.v1')
  })

  it('flags missing audio tracks as invalid before sealing', () => {
    const root = makeTempDir()
    const songDir = join(root, 'Broken Pack', 'Silent Song')
    mkdirSync(songDir, { recursive: true })
    writeFileSync(join(songDir, 'silent.sm'), SAMPLE_SM)

    const pack = inspectStepmaniaDirectory(join(root, 'Broken Pack'))
    expect(pack.valid).toBe(false)
    expect(pack.issues.some(i => i.includes('Missing playable audio track'))).toBe(true)
  })

  it('normalizes BPM pairs and Haven filename slugs deterministically', () => {
    expect(parseBpmRange('0.000=128.000,64.000=256.500')).toEqual([128, 256.5])
    expect(toHavenFieldSlug('In The Groove 2 (Official)!')).toBe('in_the_groove_2_official')
  })

  it('distinguishes a missing directory from a file/archive path with actionable recovery text', () => {
    const root = makeTempDir()
    const zipFile = join(root, 'pack.zip')
    writeFileSync(zipFile, 'PK-dummy')
    expect(() => inspectStepmaniaDirectory(join(root, 'missing'))).toThrow(/StepMania directory does not exist/)
    expect(() => inspectStepmaniaDirectory(zipFile)).toThrow(/path is a file, not an unpacked directory.*extract the archive/)
  })
})

describe('dsh-tool-stepmania registered tools UX and validation', () => {
  function mountTools() {
    const tools = new Map<string, any>()
    const ctx: any = {
      effect: (fn: () => void) => fn(),
      tools: { register: (tool: any) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    }
    apply(ctx, { etternaApiUrl: 'https://api.etternaonline.com/v2/packs', timeoutMs: 5_000 })
    return tools
  }

  it('registers all three tools with progressive-disclosure descriptions and presentCall', () => {
    const tools = mountTools()
    expect([...tools.keys()]).toEqual(['stepmania_search', 'stepmania_inspect_pack', 'stepmania_package_pack'])
    for (const tool of tools.values()) {
      expect(tool.description).toContain('Next:')
      expect(typeof tool.presentCall).toBe('function')
    }
    expect(tools.get('stepmania_search').presentCall({ query: 'Stamina' })).toMatchObject({ kind: 'read' })
    expect(tools.get('stepmania_inspect_pack').presentCall({ path: '/tmp/my-pack' })).toMatchObject({ kind: 'read' })
    expect(tools.get('stepmania_package_pack').presentCall({ sourceDir: '/tmp/my-pack' })).toMatchObject({ kind: 'execute' })
  })

  it('stepmania_search guides empty queries, direct hits, missing mirrors, and HTTP failures', async () => {
    const tools = mountTools()
    const search = tools.get('stepmania_search')
    expect(await search.execute({ query: '   ' })).toContain('prowlarr_search')

    const origFetch = globalThis.fetch
    try {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          data: [{ attributes: { name: 'Stamina Pack', overall: 22.5, size: 104_857_600, download: 'https://dl.test/stamina.zip' } }],
        }),
      })) as unknown as typeof fetch
      const hitText = await search.execute({ query: 'Stamina', limit: 5 })
      expect(hitText).toContain('Stamina Pack (MSD avg: 22.5, 100 MB)')
      expect(hitText).toContain('downloadUrl: https://dl.test/stamina.zip')
      expect(hitText).toContain('Next: pass a hit\'s downloadUrl to download_file')

      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => ({ data: [{ attributes: { name: 'Mirrorless Pack', overall: 15 } }] }),
      })) as unknown as typeof fetch
      const noUrlText = await search.execute({ query: 'Mirrorless' })
      expect(noUrlText).toContain('no direct downloadUrl was listed')
      expect(noUrlText).toContain('prowlarr_search')

      globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503 })) as unknown as typeof fetch
      const httpErr = await search.execute({ query: 'DDR' })
      expect(httpErr).toContain('HTTP 503')
      expect(httpErr).toContain('prowlarr_search')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('stepmania_inspect_pack and stepmania_package_pack validate paths and emit nextStep guidance', async () => {
    const tools = mountTools()
    const inspect = tools.get('stepmania_inspect_pack')
    const pkg = tools.get('stepmania_package_pack')

    await expect(inspect.execute({ path: '   ' })).rejects.toThrow(/path is required/)
    await expect(pkg.execute({ sourceDir: '', outputDir: '/tmp' })).rejects.toThrow(/sourceDir is required/)
    await expect(pkg.execute({ sourceDir: '/tmp', outputDir: '  ' })).rejects.toThrow(/outputDir is required/)

    const root = makeTempDir()
    const packDir = join(root, 'Valid Pack')
    const songDir = join(packDir, 'MAX 300')
    mkdirSync(songDir, { recursive: true })
    writeFileSync(join(songDir, 'max300.sm'), SAMPLE_SM)
    writeFileSync(join(songDir, 'max300.ogg'), 'OggS-dummy-audio')

    const inspectJson = JSON.parse(await inspect.execute({ path: packDir }))
    expect(inspectJson.valid).toBe(true)
    expect(inspectJson.nextStep).toContain('stepmania_package_pack')

    const existingFile = join(root, 'not-a-dir.txt')
    writeFileSync(existingFile, 'x')
    await expect(pkg.execute({ sourceDir: packDir, outputDir: existingFile })).rejects.toThrow(/existing file, not a directory/)

    const brokenDir = join(root, 'Broken Pack')
    const brokenSong = join(brokenDir, 'Silent')
    mkdirSync(brokenSong, { recursive: true })
    writeFileSync(join(brokenSong, 'silent.sm'), SAMPLE_SM)
    const brokenInspect = JSON.parse(await inspect.execute({ path: brokenDir }))
    expect(brokenInspect.valid).toBe(false)
    expect(brokenInspect.nextStep).toContain('Do not package or seal')
    await expect(pkg.execute({ sourceDir: brokenDir, outputDir: join(root, 'out') })).rejects.toThrow(/Refusing to package invalid StepMania pack.*stepmania_inspect_pack/)
  })
})
