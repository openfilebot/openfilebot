import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { refreshLive } from './live.ts'
import type { CatalogRow, GoalViewRow, IdentityRow, LedgerRow, TodoViewRow, TreasuryPill } from './snapshot.ts'
import { goalRowFromChange, summarizeTodos } from './snapshot.ts'
import { ObservatoryStore } from './store.ts'

export const name = 'observatory'
export const inject = [] as const

export interface Config {
  /** Directory where redacted events.jsonl and live.json are written. */
  dir?: string
  /** Optional specialist domain tag (e.g. music, movies, tv, games, stepmania). */
  domain?: string
  /** Interval in milliseconds between live daemon/download probe refreshes. */
  pollMs?: number
  /** Loopback qBittorrent WebUI origin probed for active downloads. */
  qbittorrentUrl?: string
  /** Loopback Prowlarr origin pinged for daemon health. */
  prowlarrUrl?: string
  /** Path to supervisord Unix socket for daemon status polling. */
  supervisorSock?: string
  /** Path to the acquisition download store JSON file. */
  downloadStore?: string
}

export const Config: z<Config> = z.object({
  dir: z.string().default('/data/observatory').description('Directory where redacted observatory events.jsonl and live.json are stored.'),
  domain: z.string().description('Optional specialist domain slug (music, movies, tv, games, stepmania) attached to ledger rows.'),
  pollMs: z.number().default(15_000).description('Live probe refresh interval in milliseconds (default 15000).'),
  qbittorrentUrl: z.string().default('http://127.0.0.1:8080').description('Loopback qBittorrent WebUI URL probed for download progress.'),
  prowlarrUrl: z.string().default('http://127.0.0.1:9696').description('Loopback Prowlarr URL pinged for indexer daemon readiness.'),
  supervisorSock: z.string().default('/data/supervisor.sock').description('Unix socket path passed to supervisorctl status.'),
  downloadStore: z.string().default('/data/downloads/downloads.json').description('Path to the local download tracker JSON state file.'),
})

export function apply(ctx: Context, config: Config): void {
  const store = new ObservatoryStore(config.dir ?? '/data/observatory')
  const domainTag = config.domain?.trim() || undefined
  const appendRow = (row: LedgerRow) => store.append(domainTag ? { domain: domainTag, ...row } : row)
  const catalog = new Map<string, CatalogRow>()
  let treasury: TreasuryPill | null = null
  let identity: IdentityRow | null = null
  let xmtp: { status: string; reason?: string } | null = null
  const goals = new Map<string, GoalViewRow>()
  const todos = new Map<string, TodoViewRow>()
  const on = ctx.on.bind(ctx) as (event: string, fn: (payload: Record<string, unknown>) => void) => void

  on('treasury/expense', expense => {
    const token = typeof expense['token'] === 'string' ? expense['token'] : undefined
    const amount = Number(expense['amount'] ?? 0)
    const row: LedgerRow = {
      ts: Number(expense['timestamp'] ?? Date.now()),
      kind: 'burn',
      category: String(expense['category'] ?? 'tools'),
      amount,
      ...(token !== undefined ? { token } : {}),
    }
    appendRow(row)
    if (expense['category'] === 'inference') {
      const tokens = typeof expense['tokens'] === 'number' ? expense['tokens'] : undefined
      const model = typeof expense['model'] === 'string' ? expense['model'] : undefined
      appendRow({
        ts: row.ts,
        kind: 'tokens',
        usd: amount,
        amount,
        ...(tokens !== undefined ? { tokens } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(token !== undefined ? { token } : {}),
      })
    }
  })

  on('treasury/state-changed', change => {
    const report = (change['report'] ?? {}) as Record<string, unknown>
    treasury = {
      ...(domainTag ? { domain: domainTag } : {}),
      state: String(change['current'] ?? report['state'] ?? 'unknown'),
      totalValueUsd: Number(report['totalValueUsd'] ?? 0),
      dailyBurnUsd: Number(report['dailyBurnUsd'] ?? 0),
      runwayDays: Number(report['runwayDays'] ?? 0),
      budget: report['budget'],
    }
    appendRow({
      ts: Date.now(),
      kind: 'state',
      previous: String(change['previous'] ?? ''),
      current: String(change['current'] ?? ''),
    })
  })

  on('wallet/balances', payload => {
    const balances = Array.isArray(payload['balances']) ? payload['balances'] as Array<Record<string, unknown>> : []
    const address = typeof payload['address'] === 'string' ? payload['address'] : undefined
    for (const balance of balances) {
      appendRow({
        ts: Date.now(),
        kind: 'balance',
        chain: String(balance['chain'] ?? ''),
        token: String(balance['token'] ?? ''),
        amount: Number(balance['amount'] ?? 0),
        usd: Number(balance['usd'] ?? balance['usdEstimate'] ?? 0),
        ...(address !== undefined ? { address } : {}),
      })
    }
  })

  on('bankr/launched', payload => {
    const token = typeof payload['token'] === 'string' ? payload['token'] : undefined
    const symbol = typeof payload['symbol'] === 'string' ? payload['symbol'] : undefined
    const tx = typeof payload['tx'] === 'string' ? payload['tx'] : undefined
    const factory = typeof payload['launchpadId'] === 'string' ? payload['launchpadId'] : undefined
    const seedUsd = typeof payload['seedUsd'] === 'number' ? payload['seedUsd'] : undefined
    appendRow({
      ts: Date.now(),
      kind: 'launch',
      chain: String(payload['chain'] ?? ''),
      ...(token !== undefined ? { token } : {}),
      ...(symbol !== undefined ? { symbol } : {}),
      ...(tx !== undefined ? { tx } : {}),
      ...(factory !== undefined ? { factory } : {}),
      ...(seedUsd !== undefined ? { seedUsd } : {}),
    })
  })

  on('bankr/claimed', payload => {
    const token = typeof payload['token'] === 'string' ? payload['token'] : undefined
    const tx = typeof payload['tx'] === 'string' ? payload['tx'] : undefined
    const chain = typeof payload['chain'] === 'string' ? payload['chain'] : undefined
    appendRow({
      ts: Date.now(),
      kind: 'revenue',
      stream: 'bankr-fees',
      amount: Number(payload['amount'] ?? 0),
      ...(token !== undefined ? { token } : {}),
      ...(tx !== undefined ? { tx } : {}),
      ...(chain !== undefined ? { chain } : {}),
    })
  })

  on('catalog/upsert', payload => {
    const cid = String(payload['cid'] ?? '')
    if (!cid) return
    const prev = catalog.get(cid)
    const gate = payload['gate']
    const provider = typeof payload['provider'] === 'string' ? payload['provider'] : prev?.provider
    const expiresAt = typeof payload['expiresAt'] === 'number' ? payload['expiresAt'] : prev?.expiresAt
    const redundancy = typeof payload['redundancy'] === 'number' ? payload['redundancy'] : prev?.redundancy
    const token = typeof payload['token'] === 'string' ? payload['token'] : prev?.token
    const chain = typeof payload['chain'] === 'string' ? payload['chain'] : prev?.chain
    const threshold = typeof payload['threshold'] === 'string' ? payload['threshold'] : prev?.threshold
    catalog.set(cid, {
      cid,
      gate: gate === 'aol' || gate === 'nft' || gate === 'memecoin' || gate === 'datadao' ? gate : (prev?.gate ?? 'none'),
      ...(provider !== undefined ? { provider } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(redundancy !== undefined ? { redundancy } : {}),
      ...(token !== undefined ? { token } : {}),
      ...(chain !== undefined ? { chain } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
    })
  })

  on('synapse/pinned', payload => {
    const cid = String(payload['cid'] ?? '')
    if (!cid) return
    const prev = catalog.get(cid)
    catalog.set(cid, {
      cid,
      gate: prev?.gate ?? 'none',
      ...(prev?.provider !== undefined ? { provider: prev.provider } : {}),
      ...(prev?.expiresAt !== undefined ? { expiresAt: prev.expiresAt } : {}),
      ...(prev?.redundancy !== undefined ? { redundancy: prev.redundancy } : {}),
      ...(prev?.token !== undefined ? { token: prev.token } : {}),
      ...(prev?.chain !== undefined ? { chain: prev.chain } : {}),
      ...(prev?.threshold !== undefined ? { threshold: prev.threshold } : {}),
    })
  })

  on('synapse/funded', payload => {
    const chain = String(payload['chain'] ?? 'filecoin-calibration')
    const totalUsdfc = Number(payload['totalDepositedUsdfc'] ?? 0)
    const totalRaw = Number(payload['totalDepositedRaw'] ?? 0)
    // Prefer human-formatted USDFC units over raw 18-decimal wei.
    const amount = Number.isFinite(totalUsdfc) && totalUsdfc > 0
      ? totalUsdfc
      : (Number.isFinite(totalRaw) ? totalRaw / 1e18 : 0)
    const isTestnet = ['314159', 'filecoin-calibration', '11155111', 'sepolia', '84532', 'base-sepolia'].includes(chain.toLowerCase())
    const tx = typeof payload['txHash'] === 'string'
      ? payload['txHash']
      : typeof payload['allowanceTxHash'] === 'string'
        ? payload['allowanceTxHash']
        : undefined
    const address = typeof payload['address'] === 'string' ? payload['address'] : undefined
    appendRow({
      ts: Date.now(),
      kind: 'balance',
      chain,
      token: 'USDFC_PAY',
      amount,
      usd: isTestnet ? 0 : (Number.isFinite(totalUsdfc) ? Math.round(totalUsdfc * 1_000_000) : 0),
      ...(address !== undefined ? { address } : {}),
      ...(tx !== undefined ? { tx } : {}),
    })
  })

  on('erc8004/registered', payload => {
    const agentId = payload['agentId'] !== undefined ? String(payload['agentId']) : undefined
    const tokenUri = typeof payload['tokenUri'] === 'string' ? payload['tokenUri'] : undefined
    const tx = typeof payload['txHash'] === 'string' ? payload['txHash'] : undefined
    const owner = typeof payload['owner'] === 'string' ? payload['owner'] : undefined
    identity = {
      ...(domainTag ? { domain: domainTag } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(tokenUri !== undefined ? { tokenUri } : {}),
      ...(tx !== undefined ? { tx } : {}),
      ...(owner !== undefined ? { owner } : {}),
      chain: typeof payload['chain'] === 'string' || typeof payload['chain'] === 'number'
        ? String(payload['chain'])
        : typeof payload['chainId'] === 'string' || typeof payload['chainId'] === 'number'
          ? String(payload['chainId'])
          : 'sepolia',
    }
  })

  on('xmtp/status', payload => {
    const reason = typeof payload['reason'] === 'string' ? payload['reason'] : undefined
    xmtp = {
      status: String(payload['status'] ?? 'unknown'),
      ...(reason !== undefined ? { reason } : {}),
    }
  })

  on('goal/changed', payload => {
    const change = (payload['change'] ?? {}) as Record<string, unknown>
    const agent = payload['agent'] as { session?: { id?: string }; id?: string } | undefined
    const sessionId = String(agent?.session?.id ?? agent?.id ?? 'unknown')
    goals.set(sessionId, goalRowFromChange(sessionId, change, goals.get(sessionId)))
  })

  on('goal/activation-changed', payload => {
    const sessionId = String(payload['sessionId'] ?? 'unknown')
    const goal = payload['goal'] as Record<string, unknown> | undefined
    const prev = goals.get(sessionId) ?? { sessionId }
    const activation = typeof goal?.['activation'] === 'string' ? goal['activation'] : prev.activation
    const goalId = typeof goal?.['id'] === 'string' ? goal['id'] : prev.goalId
    goals.set(sessionId, {
      ...prev,
      ...(activation !== undefined ? { activation } : {}),
      ...(goalId !== undefined ? { goalId } : {}),
    })
  })

  ;(ctx.on as (e: string, fn: (...a: unknown[]) => void) => void)('session/event', (session, event) => {
    const ev = event as { type?: string; data?: { todos?: { content: string; status: string }[] } }
    if (ev?.type !== 'todo/write') return
    const sessionId = String((session as { id?: string })?.id ?? 'unknown')
    todos.set(sessionId, summarizeTodos(sessionId, ev.data?.todos ?? []))
  })

  const tick = () => {
    void refreshLive({
      qbittorrentUrl: config.qbittorrentUrl ?? 'http://127.0.0.1:8080',
      prowlarrUrl: config.prowlarrUrl ?? 'http://127.0.0.1:9696',
      supervisorSock: config.supervisorSock ?? '/data/supervisor.sock',
      downloadStore: config.downloadStore ?? '/data/downloads/downloads.json',
    }, [...catalog.values()], treasury, identity, xmtp, [...goals.values()], [...todos.values()])
      .then(live => store.writeLive(live))
      .catch(err => {
        console.error('[observatory] failed to refresh/write live snapshot:', err instanceof Error ? err.message : String(err))
      })
  }
  tick()
  const timer = setInterval(tick, config.pollMs ?? 15_000)
  on('dispose', () => clearInterval(timer))
}
