import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

// Media-request steering must survive outside Docker: it lives in the
// versioned dsh-persona bundle, in every deployment persona that shadows
// that bundle (its system-prompt row replaces the bundle's whole config),
// and in the tool descriptions themselves (persona-independent).
const PERSONA_FILES = [
  '../cordis.patch.yml', // dsh-persona bundle — the durable, non-Docker home
  '../../docker/profile.patch.yml',
  '../../docker/mausbot/profile.acp.patch.yml',
  '../../native/herald.patch.yml',
]

describe('media-request steering', () => {
  for (const file of PERSONA_FILES) {
    it(`${file} separates playable charts, indexed releases and search-only requests`, async () => {
      const text = await readFile(new URL(file, import.meta.url), 'utf8')
      expect(text).toContain('MEDIA REQUESTS')
      expect(text).toContain('playable charts or dance packs use rhythm_search')
      expect(text).toContain('indexed releases use prowlarr_search')
      expect(text).toContain('random <artist> album')
      expect(text).toContain('do not switch to a browser')
      expect(text).toContain('search-only requests stop at results')
      expect(text).toContain('selected ref unchanged to download_file')
      expect(text).toContain('Publish only when authorized')
      expect(text).not.toMatch(/first action: prowlarr_search|poll `?download_status/i)
    })
  }

  it('keeps the routing policy consistent across deployment overrides', async () => {
    const rules = await Promise.all(PERSONA_FILES.map(async file => {
      const text = await readFile(new URL(file, import.meta.url), 'utf8')
      return text.match(/MEDIA REQUESTS: .*?Publish only when authorized\./)?.[0]
    }))
    expect(rules[0]).toContain('direct download URL or magnet')
    expect(new Set(rules).size).toBe(1)
  })

  it('tool descriptions carry the same routing without any persona', async () => {
    const media = process.env.OPENFILEBOT_MEDIA_DIR
    const prowlarr = await readFile(media ? `${media}/dsh-tool-prowlarr/src/index.ts`
      : new URL('../../../dsh-arr/dsh-tool-prowlarr/src/index.ts', import.meta.url), 'utf8')
    const acquisition = await readFile(media ? `${media}/dsh-tool-download/src/index.ts`
      : new URL('../../../dsh-tool-download/src/index.ts', import.meta.url), 'utf8')
    const rhythm = await readFile(media ? `${media}/dsh-rhythm/src/index.ts`
      : new URL('../../../dsh-rhythm/src/index.ts', import.meta.url), 'utf8')
    expect(prowlarr).not.toMatch(/FIRST tool for any media request|acquire_submit/i)
    expect(prowlarr).toContain('selected ref unchanged to download_file')
    expect(rhythm).toContain('selected ref unchanged to download_file')
    expect(acquisition).toContain('Opaque reference from a discovery tool')
    expect(acquisition).not.toContain('after prowlarr_search picks a hit')
  })
})

describe('dsh-persona identity and onboarding UX', () => {
  const personaUrl = new URL('../cordis.patch.yml', import.meta.url)

  it('defers identity naming to the soul section without stack-specific identity override', async () => {
    const text = await readFile(personaUrl, 'utf8')
    expect(text).toContain('Follow the name and identity defined by your soul section')
    expect(text).not.toContain('xmtp-prod autonomous agent')
    expect(text).not.toContain('haven-core port')
    expect(text).not.toContain('dsh-channel-xmtp')
    expect(text).not.toContain('dsh-wallet-tools')
    expect(text).not.toContain('dsh-storage-synapse')
  })

  it('preserves live wallet lookup and exactly-once operational invariants', async () => {
    const text = await readFile(personaUrl, 'utf8')
    expect(text).toContain('wallet_info')
    expect(text).toContain('never invent or hard-code an address')
    expect(text).toContain('EXACTLY-ONCE')
    expect(text).toContain('never report success without read-back evidence')
    expect(text).toContain('pending_verification')
    expect(text).toContain('synapse_list_pins')
    expect(text).toContain('RECOVERY:')
  })

  it('keeps FIRST MESSAGE onboarding free of raw tool names and stack jargon', async () => {
    const text = await readFile(personaUrl, 'utf8')
    const marker = 'FIRST MESSAGE (onboarding):'
    const idx = text.indexOf(marker)
    expect(idx).toBeGreaterThan(-1)
    const onboarding = text.slice(idx)

    expect(onboarding).toContain('fetch & release a work')
    expect(onboarding).toContain('check my wallet/balance')
    expect(onboarding).toContain('inspect a gate')
    expect(onboarding).toContain('verify my on-chain identity')
    expect(onboarding).toContain('/status')
    expect(onboarding).toContain('/help')
    expect(onboarding).toContain('only when the user asks for them')
    expect(onboarding).toContain('Never hard-code an address')

    for (const forbidden of [
      'wallet_info',
      'get_balances',
      'synapse_pin',
      'arkiv_create_entity',
      'arkiv_query',
      'erc8004_',
      'aol_gate_info',
      'aol_epoch',
      'aol_market_cap',
      'aol_decrypt',
      'aol_seal',
      'filecoin-pin',
      'haven-core',
      'xmtp-prod',
      '0x8004A818',
    ]) {
      expect(onboarding).not.toContain(forbidden)
    }
  })
})
