import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createObservatoryServer, formatServeHelp } from '../src/serve.ts'
import { buildSnapshot, EMPTY_LIVE, explorerUrl, filterLedger, goalRowFromChange, redact, roiFor, summarizeTodos } from '../src/snapshot.ts'
import type { LedgerRow } from '../src/snapshot.ts'
import { ObservatoryStore } from '../src/store.ts'

describe('snapshot', () => {
  it('drops names, paths, and prompts', () => {
    expect(redact({ name: 'secret.mkv', path: '/data/x', progress: 0.4, prompt: 'hi' })).toEqual({ progress: 0.4 })
  })

  it('filters ledger panels by window and token', () => {
    const now = 1_700_000_000_000
    const rows: LedgerRow[] = [
      { ts: now - 2 * 86400000, kind: 'burn', amount: 1, token: '0xabc' },
      { ts: now - 10 * 86400000, kind: 'burn', amount: 9, token: '0xabc' },
      { ts: now - 1000, kind: 'revenue', amount: 5, token: '0xdef' },
    ]
    expect(filterLedger(rows, { since: '7d', token: '0xabc' }, now)).toEqual([rows[0]])
  })

  it('computes ROI only from rows that share a token', () => {
    const launch: LedgerRow = { ts: 1, kind: 'launch', token: '0xabc' }
    const rows: LedgerRow[] = [
      launch,
      { ts: 2, kind: 'revenue', token: '0xabc', amount: 10 },
      { ts: 3, kind: 'burn', token: '0xabc', amount: 4 },
      { ts: 4, kind: 'burn', token: 'USD', amount: 99 },
    ]
    expect(roiFor(launch, rows)).toBe(6)
    const snap = buildSnapshot(rows, EMPTY_LIVE)
    expect((snap['launches'] as Array<{ roi: number }>)[0]?.roi).toBe(6)
  })

  it('appends a ledger row and overwrites live', () => {
    const store = new ObservatoryStore(join(mkdtempSync(join(tmpdir(), 'obs-')), 'observatory'))
    store.append({ ts: 1, kind: 'burn', amount: 3, category: 'inference', description: 'secret' } as LedgerRow & { description: string })
    expect(store.readLedger()[0]).toEqual({ ts: 1, kind: 'burn', amount: 3, category: 'inference' })
    store.writeLive({ ...EMPTY_LIVE, ts: 2, downloads: [{ client: 'qbittorrent', state: 'downloading', progress: 0.5, name: 'nope' } as never] })
    expect(store.readLive().downloads[0]).toEqual({ client: 'qbittorrent', state: 'downloading', progress: 0.5 })
  })

  it('resolves Filfox explorer URLs for both Filecoin calibration and mainnet', () => {
    expect(explorerUrl('filecoin-calibration', 'tx', '0xabc')).toBe('https://calibration.filfox.info/en/message/0xabc')
    expect(explorerUrl('filecoin', 'tx', '0xdef')).toBe('https://filfox.info/en/message/0xdef')
    expect(explorerUrl(314, 'address', '0x123')).toBe('https://filfox.info/en/address/0x123')
  })

  it('resolves identity explorer URL with explicit chain or sepolia fallback', () => {
    const snapFallback = buildSnapshot([], {
      ...EMPTY_LIVE,
      identity: { agentId: '42', tx: '0xdeadbeef', owner: '0x1111111111111111111111111111111111111111', tokenUri: 'ipfs://bafy123/card.json' },
    })
    expect(snapFallback['identity']).toMatchObject({
      chain: 'sepolia',
      explorer: 'https://sepolia.etherscan.io/tx/0xdeadbeef',
      tokenGateway: 'https://ipfs.io/ipfs/bafy123/card.json',
    })
    expect(snapFallback['network']).toBe('testnet')

    const snapExplicit = buildSnapshot([], {
      ...EMPTY_LIVE,
      identity: { agentId: '7', chain: 'base', tx: '0xfeed' },
    })
    expect(snapExplicit['identity']).toMatchObject({
      chain: 'base',
      explorer: 'https://basescan.org/tx/0xfeed',
    })
    expect(snapExplicit['network']).toBe('mainnet')
  })

  it('propagates probeErrors into snapshot', () => {
    const snap = buildSnapshot([], {
      ...EMPTY_LIVE,
      probeErrors: [{ source: 'supervisorctl', message: 'ENOENT' }],
    })
    expect(snap['probeErrors']).toEqual([{ source: 'supervisorctl', message: 'ENOENT' }])
  })

  it('never turns sha256 digests into broken IPFS gateway URLs', () => {
    const snap = buildSnapshot([], {
      ...EMPTY_LIVE,
      catalog: [
        { cid: 'sha256:1bf88da074a501346e9f72ed86b9f620277fe98bd370f60ad74a6a67da6dae91', gate: 'none' },
        { cid: 'bafyrealcid123', gate: 'none' },
      ],
    })
    const catalog = snap['catalog'] as Array<{ cid: string; explorer?: string }>
    expect(catalog[0]?.explorer).toBeUndefined()
    expect(catalog[1]?.explorer).toBe('https://ipfs.io/ipfs/bafyrealcid123')
  })

  it('formats legacy raw wei and zeroes fake USD on testnet balances', () => {
    const snap = buildSnapshot(
      [
        {
          ts: 1,
          kind: 'balance',
          domain: 'music',
          chain: 'filecoin-calibration',
          token: 'USDFC_PAY',
          amount: 3394264570801914400,
          usd: 26434890,
        },
      ],
      {
        ...EMPTY_LIVE,
        fleet: [{ domain: 'music', treasuryState: 'unfunded', totalValueUsd: 0, runwayDays: 0, catalogCount: 0, activeGoals: 0 }],
      },
    )
    const balances = snap['balances'] as Array<{ amount: number; displayAmount: string; usd: number; isTestnet?: boolean }>
    expect(balances[0]).toMatchObject({ amount: 3.3943, displayAmount: '3.3943', usd: 0, isTestnet: true })
    const fleet = snap['fleet'] as Array<{ balanceSummary?: string }>
    expect(fleet[0]?.balanceSummary).toBe('3.3943 USDFC_PAY (testnet)')
  })
})

describe('goal + todo live views', () => {
  it('summarizes todo counts and active task', () => {
    expect(summarizeTodos('s1', [{content:'a',status:'completed'},{content:'b',status:'in_progress'},{content:'c',status:'pending'}])).toEqual({sessionId:'s1',pending:1,inProgress:1,completed:1,activeTask:'b'})
  })
  it('maps goal change to a live row with blocked code', () => {
    const row = goalRowFromChange('s1', {operation:'block', goal:{id:'g1',phase:'blocked',roundsStarted:3,maxGoalRounds:16,objective:'ship',blockedReason:{code:'treasury-depleted',message:'x'}}})
    expect(row).toMatchObject({goalId:'g1',phase:'blocked',blockedCode:'treasury-depleted',roundsStarted:3,maxGoalRounds:16})
    expect(goalRowFromChange('s1',{operation:'clear'})).toEqual({sessionId:'s1',phase:'cleared'})
  })
  it('exposes goals/todos in snapshot', () => {
    const snap = buildSnapshot([], {...EMPTY_LIVE, goals:[{sessionId:'s1',phase:'active'}], todos:[{sessionId:'s1',pending:1,inProgress:0,completed:2}]})
    expect(snap['goals']).toHaveLength(1); expect(snap['todos']).toHaveLength(1)
  })

  it('aggregates multi-domain subdirectories and filters by domain', () => {
    const rootDir = join(mkdtempSync(join(tmpdir(), 'obs-fleet-')), 'observatory')
    const rootStore = new ObservatoryStore(rootDir)
    const musicStore = new ObservatoryStore(join(rootDir, 'domains', 'music'))
    const stepStore = new ObservatoryStore(join(rootDir, 'domains', 'stepmania'))

    musicStore.append({ ts: 10, kind: 'burn', amount: 5, category: 'inference' })
    stepStore.append({ ts: 20, kind: 'launch', symbol: 'STEP', token: '0xstep', chain: 'base' })
    musicStore.writeLive({
      ...EMPTY_LIVE,
      ts: 100,
      treasury: { state: 'funded', totalValueUsd: 50_000_000, dailyBurnUsd: 1_000_000, runwayDays: 50 },
      catalog: [{ cid: 'bafkmusic', gate: 'datadao' }],
    })
    stepStore.writeLive({
      ...EMPTY_LIVE,
      ts: 200,
      treasury: { state: 'funded', totalValueUsd: 25_000_000, dailyBurnUsd: 500_000, runwayDays: 50 },
      catalog: [{ cid: 'bafkstep', gate: 'aol' }],
    })

    const fleetLive = rootStore.readFleetLive()
    const fleetLedger = rootStore.readFleetLedger()
    expect(fleetLive.fleet?.map(f => f.domain)).toEqual(['music', 'stepmania'])
    expect(fleetLive.treasury?.totalValueUsd).toBe(75_000_000)

    const allSnap = buildSnapshot(fleetLedger, fleetLive)
    expect(allSnap['domains']).toEqual(['music', 'stepmania'])
    expect(allSnap['catalog']).toHaveLength(2)

    const stepSnap = buildSnapshot(fleetLedger, fleetLive, { domain: 'stepmania' })
    expect(stepSnap['catalog']).toHaveLength(1)
    expect((stepSnap['catalog'] as Array<{ cid: string }>)[0]?.cid).toBe('bafkstep')
    expect(stepSnap['launches']).toHaveLength(1)
    expect(stepSnap['burn']).toHaveLength(0)
  })

  it('reports liveTs and liveAgeMs honestly in buildSnapshot', () => {
    const now = 1_700_000_050_000
    const emptySnap = buildSnapshot([], EMPTY_LIVE, {}, now)
    expect(emptySnap['liveTs']).toBeNull()
    expect(emptySnap['liveAgeMs']).toBeNull()

    const liveSnap = buildSnapshot([], { ...EMPTY_LIVE, ts: now - 12_500 }, {}, now)
    expect(liveSnap['liveTs']).toBe(now - 12_500)
    expect(liveSnap['liveAgeMs']).toBe(12_500)
  })
})

describe('observatory HTTP server', () => {
  it('serves /, /snapshot, /health, HEAD, 204 favicon, 404 JSON, and 405 on POST with no-store headers', async () => {
    expect(formatServeHelp()).toContain('OBSERVATORY_DIR')
    expect(formatServeHelp()).toContain('GET /health')

    const dir = join(mkdtempSync(join(tmpdir(), 'obs-srv-')), 'observatory')
    const store = new ObservatoryStore(dir)
    store.writeLive({
      ...EMPTY_LIVE,
      ts: Date.now(),
      status: [{ program: 'prowlarr', state: 'RUNNING' }],
    })

    const server = createObservatoryServer({ dir })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    try {
      const healthRes = await fetch(`${base}/health`)
      expect(healthRes.status).toBe(200)
      expect(healthRes.headers.get('cache-control')).toBe('no-store')
      const healthBody = await healthRes.json() as { ok: boolean; summary: string; ageText: string }
      expect(healthBody.ok).toBe(true)
      expect(healthBody.summary).toContain('Healthy')
      expect(healthBody.ageText).toBeDefined()

      const headHealth = await fetch(`${base}/health`, { method: 'HEAD' })
      expect(headHealth.status).toBe(200)

      const snapRes = await fetch(`${base}/snapshot?since=7d`)
      expect(snapRes.status).toBe(200)
      expect(snapRes.headers.get('cache-control')).toBe('no-store')
      const snapBody = await snapRes.json() as { liveTs: number | null; liveAgeMs: number | null }
      expect(typeof snapBody.liveTs).toBe('number')
      expect(typeof snapBody.liveAgeMs).toBe('number')

      const htmlRes = await fetch(`${base}/`)
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('OpenFileBot Fleet')

      const favRes = await fetch(`${base}/favicon.ico`)
      expect(favRes.status).toBe(204)

      const notFound = await fetch(`${base}/nonexistent`)
      expect(notFound.status).toBe(404)
      const nfBody = await notFound.json() as { endpoints: string[] }
      expect(nfBody.endpoints).toContain('/health')

      const postRes = await fetch(`${base}/snapshot`, { method: 'POST' })
      expect(postRes.status).toBe(405)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
