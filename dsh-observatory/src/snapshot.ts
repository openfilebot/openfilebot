/**
 * Ledger rows, live file, and the public snapshot. No wallet, viem, or qBit.
 * @module dsh-observatory/snapshot
 */

export const LEDGER_KINDS = ['burn', 'balance', 'tokens', 'revenue', 'launch', 'state'] as const
export type LedgerKind = (typeof LEDGER_KINDS)[number]

export interface LedgerRow {
  ts: number
  kind: LedgerKind
  domain?: string
  category?: string
  amount?: number
  token?: string
  chain?: string
  address?: string
  usd?: number
  tokens?: number
  model?: string
  stream?: 'royalty' | 'gate' | 'bankr-fees' | 'other'
  cid?: string
  tx?: string
  symbol?: string
  factory?: string
  seedUsd?: number
  previous?: string
  current?: string
}

export interface GoalViewRow {
  domain?: string
  sessionId: string
  goalId?: string
  phase?: string
  activation?: string
  roundsStarted?: number
  maxGoalRounds?: number
  blockedCode?: string
  objective?: string
}

export interface TodoViewRow {
  domain?: string
  sessionId: string
  pending: number
  inProgress: number
  completed: number
  activeTask?: string
}

export interface ProbeError {
  source: string
  message: string
  ts?: number
  domain?: string
}

export interface DomainFleetRow {
  domain: string
  treasuryState: string
  totalValueUsd: number
  runwayDays: number
  catalogCount: number
  activeGoals: number
  agentId?: string
  owner?: string
  address?: string
  balanceSummary?: string
  activeTask?: string
  latestReceiptUrl?: string
}

export interface LiveFile {
  domain?: string
  fleet?: DomainFleetRow[]
  goals?: GoalViewRow[]
  todos?: TodoViewRow[]
  ts: number
  status: StatusRow[]
  downloads: DownloadRow[]
  treasury: TreasuryPill | null
  catalog: CatalogRow[]
  identity: IdentityRow | null
  xmtp: { status: string; reason?: string } | null
  probeErrors?: ProbeError[]
}

export interface StatusRow {
  program: string
  state: string
  uptime?: string
}

export interface DownloadRow {
  domain?: string
  client: string
  state: string
  progress: number
  bytesLeft?: number
  speed?: number
}

export interface TreasuryPill {
  domain?: string
  state: string
  totalValueUsd: number
  dailyBurnUsd: number
  runwayDays: number
  budget?: unknown
}

export interface CatalogRow {
  domain?: string
  cid: string
  provider?: string
  expiresAt?: number
  redundancy?: number
  gate: 'none' | 'aol' | 'nft' | 'memecoin' | 'datadao'
  token?: string
  chain?: string
  threshold?: string
  price?: number
}

export interface IdentityRow {
  domain?: string
  agentId?: string
  tokenUri?: string
  tx?: string
  owner?: string
  chain?: string
}

const DROP = new Set([
  'name', 'path', 'magnet', 'hash', 'infohash', 'info_hash', 'save_path', 'savepath',
  'content_path', 'contentpath', 'description', 'prompt', 'text', 'body', 'payload',
  'title', 'indexer', 'downloadurl', 'magneturl', 'encryptedaeskey', 'filename',
])

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (DROP.has(key.toLowerCase())) continue
    out[key] = redact(child)
  }
  return out
}

export function explorerUrl(chain: string | number | undefined, kind: 'address' | 'tx', value: string | undefined): string | undefined {
  if (!value) return undefined
  const id = String(chain ?? '')
  const host =
    id === '84532' || id === 'base-sepolia' ? 'https://sepolia.basescan.org' :
    id === '11155111' || id === 'sepolia' ? 'https://sepolia.etherscan.io' :
    id === '314159' || id === 'filecoin-calibration' ? 'https://calibration.filfox.info/en' :
    id === '314' || id === 'filecoin' ? 'https://filfox.info/en' :
    id === '8453' || id === 'base' ? 'https://basescan.org' :
    id === '1' || id === 'ethereum' ? 'https://etherscan.io' :
    undefined
  if (!host) return undefined
  if (host.includes('filfox')) return kind === 'tx' ? `${host}/message/${value}` : `${host}/address/${value}`
  return kind === 'tx' ? `${host}/tx/${value}` : `${host}/address/${value}`
}

export function sinceMs(since: string | null, now = Date.now()): number | undefined {
  if (since === '24h') return now - 24 * 60 * 60 * 1000
  if (since === '7d') return now - 7 * 24 * 60 * 60 * 1000
  if (since === '30d') return now - 30 * 24 * 60 * 60 * 1000
  return undefined
}

export function filterLedger(
  rows: readonly LedgerRow[],
  query: { kind?: string | null; since?: string | null; token?: string | null; domain?: string | null },
  now = Date.now(),
): LedgerRow[] {
  const cut = sinceMs(query.since ?? null, now)
  const dom = query.domain && query.domain !== 'all' ? query.domain : null
  return rows.filter(row => {
    if (dom && row.domain !== dom) return false
    if (query.kind && row.kind !== query.kind) return false
    if (query.token && row.token !== query.token && row.cid !== query.token) return false
    if (cut !== undefined && row.ts < cut) return false
    return true
  })
}

export function roiFor(launch: LedgerRow, rows: readonly LedgerRow[]): number {
  if (!launch.token) return 0
  let revenue = 0
  let cost = 0
  for (const row of rows) {
    if (row.token !== launch.token && row.cid !== launch.token) continue
    if (row.kind === 'revenue') revenue += row.amount ?? 0
    if (row.kind === 'burn' || row.kind === 'tokens') cost += row.amount ?? row.usd ?? 0
  }
  return revenue - cost
}

export function summarizeTodos(sessionId: string, todos: readonly { content: string; status: string }[]): TodoViewRow {
  const activeTask = todos.find(x => x.status === 'in_progress')?.content
  return {
    sessionId,
    pending: todos.filter(x => x.status === 'pending').length,
    inProgress: todos.filter(x => x.status === 'in_progress').length,
    completed: todos.filter(x => x.status === 'completed').length,
    ...(activeTask !== undefined ? { activeTask } : {}),
  }
}

export function goalRowFromChange(sessionId: string, change: Record<string, unknown>, prev?: GoalViewRow): GoalViewRow {
  const goal = (change['goal'] ?? {}) as Record<string, unknown>
  const blocked = goal['blockedReason'] as Record<string, unknown> | undefined
  if (change['operation'] === 'clear') return { sessionId, phase: 'cleared' }
  const goalId = typeof goal['id'] === 'string' ? goal['id'] : prev?.goalId
  const phase = typeof goal['phase'] === 'string' ? goal['phase'] : prev?.phase
  const activation = prev?.activation
  const roundsStarted = typeof goal['roundsStarted'] === 'number' ? goal['roundsStarted'] : prev?.roundsStarted
  const maxGoalRounds = typeof goal['maxGoalRounds'] === 'number' ? goal['maxGoalRounds'] : prev?.maxGoalRounds
  const blockedCode = blocked && typeof blocked['code'] === 'string' ? blocked['code'] : undefined
  const objective = typeof goal['objective'] === 'string' ? goal['objective'] : prev?.objective
  return {
    sessionId,
    ...(goalId !== undefined ? { goalId } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(activation !== undefined ? { activation } : {}),
    ...(roundsStarted !== undefined ? { roundsStarted } : {}),
    ...(maxGoalRounds !== undefined ? { maxGoalRounds } : {}),
    ...(blockedCode !== undefined ? { blockedCode } : {}),
    ...(objective !== undefined ? { objective } : {}),
  }
}

const TESTNET_CHAINS = new Set(['84532', 'base-sepolia', '11155111', 'sepolia', '314159', 'filecoin-calibration'])
const MAINNET_CHAINS = new Set(['8453', 'base', '1', 'ethereum', '314', 'filecoin'])

export type NetworkPosture = 'testnet' | 'mainnet' | 'mixed'

export function inferNetwork(chains: readonly (string | number | undefined)[]): NetworkPosture {
  let hasTestnet = false
  let hasMainnet = false
  for (const raw of chains) {
    if (raw == null || raw === '') continue
    const id = String(raw).toLowerCase()
    if (TESTNET_CHAINS.has(id)) hasTestnet = true
    else if (MAINNET_CHAINS.has(id)) hasMainnet = true
  }
  if (hasMainnet && !hasTestnet) return 'mainnet'
  if (hasMainnet && hasTestnet) return 'mixed'
  return 'testnet'
}

export function ipfsGatewayUrl(uri: string | undefined): string | undefined {
  if (!uri) return undefined
  if (uri.startsWith('http://') || uri.startsWith('https://')) return uri
  if (uri.startsWith('ipfs://')) {
    const rest = uri.slice('ipfs://'.length)
    return rest && !rest.startsWith('sha256:') ? `https://ipfs.io/ipfs/${rest}` : undefined
  }
  return undefined
}

export function cidGatewayUrl(cid: string | undefined): string | undefined {
  if (!cid) return undefined
  if (cid.startsWith('sha256:') || cid.startsWith('0x')) return undefined
  return `https://ipfs.io/ipfs/${cid}`
}

function formatBalanceAmount(amount: number, token: string | undefined): string {
  // Guard against legacy raw 18-decimal wei rows already persisted in ledger.jsonl.
  if (Number.isFinite(amount) && amount >= 1e12 && token && token.toUpperCase().includes('USD')) {
    return (amount / 1e18).toFixed(4).replace(/\.?0+$/, '')
  }
  if (!Number.isFinite(amount)) return '0'
  return amount % 1 === 0 ? String(amount) : amount.toFixed(4).replace(/\.?0+$/, '')
}

function isTestnetChain(chain: string | number | undefined): boolean {
  if (chain == null || chain === '') return false
  return TESTNET_CHAINS.has(String(chain).toLowerCase())
}

export function resolveIdentityChain(live: LiveFile, rows: readonly LedgerRow[]): string {
  if (live.identity?.chain) return live.identity.chain
  const owner = live.identity?.owner
  if (owner) {
    const ownerBalance = rows.find(r => r.kind === 'balance' && r.address === owner && r.chain)
    if (ownerBalance?.chain) return ownerBalance.chain
  }
  return 'sepolia'
}

export function buildSnapshot(
  rows: readonly LedgerRow[],
  live: LiveFile,
  query: { since?: string | null; token?: string | null; domain?: string | null } = {},
  now = Date.now(),
): Record<string, unknown> {
  const dom = query.domain && query.domain !== 'all' ? query.domain : null
  const byDom = <T extends { domain?: string }>(items: readonly T[] | undefined): T[] => {
    const list = items ?? []
    return dom ? list.filter(x => x.domain === dom) : [...list]
  }
  const windowed = filterLedger(rows, query, now)
  const launches = windowed.filter(row => row.kind === 'launch').map(row => ({
    ...row,
    explorer: explorerUrl(row.chain, 'tx', row.tx) ?? explorerUrl(row.chain, 'address', row.token),
    roi: roiFor(row, rows),
  }))
  const withLink = (row: LedgerRow) => ({
    ...row,
    explorer: explorerUrl(row.chain, 'address', row.address) ?? explorerUrl(row.chain, 'tx', row.tx) ?? explorerUrl(row.chain, 'address', row.token),
  })
  const identityChain = live.identity ? resolveIdentityChain(live, rows) : undefined
  const identity = live.identity
    ? {
        ...live.identity,
        chain: identityChain,
        explorer: explorerUrl(identityChain, 'tx', live.identity.tx) ?? explorerUrl(identityChain, 'address', live.identity.owner),
        tokenGateway: ipfsGatewayUrl(live.identity.tokenUri),
      }
    : null
  const catalogRows = byDom(live.catalog).map(row => ({
    ...row,
    explorer: explorerUrl(row.chain, 'address', row.token) ?? cidGatewayUrl(row.cid),
  }))
  const balances = windowed.filter(row => row.kind === 'balance').map(row => {
    const testnet = isTestnetChain(row.chain)
    const displayAmount = formatBalanceAmount(Number(row.amount ?? 0), row.token)
    return {
      ...withLink(row),
      ...(row.amount !== undefined ? { displayAmount, amount: Number(displayAmount) } : {}),
      ...(testnet ? { usd: 0, isTestnet: true } : {}),
    }
  })
  const revenue = windowed.filter(row => row.kind === 'revenue').map(withLink)
  const fleetRaw = live.fleet ?? []
  const filteredFleet = (dom ? fleetRaw.filter(f => f.domain === dom) : fleetRaw).map(f => {
    const domBalances = rows.filter(r => r.domain === f.domain && r.kind === 'balance')
    const latestBal = domBalances[domBalances.length - 1]
    const domLaunch = [...rows].reverse().find(r => r.domain === f.domain && (r.kind === 'launch' || r.kind === 'revenue') && r.tx)
    const domGoal = (live.goals ?? []).find(g => g.domain === f.domain && g.phase && g.phase !== 'cleared' && g.phase !== 'completed')
    const domTodo = (live.todos ?? []).find(t => t.domain === f.domain && t.activeTask)
    const domCat = (live.catalog ?? []).find(c => c.domain === f.domain && c.cid)
    const latestReceiptUrl = f.latestReceiptUrl
      ?? (domLaunch ? (explorerUrl(domLaunch.chain, 'tx', domLaunch.tx) ?? explorerUrl(domLaunch.chain, 'address', domLaunch.token)) : undefined)
      ?? (latestBal?.tx ? explorerUrl(latestBal.chain, 'tx', latestBal.tx) : undefined)
      ?? cidGatewayUrl(domCat?.cid)
    const balanceSummary = f.balanceSummary
      ?? (latestBal && latestBal.amount !== undefined && latestBal.token
        ? `${formatBalanceAmount(latestBal.amount, latestBal.token)} ${latestBal.token}${isTestnetChain(latestBal.chain) ? ' (testnet)' : ''}`
        : undefined)
    return {
      ...f,
      ...(f.address || f.owner || latestBal?.address ? { address: f.address ?? f.owner ?? latestBal?.address } : {}),
      ...(balanceSummary ? { balanceSummary } : {}),
      ...(f.activeTask || domGoal?.objective || domTodo?.activeTask ? { activeTask: f.activeTask ?? domTodo?.activeTask ?? domGoal?.objective } : {}),
      ...(latestReceiptUrl ? { latestReceiptUrl } : {}),
    }
  })
  const domains = [...new Set([
    ...fleetRaw.map(f => f.domain),
    ...rows.map(r => r.domain).filter((d): d is string => Boolean(d)),
  ])]
  const network = inferNetwork([
    identityChain,
    ...balances.map(r => r.chain),
    ...launches.map(r => r.chain),
    ...revenue.map(r => r.chain),
    ...catalogRows.map(r => r.chain),
  ])
  const liveTs = typeof live.ts === 'number' && live.ts > 0 ? live.ts : null
  const liveAgeMs = liveTs !== null ? Math.max(0, now - liveTs) : null
  return {
    generatedAt: now,
    liveTs,
    liveAgeMs,
    network,
    domains,
    fleet: filteredFleet,
    status: live.status,
    downloads: byDom(live.downloads),
    treasury: dom && live.treasury?.domain && live.treasury.domain !== dom ? null : live.treasury,
    balances,
    burn: windowed.filter(row => row.kind === 'burn'),
    tokens: windowed.filter(row => row.kind === 'tokens'),
    revenue,
    launches,
    catalog: catalogRows,
    identity,
    xmtp: live.xmtp,
    goals: byDom(live.goals),
    todos: byDom(live.todos),
    probeErrors: byDom(live.probeErrors),
  }
}

export const EMPTY_LIVE: LiveFile = {
  fleet: [],
  goals: [],
  todos: [],
  ts: 0,
  status: [],
  downloads: [],
  treasury: null,
  catalog: [],
  identity: null,
  xmtp: null,
  probeErrors: [],
}
