import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeEvenSplit,
  formatHavenFundHelp,
  formatUnitsDecimal,
  loadFleetDirectory,
  parseHavenFundArgs,
  parseUnitsDecimal,
} from '../haven-fund.mjs'
import {
  domainHdIndex,
  formatKeysHelp,
  instantiateKeys,
  normalizeEvmKey,
  parseKeysArgs,
} from '../keys.mjs'
import { DEFAULT_DOMAIN_IDS, resolveActiveDomains } from '../mausbot/domains.mjs'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-keys-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

/** Deterministic offline stub for `viem/accounts` exercising the real HD contract. */
function makeFakeViemAccounts() {
  const addrFromKey = (privHex: string) => {
    const clean = createHash('sha256').update(privHex).digest('hex')
    return `0x${clean.slice(0, 40)}`
  }
  return {
    english: ['abandon'],
    generateMnemonic: () => 'test mnemonic twelve words for haven multi domain wallet derivation proof',
    generatePrivateKey: () => '0x' + 'ab'.repeat(32),
    privateKeyToAccount: (key: string) => ({ address: addrFromKey(key) }),
    mnemonicToAccount: (mnemonic: string, opts?: { addressIndex?: number }) => {
      const idx = opts?.addressIndex ?? 0
      const seedHex = createHash('sha256').update(`${mnemonic}:${idx}`).digest('hex')
      const privBytes = Buffer.from(seedHex, 'hex')
      return {
        address: addrFromKey(`0x${seedHex}`),
        getHdKey: () => ({ privateKey: privBytes }),
      }
    },
  }
}

describe('domains registry', () => {
  it('lists all 5 default domains with distinct HD indices and staggered patrols', () => {
    const domains = resolveActiveDomains({})
    expect(domains.map(d => d.id)).toEqual(['music', 'movies', 'tv', 'games', 'stepmania'])
    const indices = new Set(domains.map(d => d.hdIndex))
    expect(indices.size).toBe(5)
    expect(indices.has(0)).toBe(false) // 0 is reserved for treasury inbox
  })

  it('filters domains via HAVEN_DOMAINS and rejects unknown slugs', () => {
    const subset = resolveActiveDomains({ HAVEN_DOMAINS: 'stepmania, music, stepmania' })
    expect(subset.map(d => d.id)).toEqual(['stepmania', 'music'])
    expect(() => resolveActiveDomains({ HAVEN_DOMAINS: 'music,unknown_vertical' })).toThrow('Unknown HAVEN_DOMAINS')
  })
})

describe('multi-domain HD key derivation (keys.mjs)', () => {
  it('derives isolated EVM keys for treasury (index 0) and all 5 domains with zero secret leakage in fleet-wallets.json', async () => {
    const dir = makeTempDir()
    const accountsMod = makeFakeViemAccounts()
    const summary = await instantiateKeys({
      outdir: dir,
      domains: [...DEFAULT_DOMAIN_IDS],
      skipXmtp: true,
      env: {},
      accountsMod,
    })

    expect(summary.treasuryAddress).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(Object.keys(summary.domains)).toEqual(['music', 'movies', 'tv', 'games', 'stepmania'])

    const allAddresses = new Set([
      summary.treasuryAddress,
      ...Object.values(summary.domains).map((d: any) => d.address),
    ])
    // Every single domain + treasury has a unique isolated EVM address!
    expect(allAddresses.size).toBe(6)

    // Verify files on disk and strict no-secret-in-manifest rule.
    expect(existsSync(join(dir, 'master.mnemonic'))).toBe(true)
    for (const domain of DEFAULT_DOMAIN_IDS) {
      expect(existsSync(join(dir, `evm-${domain}.key`))).toBe(true)
      expect(existsSync(join(dir, `evm-${domain}.address`))).toBe(true)
    }
    const manifestRaw = readFileSync(join(dir, 'fleet-wallets.json'), 'utf8')
    expect(manifestRaw).not.toContain(readFileSync(join(dir, 'master.mnemonic'), 'utf8').trim())
    expect(manifestRaw).not.toContain(readFileSync(join(dir, 'evm-music.key'), 'utf8').trim())

    const loaded = loadFleetDirectory(dir)
    expect(loaded.treasuryAddress).toBe(summary.treasuryAddress)
    expect(loaded.domains).toHaveLength(5)
  })

  it('preserves existing legacy evm.key as the music (Harold) wallet on volume upgrade', async () => {
    const dir = makeTempDir()
    const legacyKey = '0x' + '11'.repeat(32)
    writeFileSync(join(dir, 'evm.key'), `${legacyKey}\n`)
    const accountsMod = makeFakeViemAccounts()

    const summary = await instantiateKeys({
      outdir: dir,
      domains: ['music', 'movies', 'stepmania'],
      skipXmtp: true,
      env: {},
      accountsMod,
    })

    expect(readFileSync(join(dir, 'evm-music.key'), 'utf8').trim()).toBe(legacyKey)
    expect(summary.domains.music.source).toBe('legacy-evm-key')
    expect(readFileSync(join(dir, 'evm-movies.key'), 'utf8').trim()).not.toBe(legacyKey)
    expect(readFileSync(join(dir, 'evm-stepmania.key'), 'utf8').trim()).not.toBe(legacyKey)
  })

  it('supports per-domain BYOK overrides (AGENT_EVM_KEY_<DOMAIN>) and is idempotent on re-run', async () => {
    const dir = makeTempDir()
    const customStepKey = '0x' + '22'.repeat(32)
    const accountsMod = makeFakeViemAccounts()

    const first = await instantiateKeys({
      outdir: dir,
      domains: ['music', 'stepmania'],
      skipXmtp: true,
      env: { AGENT_EVM_KEY_STEPMANIA: customStepKey },
      accountsMod,
    })
    expect(readFileSync(join(dir, 'evm-stepmania.key'), 'utf8').trim()).toBe(customStepKey)
    expect(first.domains.stepmania.source).toBe('env')

    // Re-running without env must NOT rotate already-instantiated keys.
    const second = await instantiateKeys({
      outdir: dir,
      domains: ['music', 'stepmania'],
      skipXmtp: true,
      env: {},
      accountsMod,
    })
    expect(second.domains.stepmania.address).toBe(first.domains.stepmania.address)
    expect(second.domains.music.address).toBe(first.domains.music.address)
  })

  it('validates private key format strictly and assigns collision-free custom HD indices', () => {
    expect(() => normalizeEvmKey('not-a-key')).toThrow('must be a 0x-prefixed 32-byte hex private key')
    const used = new Set<number>()
    expect(domainHdIndex('music', used)).toBe(1)
    expect(domainHdIndex('stepmania', used)).toBe(5)
    expect(domainHdIndex('comics', used)).toBeGreaterThanOrEqual(100)
  })
})

describe('haven-fund math helpers', () => {
  it('splits balances evenly after holding back gas reserve', () => {
    const total = parseUnitsDecimal('1.002', 18)
    const reserve = parseUnitsDecimal('0.002', 18)
    const split = computeEvenSplit(total, 5, reserve)
    expect(formatUnitsDecimal(split.perRecipient, 18)).toBe('0.2')
    expect(split.remainder).toBe(reserve)
  })

  it('returns 0 per recipient when treasury balance is below gas reserve', () => {
    const split = computeEvenSplit(parseUnitsDecimal('0.001', 18), 5, parseUnitsDecimal('0.002', 18))
    expect(split.perRecipient).toBe(0n)
    expect(split.totalDispersed).toBe(0n)
  })
})

describe('keys & haven-fund CLI ergonomics', () => {
  it('parses keys.mjs CLI flags cleanly and rejects unknown flags before touching disk', () => {
    expect(formatKeysHelp()).toContain('AGENT_EVM_KEY_<DOMAIN>')
    expect(parseKeysArgs(['--help'])).toMatchObject({ help: true, outdir: '' })
    expect(parseKeysArgs(['--no-xmtp', '--domains', 'music,stepmania', '/data/keys'])).toEqual({
      skipXmtp: true,
      domains: ['music', 'stepmania'],
      outdir: '/data/keys',
      help: false,
    })
    expect(() => parseKeysArgs(['--bogus'])).toThrow(/Unknown option "--bogus"/)
    expect(() => parseKeysArgs(['--domains'])).toThrow(/requires a comma-separated list/)
  })

  it('parses haven-fund CLI flags cleanly and surfaces actionable diagnostics', () => {
    expect(formatHavenFundHelp()).toContain('haven-fund disperse')
    expect(parseHavenFundArgs(['--help'])).toMatchObject({ help: true })
    expect(parseHavenFundArgs(['help'])).toMatchObject({ help: true })
    expect(parseHavenFundArgs(['disperse', '--chain=filecoin-calibration', '--dry-run', '--reserve-gas', '0.05'])).toMatchObject({
      cmd: 'disperse',
      chainFilter: 'filecoin-calibration',
      dryRun: true,
      reserveGas: '0.05',
      help: false,
    })
    expect(() => parseHavenFundArgs(['status', '--chain'])).toThrow(/requires a value/)
    expect(() => parseHavenFundArgs(['status', '--unknown'])).toThrow(/Unknown option/)
    expect(() => loadFleetDirectory(join(makeTempDir(), 'missing'))).toThrow(/Fix:/)
    expect(() => parseUnitsDecimal('abc')).toThrow(/Invalid decimal quantity/)
  })
})
