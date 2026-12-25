/**
 * Pending-pin lessons (dsh-arr patterns ported): classified errors, durable
 * pin records with session scoping, host-wake watcher, FBL leaf checkpoint
 * resume, `synapse/pinned` gated on verified redundancy,
 * pending_verification parking (never a hollow success), and executor-level
 * pin → pending → list → status-by-id rediscovery.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as storageSynapse from '../src/index.ts'
import { classifySynapseError, SynapseError, toSynapseError } from '../src/errors.ts'
import {
  cidContentKey,
  isTerminalPinState,
  PendingPinWatcher,
  PinStore,
  shaContentKey,
} from '../src/pending.ts'
import type { StoredPin } from '../src/pending.ts'
import { cidBytesToStr, rawLeafCid, storeAsFbl } from '../src/fbl.ts'
import { MemoryCredentials } from '../../dsh-wallet/tests/helpers/memory-credentials.ts'
import { checkSessionLog as __checkSessionLog } from '@deepseek-ai/dsh-session'
import type { SessionHeader as __SessionHeader, SessionId as __SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData as __ArraySessionData, SessionDataService as __SessionDataService } from '@deepseek-ai/dsh-session-data'
import type { SessionData as __SessionData, SessionDataCreateOptions as __CreateOptions, SessionDataReadOptions as __ReadOptions, SessionDataWriteOptions as __WriteOptions } from '@deepseek-ai/dsh-session-data'

class HarnessSessionData extends __SessionDataService {
  protected async createData(header: __SessionHeader, options: __CreateOptions): Promise<__SessionData> {
    return new __ArraySessionData(__checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'), this)
  }
  async open(_id: __SessionId, _options: __WriteOptions | __ReadOptions): Promise<never> {
    throw new Error('memory session data: open unsupported')
  }
}

const PIECE = 'bafkzcibfqxpnqbyvelkgtgrat5onehutj77ggt5kcyydvphgd5gzw4wk4qyi3ewfkuzq'
const testSignal = new AbortController().signal

const tmpDirs: string[] = []
async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-synapse-pending-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.clearAllMocks()
  for (const dir of tmpDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function record(overrides: Partial<StoredPin>): StoredPin {
  const now = new Date().toISOString()
  return {
    id: 'pin_0123456789ab',
    contentKey: 'cid:bafy',
    state: 'pending_verification',
    title: 'thing',
    createdAt: now,
    updatedAt: now,
    cid: 'bafy',
    ...overrides,
  }
}

describe('classifySynapseError: blame correctly before anyone retries', () => {
  it('provider selection failures are retryable with different inputs', () => {
    const cls = classifySynapseError(new Error('No endorsed provider available for copies=1'))
    expect(cls.code).toBe('SYNAPSE_PROVIDER_SELECTION')
    expect(cls.permanent).toBe(false)
  })

  it('on-chain commit failures are provider faults, not caller faults', () => {
    for (const message of [
      'failed to commit pieces: CleanupDepositRequired()',
      'failed to add pieces to data set',
      'failed to create data set',
      'data is stored but not onchain',
    ]) {
      const cls = classifySynapseError(new Error(message))
      expect(cls.code, message).toBe('SYNAPSE_PROVIDER_STORE')
      expect(cls.providerFault, message).toBe(true)
      expect(cls.permanent, message).toBe(false)
    }
  })

  it('transport deaths are ambiguous — outcome unknown, never permanent', () => {
    for (const message of ['request timeout after 30s', 'fetch failed', '503 Service Unavailable', 'read ECONNRESET']) {
      const cls = classifySynapseError(new Error(message))
      expect(cls.code, message).toBe('SYNAPSE_TRANSPORT_UNKNOWN')
      expect(cls.permanent, message).toBe(false)
      expect(cls.providerFault ?? false, message).toBe(false)
    }
  })

  it('payment shortfalls are permanent until funded', () => {
    const cls = classifySynapseError(new Error('InsufficientLockupFunds(0x0000000000000000000000000000000000000000, 5, 1)'))
    expect(cls.code).toBe('SYNAPSE_PAYMENT')
    expect(cls.permanent).toBe(true)
  })

  it('walks the cause chain and preserves the message verbatim', () => {
    const inner = new Error('failed to commit')
    const outer = new Error('uploadCAR failed', { cause: inner })
    const err = toSynapseError(outer)
    expect(err).toBeInstanceOf(SynapseError)
    expect(err.message).toBe('uploadCAR failed')
    expect(err.code).toBe('SYNAPSE_PROVIDER_STORE')
    expect(toSynapseError(err)).toBe(err)
  })

  it('classifies configuration, missing-file, invalid-request, and extended payment errors as permanent', () => {
    expect(classifySynapseError(new Error('dsh-storage-synapse: ctx.wallet lacks signDigest'))).toEqual({
      code: 'SYNAPSE_NOT_CONFIGURED',
      permanent: true,
    })
    const enoent = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
    expect(classifySynapseError(enoent)).toEqual({
      code: 'SYNAPSE_NOT_FOUND',
      permanent: true,
    })
    expect(classifySynapseError(new Error('specify either targetDepositUsdfc or targetRunwayDays, not both'))).toEqual({
      code: 'SYNAPSE_INVALID_REQUEST',
      permanent: true,
    })
    for (const msg of [
      'Insufficient FIL for gas fees',
      'Filecoin Pay not ready (autoFund is disabled)',
      'required Filecoin Pay deposit (5 USDFC) exceeds configured cap (1 USDFC)',
    ]) {
      expect(classifySynapseError(new Error(msg)), msg).toEqual({
        code: 'SYNAPSE_PAYMENT',
        permanent: true,
      })
    }
  })
})

describe('PinStore: durable handles, session scoping, restart recovery', () => {
  it('records survive across store instances (restart)', async () => {
    const file = join(await tmpDir(), 'pins.json')
    const first = new PinStore(file)
    await first.put(record({ id: 'pin_restart00001' }))
    const second = new PinStore(file)
    expect((await second.get('pin_restart00001'))?.cid).toBe('bafy')
    expect(await second.findByContentKey('cid:bafy')).toMatchObject({ id: 'pin_restart00001' })
  })

  it('failed records never match a resubmit; pinned and pending do', async () => {
    const store = new PinStore()
    await store.put(record({ id: 'pin_failed000001', state: 'failed' }))
    expect(await store.findByContentKey('cid:bafy')).toBeUndefined()
    await store.put(record({ id: 'pin_pinned000001', state: 'pinned' }))
    expect((await store.findByContentKey('cid:bafy'))?.id).toBe('pin_pinned000001')
  })

  it('pending() is session-scoped (agentless records stay visible)', async () => {
    const store = new PinStore()
    await store.put(record({ id: 'pin_s10000000001', ownerSessionId: 's1' }))
    await store.put(record({ id: 'pin_s20000000001', ownerSessionId: 's2' }))
    await store.put(record({ id: 'pin_legacy000001' }))
    expect((await store.pending('s1')).map(r => r.id).sort()).toEqual(['pin_legacy000001', 'pin_s10000000001'])
    expect(await store.pending('s2')).toHaveLength(2)
    expect(await store.pending(undefined)).toHaveLength(3)
    expect(PinStore.ownerPermits(record({ ownerSessionId: 's1' }), 's2')).toBe(false)
    expect(PinStore.ownerPermits(record({ ownerSessionId: 's1' }), undefined)).toBe(true)
  })

  it('terminal records are never pending; recentTerminal is window-bounded', async () => {
    const store = new PinStore()
    const now = Date.now()
    await store.put(record({ id: 'pin_done00000001', state: 'pinned', ownerSessionId: 's1', updatedAt: new Date(now).toISOString() }))
    await store.put(record({ id: 'pin_old000000001', state: 'pinned', ownerSessionId: 's1', updatedAt: new Date(now - 7 * 3_600_000).toISOString() }))
    expect(await store.pending('s1')).toEqual([])
    const recent = await store.recentTerminal('s1', 6 * 3_600_000, now)
    expect(recent.map(r => r.id)).toEqual(['pin_done00000001'])
    expect(isTerminalPinState('pinned')).toBe(true)
    expect(isTerminalPinState('pending_verification')).toBe(false)
  })

  it('content keys are sha:/cid: namespaced', () => {
    expect(shaContentKey('ab12')).toBe('sha:ab12')
    expect(cidContentKey('bafy')).toBe('cid:bafy')
  })
})

describe('PendingPinWatcher: host wakes owners, model never polls', () => {
  function fakeService(records: StoredPin[], flipToPinned: Set<string>) {
    const byId = new Map(records.map(r => [r.id, r]))
    return {
      listAllPending: async () => [...byId.values()].filter(r => !isTerminalPinState(r.state)),
      refresh: async (id: string) => {
        const rec = byId.get(id)!
        if (flipToPinned.has(id)) rec.state = 'pinned'
        return { ...rec }
      },
      recentTerminalForSession: async (sessionId: string) =>
        [...byId.values()].filter(r => isTerminalPinState(r.state) && r.ownerSessionId === sessionId),
    }
  }

  it('wakes the owning session exactly once on the terminal transition', async () => {
    const wakes: Array<[string, string]> = []
    const mine = record({ id: 'pin_wake00000001', ownerSessionId: 's1' })
    const flip = new Set<string>()
    const watcher = new PendingPinWatcher(fakeService([mine], flip), async (s, t) => void wakes.push([s, t]), { pollMs: 10 })
    flip.add(mine.id)
    expect(await watcher.tick()).toEqual([mine.id])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]![0]).toBe('s1')
    expect(wakes[0]![1]).toContain('pin_wake00000001')
    expect(wakes[0]![1]).toContain('verified live')
    expect(await watcher.tick()).toEqual([])
    expect(wakes).toHaveLength(1)
  })

  it('never wakes for agentless records, and resume re-injection is deduped', async () => {
    const wakes: Array<[string, string]> = []
    const agentless = record({ id: 'pin_legacywake01' })
    const mine = record({ id: 'pin_recentwake1', ownerSessionId: 's1', state: 'pinned' })
    const flip = new Set([agentless.id])
    const watcher = new PendingPinWatcher(fakeService([agentless, mine], flip), async (s, t) => void wakes.push([s, t]), {})
    expect(await watcher.tick()).toEqual([])
    expect(await watcher.wakeRecentTerminals('s1')).toEqual([mine.id])
    expect(await watcher.wakeRecentTerminals('s1')).toEqual([])
    expect(wakes).toHaveLength(1)
  })
})

describe('storeAsFbl: progressive checkpointing and resume', () => {
  const leafBytes = [new TextEncoder().encode('leaf-0'), new TextEncoder().encode('leaf-1'), new TextEncoder().encode('leaf-2')]
  const piece = (i: number) => `bafkzcibfakeleafpiece${i.toString().padStart(4, '0')}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`
  function deps(uploaded: number[]) {
    return {
      storeLeaf: async (bytes: Uint8Array) => {
        const i = leafBytes.findIndex(b => b.length === bytes.length && b.every((v, j) => v === bytes[j]))
        uploaded.push(i)
        return { cid: cidBytesToStr(rawLeafCid(bytes)), pieceCid: piece(i) }
      },
      storeManifest: async () => ({ pieceCid: piece(99) }),
    }
  }
  const source = {
    count: leafBytes.length,
    totalBytes: leafBytes.reduce((n, b) => n + b.length, 0),
    read: async (i: number) => leafBytes[i]!,
  }

  it('checkpoints every newly stored leaf and skips checkpointed ones on resume', async () => {
    const uploaded: number[] = []
    const repaired: Array<[number, number, string]> = []
    const result = await storeAsFbl(source, deps(uploaded), {
      knownLeafPieces: [piece(0)],
      onLeafStored: async (index, total, leafPieceCid) => void repaired.push([index, total, leafPieceCid]),
    })
    expect(uploaded).toEqual([1, 2])
    expect(repaired).toEqual([[1, 3, piece(1)], [2, 3, piece(2)]])
    expect(result.leafPieces).toEqual([piece(0), piece(1), piece(2)])
  })

  it('without a checkpoint every leaf uploads and reports progress', async () => {
    const uploaded: number[] = []
    const repaired: number[] = []
    const result = await storeAsFbl(source, deps(uploaded), {
      onLeafStored: index => void repaired.push(index),
    })
    expect(uploaded).toEqual([0, 1, 2])
    expect(repaired).toEqual([0, 1, 2])
    expect(result.leafPieces).toEqual([piece(0), piece(1), piece(2)])
  })
})

describe('SynapseRuntime pending lifecycle (fake backend)', () => {
  function fakeRuntime(overrides: Record<string, unknown> = {}) {
    const emits: Array<[string, unknown]> = []
    const ctx: any = {
      emit: (name: string, event: unknown) => void emits.push([name, event]),
      reflect: { get: () => undefined },
    }
    const rt: any = new storageSynapse.SynapseRuntime(ctx, 'agent', { rpcUrl: 'https://rpc.example' })
    rt.filecoin = {
      pin: async (cid: string) => ({ cid, provider: 'filecoin', expiresAt: -1, redundancy: 0 }),
      checkPin: async (cid: string) => ({ cid, provider: 'filecoin', expiresAt: 0, redundancy: 1, pieceCid: PIECE }),
      store: async () => { throw new Error('fetch failed') },
      ...overrides,
    }
    return { rt, emits }
  }

  it('pin() emits synapse/pinned only on verified redundancy', async () => {
    const { rt, emits } = fakeRuntime()
    const st = await rt.pin('bafyunverified')
    expect(st.redundancy).toBe(0)
    expect(emits).toEqual([])
  })

  it('refresh finalizes a parked pin and emits exactly once', async () => {
    const { rt, emits } = fakeRuntime()
    const rec = await rt.beginPinRecord({ contentKey: cidContentKey('bafyparked'), title: 'parked', cid: 'bafyparked', sessionId: 's1' })
    expect(rec.state).toBe('pending_verification')
    const fresh = await rt.refreshPinRecord(rec.id)
    expect(fresh.state).toBe('pinned')
    expect(emits).toEqual([['synapse/pinned', { cid: 'bafyparked', pieceCid: PIECE, redundancy: 1 }]])
    const again = await rt.refreshPinRecord(rec.id)
    expect(again.state).toBe('pinned')
    expect(emits).toHaveLength(1)
    expect(rt.pinStatusFromRecord(again)).toMatchObject({ state: 'pinned', pending: false, redundancy: 1, pieceCid: PIECE })
  })

  it('a flight that cannot verify parks in pending_verification instead of claiming success', async () => {
    const prior = { ...storageSynapse.internals }
    storageSynapse.internals.probeRetryMs = 0
    storageSynapse.internals.probeWindowMs = 0
    try {
      const { rt } = fakeRuntime()
      const rec = await rt.beginPinRecord({ contentKey: cidContentKey('bafyslow'), title: 'slow', cid: 'bafyslow', sessionId: 's1' })
      const done = await rt.startPinFlight(rec, { cid: 'bafyslow' })
      expect(done.state).toBe('pending_verification')
      expect(done.error).toContain('not yet confirmed live')
    } finally {
      Object.assign(storageSynapse.internals, prior)
    }
  })

  it('an ambiguous transport failure parks for probing — never failed, never blind-resubmitted', async () => {
    const { rt } = fakeRuntime()
    const dir = await tmpDir()
    const file = join(dir, 'artifact.bin')
    await writeFile(file, 'maybe-stored')
    const { createHash } = await import('node:crypto')
    const sha = createHash('sha256').update('maybe-stored').digest('hex')
    const rec = await rt.beginPinRecord({ contentKey: shaContentKey(sha), title: 'artifact.bin', sessionId: 's1', path: file, sha256: sha })
    const done = await rt.startPinFlight(rec, { path: file })
    expect(done.state).toBe('pending_verification')
    expect(done.code).toBe('SYNAPSE_TRANSPORT_UNKNOWN')
    expect(done.error).toContain('ambiguous store outcome')
  })

  it('listPendingPins is session-scoped and drops records that verify during refresh', async () => {
    const { rt } = fakeRuntime()
    await rt.beginPinRecord({ contentKey: cidContentKey('bafys1'), title: 's1 pin', cid: 'bafys1', sessionId: 's1' })
    await rt.beginPinRecord({ contentKey: cidContentKey('bafys2'), title: 's2 pin', cid: 'bafys2', sessionId: 's2' })
    expect(await rt.listPendingPins('s1')).toEqual([])
    expect((await rt.getPinRecord((await rt.findPinByCid('bafys1')).id))?.state).toBe('pinned')
    expect((await rt.findPinByCid('bafys2'))?.state).toBe('pending_verification')
  })

  it('refreshPinRecord throws a classified NOT_FOUND for unknown ids', async () => {
    const { rt } = fakeRuntime()
    await expect(rt.refreshPinRecord('pin_nope00000000')).rejects.toMatchObject({ code: 'SYNAPSE_NOT_FOUND', permanent: true })
  })
})

describe('executor: synapse_pin pending flow + list/status rediscovery', () => {
  let live = false

  async function harness() {
    const ctx = new Context()
    await ctx.plugin(MemoryCredentials, { HAVEN_PRIVATE_KEY: '0x' + '11'.repeat(32), AGENT_WALLET_PASSPHRASE: 'hunter2' })
    const { default: WalletRuntime } = await import('dsh-wallet')
    await ctx.plugin(WalletRuntime as any, {
      wallets: { agent: { chain: 'evm', wallet: 'agent-main', keyRef: 'AGENT_WALLET_PASSPHRASE' } },
    })
    await ctx.plugin(HarnessSessionData)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(storageSynapse, {
      wallet: 'agent',
      rpcUrl: 'wss://api.calibration.node.glif.io/rpc/v1',
      networkMode: 'calibration',
      withCDN: false,
    } as any)
    const synapse: any = ctx.synapse
    synapse.pin = vi.fn(async (cid: string) => live
      ? { cid, provider: 'filecoin', expiresAt: 0, redundancy: 1, pieceCid: PIECE }
      : { cid, provider: 'filecoin', expiresAt: -1, redundancy: 0 })
    synapse.checkPin = vi.fn(async (cid: string) => live
      ? { cid, provider: 'filecoin', expiresAt: 0, redundancy: 1, pieceCid: PIECE }
      : { cid, provider: 'filecoin', expiresAt: -1, redundancy: 0 })
    let calls = 0
    const execute = async (name: string, args: Record<string, unknown>) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(`call-${calls += 1}`), name, arguments: JSON.stringify(args) }],
        signal: testSignal,
      })
      return batch.results[0]!.result
    }
    return { ctx, execute }
  }

  it('waitMs-bounded pin parks pending, list_pins rediscovers it, status by id finalizes', async () => {
    const prior = { ...storageSynapse.internals }
    storageSynapse.internals.probeRetryMs = 0
    storageSynapse.internals.probeWindowMs = 0
    live = false
    try {
      const { execute } = await harness()
      const pinned = await execute('synapse_pin', { cid: 'bafypending', waitMs: 0 })
      expect(pinned.isError).toBe(false)
      const text = (pinned.content as Array<{ text: string }>)[0]!.text
      expect(text).toContain('pending_verification')
      expect(text).toContain('synapse_list_pins')

      const list = await execute('synapse_list_pins', {})
      expect(list.isError).toBe(false)
      const listText = (list.content as Array<{ text: string }>)[0]!.text
      const idMatch = listText.match(/pin_[0-9a-f]{12}/)
      expect(idMatch, listText).not.toBeNull()
      const id = idMatch![0]
      expect(listText).toContain('bafypending')

      const unknown = await execute('synapse_pin_status', { id: 'pin_000000000000' })
      expect(unknown.isError).toBe(true)

      live = true
      const status = await execute('synapse_pin_status', { id })
      expect(status.isError).toBe(false)
      expect((status.content as Array<{ text: string }>)[0]!.text).toContain('pinned')

      const drained = await execute('synapse_list_pins', {})
      expect((drained.content as Array<{ text: string }>)[0]!.text).toContain('No pending pins')
    } finally {
      live = false
      Object.assign(storageSynapse.internals, prior)
    }
  })

  it('rejects a negative waitMs as a permanent invalid request', async () => {
    const { execute } = await harness()
    const result = await execute('synapse_pin', { cid: 'bafy', waitMs: -5 })
    expect(result.isError).toBe(true)
  })

  it('rejects empty strings, missing files, and directories with actionable recovery messages', async () => {
    const { execute } = await harness()
    const blankCid = await execute('synapse_pin', { cid: '   ' })
    expect(blankCid.isError).toBe(true)
    expect((blankCid.content as Array<{ text: string }>)[0]!.text).toContain('non-empty')

    const missingFile = await execute('synapse_pin', { path: join(await tmpDir(), 'missing.bin') })
    expect(missingFile.isError).toBe(true)
    expect((missingFile.content as Array<{ text: string }>)[0]!.text).toContain('local file not found')

    const dirPath = await tmpDir()
    const isDir = await execute('synapse_pin', { path: dirPath })
    expect(isDir.isError).toBe(true)
    expect((isDir.content as Array<{ text: string }>)[0]!.text).toContain('directory, not a file')

    const blankStatusId = await execute('synapse_pin_status', { id: '  ' })
    expect(blankStatusId.isError).toBe(true)
    expect((blankStatusId.content as Array<{ text: string }>)[0]!.text).toContain('synapse_list_pins')
  })

  it('renders payment-specific recovery pointers on failed pins and wake notices', async () => {
    const { ctx, execute } = await harness()
    const rt = ctx.synapse
    const failedPay = record({
      id: 'pin_payfail00001',
      state: 'failed',
      code: 'SYNAPSE_PAYMENT',
      error: 'insufficient USDFC in wallet',
    })
    await rt.pinStore.put(failedPay)
    const res = await execute('synapse_pin_status', { id: 'pin_payfail00001' })
    expect(res.isError).toBe(false)
    const text = (res.content as Array<{ text: string }>)[0]!.text
    expect(text).toContain('[SYNAPSE_PAYMENT]')
    expect(text).toContain('synapse_payment_status')
    expect(text).toContain('synapse_fund')

    const { pinWakeText } = await import('../src/pending.ts')
    const wakeText = pinWakeText(failedPay)
    expect(wakeText).toContain('[SYNAPSE_PAYMENT]')
    expect(wakeText).toContain('synapse_payment_status')
    expect(wakeText).toContain('synapse_fund')
  })
})
