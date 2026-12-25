/**
 * dsh-wallet-tools — live on-chain wallet tools.
 *
 * Two model-facing tools over the `dsh-wallet` + `dsh-treasury` seams:
 *
 * - `wallet_info` — authoritative EVM address + funding guidance + live balance hint.
 * - `get_balances` — the balance query surface. Supports:
 *   - `live: false` (default) — treasury ledger read (fast, cached).
 *   - `live: true` — public RPC fetch (authoritative, price-aware).
 *   - `refresh: true` — alias for live + automatic treasury sync.
 *   - `sync: true` — persist live result to `ctx.treasury.updateBalances`.
 *
 * Live fetching is handled by `./live-balances.ts`: native `fetch` + `AbortController`,
 * sequential RPC fallback per chain, isolated per-chain/per-token failures, and a
 * Coingecko price oracle with static fallback. No external RPC SDK — keeps the
 * bundle auditable and dependency-free.
 *
 * Professional discipline:
 * - BigInt for all on-chain quantities (no precision loss in transport).
 * - Zod-style `schemastery` validation on every config field (fail-loud).
 * - Graceful degradation: a single RPC failure never blanks the whole portfolio.
 * - Explicit provenance: every balance line tags `rpcUrl` + `priceSource`.
 *
 * @module dsh-wallet-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from 'dsh-wallet'

import {
  createStaticPriceMap,
  DEFAULT_CHAINS,
  DEFAULT_TOKENS,
  fetchAllLiveBalances,
  filecoinPayToTreasuryRow,
  formatLiveAmount,
  toTreasuryBalances,
  type Erc20TokenConfig,
  type FilecoinPaySnapshot,
  type LiveFetchResult,
  type RpcChainConfig,
} from './live-balances.ts'

// Re-export live module for consumers that want to import it directly
export * from './live-balances.ts'

export const name = 'wallet-tools'
export const inject = ['wallet', 'tools', 'treasury'] as const

// ---------------------------------------------------------------------------
// Configuration — validated with schemastery, defaults are safe for prod
// ---------------------------------------------------------------------------

export interface Config {
  /** Configured wallet name whose address is returned by both tools. */
  readonly wallet: string
  /** When true, `get_balances` with `live`/`refresh` hits public RPCs. Default: true */
  readonly liveBalances?: boolean
  /** Per-call RPC timeout in ms (per URL, sequential fallback). */
  readonly rpcTimeoutMs?: number
  /** Override chain registry (e.g. add Base, Polygon). When omitted, {@link DEFAULT_CHAINS} is used. */
  readonly chains?: readonly RpcChainConfig[]
  /** Override token registry (e.g. add USDFC contract, extra ERC-20s). */
  readonly tokens?: readonly Erc20TokenConfig[]
  /** Disable price oracle and use static prices. Useful for offline / deterministic tests. */
  readonly disablePriceOracle?: boolean
}

export const Config: z<Config> = z.object({
  wallet: z.string().required(),
  liveBalances: z.boolean().default(true),
  rpcTimeoutMs: z.number().default(6_000),
  // chains/tokens are validated structurally when provided; undefined → defaults
  chains: z.array(z.object({
    chain: z.string().required(),
    chainId: z.number().required(),
    rpcUrls: z.array(z.string()).required(),
    nativeToken: z.string().required(),
    nativeDecimals: z.number().required(),
    label: z.string(),
  })).default(DEFAULT_CHAINS as unknown as RpcChainConfig[]),
  tokens: z.array(z.object({
    chain: z.string().required(),
    token: z.string().required(),
    address: z.string().required(),
    decimals: z.number().required(),
  })).default(DEFAULT_TOKENS as unknown as Erc20TokenConfig[]),
  disablePriceOracle: z.boolean().default(false),
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Narrow the treasury seam with explicit typing (avoids `as unknown` drift). */
interface TreasurySeam {
  report(): {
    state: string
    totalValueUsd: number
    dailyBurnUsd: number
    runwayDays: number
    balances: Array<{ chain: string; token: string; amount: number; usdEstimate: number }>
    recentExpenses: unknown[]
  }
  updateBalances(balances: readonly { chain: string; token: string; amount: number; usdEstimate: number }[]): Promise<{
    state: string
    runwayDays: number
    balances: Array<{ chain: string; token: string; amount: number; usdEstimate: number }>
  }>
}
interface WalletSeam {
  address(name: string): Promise<string>
  list(): Array<{
    name: string
    chain: string
    wallet: string
    keyRefConfigured?: boolean
    adapterRegistered?: boolean
  }>
}
/** Optional read seam on `ctx.synapse` (never hard-required — bundles stay isolated). */
interface SynapsePaymentSeam {
  paymentStatus?: () => Promise<FilecoinPaySnapshot>
}

/** Safely retrieve seams — throws a diagnosable error if the bundle is mis-mounted. */
function requireWallet(ctx: Context): WalletSeam {
  const w = (ctx as unknown as { wallet?: WalletSeam }).wallet
  if (!w || typeof w.address !== 'function') throw new Error('dsh-wallet seam not mounted (ctx.wallet missing) — check cordis.patch.yml mount order')
  return w
}
function requireTreasury(ctx: Context): TreasurySeam | undefined {
  const t = (ctx as unknown as { treasury?: TreasurySeam }).treasury
  if (!t || typeof t.report !== 'function') return undefined
  return t
}
function optionalSynapse(ctx: Context): SynapsePaymentSeam | undefined {
  try {
    const reflected = (ctx as unknown as { reflect?: { get?: (k: string) => unknown } }).reflect?.get?.('synapse')
    if (reflected && typeof (reflected as SynapsePaymentSeam).paymentStatus === 'function') {
      return reflected as SynapsePaymentSeam
    }
  } catch {}
  try {
    const direct = (ctx as unknown as { synapse?: SynapsePaymentSeam }).synapse
    if (direct && typeof direct.paymentStatus === 'function') return direct
  } catch {}
  return undefined
}

/**
 * Best-effort Filecoin Pay contract balance probe when `dsh-storage-synapse` is mounted.
 * Isolated from EOA RPC fetches: errors or timeouts degrade cleanly without blanking wallet balances.
 */
async function probeFilecoinPay(
  ctx: Context,
  targetChains: readonly RpcChainConfig[],
  timeoutMs: number,
): Promise<{ filecoinPay?: FilecoinPaySnapshot; filecoinPayError?: string }> {
  const synapse = optionalSynapse(ctx)
  if (!synapse?.paymentStatus) return {}
  const targetNames = new Set(targetChains.map(c => c.chain))
  const targetsFilecoin = targetNames.has('filecoin') || targetNames.has('filecoin-calibration')
  if (!targetsFilecoin) return {}
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const snap = await Promise.race([
      synapse.paymentStatus(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Filecoin Pay probe timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
    if (!targetNames.has(snap.chain)) return {}
    return { filecoinPay: snap }
  } catch (err) {
    return { filecoinPayError: err instanceof Error ? err.message : String(err) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Merge an optional Filecoin Pay contract snapshot into a live wallet result without mutating wallet rows. */
function attachFilecoinPay(
  result: LiveFetchResult,
  probe: { filecoinPay?: FilecoinPaySnapshot; filecoinPayError?: string },
): LiveFetchResult {
  if (probe.filecoinPay === undefined && probe.filecoinPayError === undefined) return result
  const contractUsd = probe.filecoinPay !== undefined ? filecoinPayToTreasuryRow(probe.filecoinPay).usdEstimate : 0
  return {
    ...result,
    totalValueUsd: result.totalValueUsd + contractUsd,
    ...(probe.filecoinPay !== undefined ? { filecoinPay: probe.filecoinPay } : {}),
    ...(probe.filecoinPayError !== undefined ? { filecoinPayError: probe.filecoinPayError } : {}),
  }
}

/** Resolve decimals from configured chains/tokens before falling back to token symbol defaults. */
function resolveTokenDecimals(
  chain: string,
  token: string,
  chains: readonly RpcChainConfig[],
  tokens: readonly Erc20TokenConfig[],
): number | undefined {
  const erc20 = tokens.find(t => t.chain === chain && t.token === token)
  if (erc20 !== undefined) return erc20.decimals
  const native = chains.find(c => c.chain === chain && c.nativeToken === token)
  if (native !== undefined) return native.nativeDecimals
  return undefined
}

/** Human-friendly runway label without leaving the 9999 sentinel unexplained. */
function formatRunway(runwayDays: number, dailyBurnUsd?: number): string {
  if (runwayDays >= 9999 && (dailyBurnUsd === undefined || dailyBurnUsd <= 0)) {
    return 'unlimited (no active burn)'
  }
  return `${runwayDays}d`
}

/** Concise policy posture suffix so the model knows whether spends are currently restricted. */
function formatTreasuryPolicyNote(state: string, hasBalances: boolean): string {
  if (!hasBalances) {
    return ' (unsynced ledger — policy gate dormant until first live sync; run get_balances with {"live":true,"sync":true})'
  }
  if (state === 'low') {
    return ' (policy: reserve locked; category caps enforced)'
  }
  if (state === 'critical') {
    return ' (policy: SURVIVAL MODE — only infrastructure, storage, and minimal inference <$0.10 permitted)'
  }
  if (state === 'depleted') {
    return ' (policy: HALTED — costed inference and tools denied until funded and synced via get_balances {"live":true,"sync":true})'
  }
  return ''
}

/** Summarize configured funding networks & assets (e.g. `ethereum (ETH, USDC), filecoin-calibration (tFIL, USDFC)`). */
function formatFundingNetworks(
  chains: readonly RpcChainConfig[],
  tokens: readonly Erc20TokenConfig[],
): string {
  if (chains.length === 0) return 'configured EVM/FEVM chains'
  return chains
    .map(c => {
      const assets = [c.nativeToken, ...tokens.filter(t => t.chain === c.chain).map(t => t.token)]
      return `${c.chain} (${assets.join(', ')})`
    })
    .join(', ')
}

/** Format actionable unconfigured-wallet diagnostics without crashing the tool call. */
function formatWalletUnavailable(
  walletName: string,
  reason: string,
  configured: ReturnType<WalletSeam['list']>,
): string {
  const roster = configured.length === 0
    ? 'none configured'
    : configured
        .map(w => {
          const flags: string[] = []
          if (w.keyRefConfigured !== undefined) flags.push(w.keyRefConfigured ? 'keyRef set' : 'no keyRef')
          if (w.adapterRegistered !== undefined) flags.push(w.adapterRegistered ? 'adapter ready' : 'adapter missing')
          return `${w.name} (chain ${w.chain}, selector ${w.wallet}${flags.length > 0 ? `, ${flags.join(', ')}` : ''})`
        })
        .join('; ')
  return `Wallet "${walletName}" is unavailable: ${reason}. Configured wallets: ${roster}. `
    + `Next: configure wallets.${walletName} ({ chain, wallet, keyRef }) under the wallet plugin in cordis.patch.yml, `
    + 'ensure the referenced credential env var is set, and mount a chain adapter (e.g. dsh-wallet-ethereum).'
}

/** Treasury display helper — read path only. */
function formatTreasuryTable(
  balances: Array<{ chain: string; token: string; amount: number; usdEstimate: number }>,
  chains: readonly RpcChainConfig[] = DEFAULT_CHAINS,
  tokens: readonly Erc20TokenConfig[] = DEFAULT_TOKENS,
): string {
  if (balances.length === 0) return 'none'
  // Reuse live formatter via smallest-unit interpretation: treasury `amount` is already in
  // smallest units (wei / base units). Derive human string without losing precision for
  // large 18-decimal values by going through BigInt when possible.
  return balances
    .map(b => {
      const raw = BigInt(Math.round(b.amount))
      const decimals = resolveTokenDecimals(b.chain, b.token, chains, tokens)
      const human = formatLiveAmount(b.token, raw, decimals)
      if (b.token === 'USDFC_PAY') {
        return `${b.chain}:USDFC_PAY (Filecoin Pay contract) ${human} USDFC`
      }
      return `${b.chain}:${b.token} ${human} ${b.token}`
    })
    .join(', ')
}

/** Format live result for model consumption — explicit, auditable, wallet EOA and contract balances separated. */
function formatLiveResult(
  result: LiveFetchResult,
  chainFilter?: string,
  chainsConfig: readonly RpcChainConfig[] = DEFAULT_CHAINS,
  tokensConfig: readonly Erc20TokenConfig[] = DEFAULT_TOKENS,
): string {
  const chains = chainFilter ? result.chains.filter(c => c.chain === chainFilter) : result.chains
  if (chains.length === 0) {
    return `Live fetch returned no chains for filter "${chainFilter}". Tried: ${result.chains.map(c => c.chain).join(', ')}.`
  }

  const lines: string[] = []
  let hasAnyBalance = false
  let hasNonZeroBalance = false

  for (const chain of chains) {
    if (chain.balances.length === 0) {
      lines.push(`· ${chain.chain} [wallet]: no balances — ${chain.error ?? 'unknown error'} (${chain.durationMs}ms)`)
      continue
    }
    hasAnyBalance = true
    const balStr = chain.balances
      .map(b => {
        if (b.raw > 0n) hasNonZeroBalance = true
        const decimals = b.decimals ?? resolveTokenDecimals(b.chain, b.token, chainsConfig, tokensConfig)
        const h = formatLiveAmount(b.token, b.raw, decimals)
        const usd = b.usdEstimate === 0
          ? (b.priceUsd === 0 ? 'price $0 (testnet)' : '$0.00')
          : `$${(b.usdEstimate / 1_000_000).toFixed(2)}`
        return `${b.token} ${h} (${usd}, via ${b.rpcUrl})`
      })
      .join(', ')
    const status = chain.success ? 'ok' : `partial — some token RPC reads failed (NOT confirmed zero): ${chain.error}`
    lines.push(`· ${chain.chain} [wallet, ${status}, ${chain.durationMs}ms]: ${balStr}`)
  }

  if (result.filecoinPay !== undefined && (!chainFilter || result.filecoinPay.chain === chainFilter)) {
    const fp = result.filecoinPay
    hasAnyBalance = true
    if (fp.depositedUsdfcRaw !== '0') hasNonZeroBalance = true
    const runwayStr = fp.runwayState === 'active'
      ? `${fp.runwayDays}d ${fp.runwayHours}h`
      : 'no active spend'
    const approvalStr = fp.warmStorageApproved ? 'Warm Storage approved' : 'Warm Storage NOT approved'
    lines.push(
      `· ${fp.chain} [Filecoin Pay contract]: USDFC ${fp.depositedUsdfc} deposited `
      + `(available ${fp.availableUsdfc}, locked ${fp.lockedUsdfc}; ${approvalStr}; runway: ${runwayStr})`,
    )
  } else if (result.filecoinPayError !== undefined) {
    lines.push(`· filecoin-pay [contract, unavailable]: ${result.filecoinPayError}`)
  }

  const header = hasAnyBalance
    ? `LIVE balances for ${result.walletAddress} (fetched ${result.fetchedAt}, prices: ${result.priceSource}) — total ~$${(result.totalValueUsd / 1_000_000).toFixed(2)}`
    : `LIVE fetch for ${result.walletAddress} returned no spendable balances (fetched ${result.fetchedAt})`

  // Chain filter that yields zero despite success → explicit hint
  if (!hasAnyBalance && chainFilter) {
    return `${header}\n${lines.join('\n')}\nNo balances for chain "${chainFilter}". Try without a filter.`
  }
  if (!hasNonZeroBalance) {
    lines.push(`Next: wallet holds zero on-chain funds on these chains — call wallet_info for the funding address (${result.walletAddress}) and supported networks.`)
  }
  return `${header}\n${lines.join('\n')}`
}

// ---------------------------------------------------------------------------
// Plugin apply — registers two tools
// ---------------------------------------------------------------------------

export function apply(ctx: Context, config: Config): void {
  const walletName = config.wallet
  const liveEnabled = config.liveBalances ?? true
  const timeoutMs = config.rpcTimeoutMs ?? 6_000
  const chains = (config.chains ?? DEFAULT_CHAINS) as readonly RpcChainConfig[]
  const tokens = (config.tokens ?? DEFAULT_TOKENS) as readonly Erc20TokenConfig[]
  const disablePriceOracle = config.disablePriceOracle ?? false
  const priceOptions = () => (disablePriceOracle ? { priceMap: createStaticPriceMap() } : {})

  // -----------------------------------------------------------------------
  // Tool 1: wallet_info — address + treasury hint + live probe (best-effort)
  // -----------------------------------------------------------------------
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'wallet_info',
        description:
          'Get the agent EVM wallet address, funding networks, and treasury/balance status. Takes no arguments. '
          + 'Returns the 0x address, chain family, configured funding chains/tokens, durable treasury state/runway, '
          + 'and (when liveBalances is enabled) a fast single-chain live RPC probe. '
          + 'Next: share the address to receive native gas or tokens, then call get_balances with {"live":true,"sync":true} '
          + 'after funding so on-chain balances sync into the treasury ledger (or synapse_payment_status for Filecoin Warm Storage).',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render(_args: unknown, value: string) {
            return [{ type: 'text', text: value }] as never
          },
        },
        presentCall: () => ({ card: 'generic', title: 'Wallet info', kind: 'read' }),
        execute: async () => {
          const wallet = requireWallet(ctx)

          // Treasury snapshot (always available when mounted)
          let treasuryInfo = 'Treasury (ctx.treasury) is not mounted — on-chain live balance reads remain available via get_balances {"live":true}.'
          const treasury = requireTreasury(ctx)
          if (treasury) {
            try {
              const report = treasury.report()
              const balancesDesc = formatTreasuryTable(report.balances, chains, tokens)
              const runwayDesc = formatRunway(report.runwayDays, report.dailyBurnUsd)
              const policyNote = formatTreasuryPolicyNote(report.state, report.balances.length > 0)
              treasuryInfo = `Treasury state: ${report.state} runway ${runwayDesc} balances [${balancesDesc}] (total $${(report.totalValueUsd / 1_000_000).toFixed(2)}, burn $${(report.dailyBurnUsd / 1_000_000).toFixed(4)}/day)${policyNote}`
            } catch {
              // Keep generic fallback — treasury read should never crash wallet_info
            }
          }

          let address: string
          try {
            address = await wallet.address(walletName)
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            return `${formatWalletUnavailable(walletName, msg, wallet.list())}\n${treasuryInfo}`
          }
          const entry = wallet.list().find(w => w.name === walletName)

          // Best-effort live probe (single chain, short timeout) — does not gate the response
          let liveHint = ''
          if (liveEnabled && treasury) {
            try {
              // Probe only calibration (the user's real chain) to keep wallet_info fast
              const calibration = chains.find(c => c.chain === 'filecoin-calibration')
                ?? chains.find(c => c.chain === 'filecoin')
                ?? chains[0]
              if (calibration) {
                const probeTimeout = Math.min(timeoutMs, 4_000)
                const [probed, fpProbe] = await Promise.all([
                  fetchAllLiveBalances(address, [calibration], tokens.filter(t => t.chain === calibration.chain), {
                    timeoutMs: probeTimeout,
                    ...priceOptions(),
                  }),
                  probeFilecoinPay(ctx, [calibration], probeTimeout),
                ])
                const liveLine = formatLiveResult(attachFilecoinPay(probed, fpProbe), undefined, chains, tokens)
                liveHint = `\nLive probe (${calibration.chain}): ${liveLine.replaceAll('\n', ' | ')}`
              }
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e)
              liveHint = `\nLive probe unavailable: ${msg} — treasury snapshot above is the durable fallback. Run get_balances with {"live":true} for a full multi-chain fetch.`
            }
          } else if (!liveEnabled) {
            liveHint = '\nLive RPC disabled by config (liveBalances:false) — enable it in cordis.patch.yml or rely on the treasury snapshot above.'
          }

          const chainLabel = entry?.chain ?? 'evm'
          const vaultLabel = entry?.wallet ?? walletName
          const networks = formatFundingNetworks(chains, tokens)
          return `Wallet ${walletName}: address ${address} chain ${chainLabel} (wallet entry ${vaultLabel}). ${treasuryInfo}${liveHint} To fund: send native gas or tokens to ${address} on ${networks}. Next: call get_balances {"live":true,"sync":true} for authoritative on-chain balances synced to treasury.`
        },
      }),
    ),
  )

  // -----------------------------------------------------------------------
  // Tool 2: get_balances — treasury + live RPC with optional treasury sync
  // -----------------------------------------------------------------------
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'get_balances',
        description:
          'Check the agent wallet and treasury balances across configured chains. '
          + 'Pass no arguments for a fast cached treasury ledger read; pass live:true for authoritative on-chain RPC balances '
          + '(plus Filecoin Pay contract deposit/runway when Synapse is mounted); pass live:true with sync:true (or legacy refresh:true) '
          + 'to persist live balances to ctx.treasury and recompute survival state/runway. Optional chain narrows output to one chain. '
          + 'Returns human-readable token balances, USD estimates, and treasury status. '
          + 'Next: call with {"live":true,"sync":true} after receiving funds or hitting treasury policy denials; if empty, call wallet_info for the funding address.',
        parameters: {
          chain: {
            type: 'string',
            description: 'Optional chain id filter (e.g. "ethereum", "filecoin", "filecoin-calibration"). Omit to query all configured chains.',
          },
          live: {
            type: 'boolean',
            description: 'When true, query public RPCs live (authoritative balances + Filecoin Pay contract probe) instead of the cached treasury ledger. Default false.',
          },
          sync: {
            type: 'boolean',
            description: 'When true alongside live:true, persist live balances to ctx.treasury so survival state and runway recompute durably. Default true when refresh:true, false otherwise.',
          },
          refresh: {
            type: 'boolean',
            description: 'Legacy alias for live:true + sync:true. Prefer passing live and sync explicitly.',
          },
        },
        output: {
          schema: { type: 'string' },
          render(_args: unknown, value: string) {
            return [{ type: 'text', text: value }] as never
          },
        },
        presentCall: args => ({
          card: 'generic',
          title: args.live || args.refresh
            ? `Live balances${args.chain ? ` (${args.chain})` : ''}`
            : `Treasury balances${args.chain ? ` (${args.chain})` : ''}`,
          kind: 'read',
        }),
        execute: async (args: { chain?: string; refresh?: boolean; live?: boolean; sync?: boolean }) => {
          const treasury = requireTreasury(ctx)

          // Determine intent: legacy refresh => live+sync
          const wantsLive = args.live === true || args.refresh === true
          const wantsSync = args.sync === true || args.refresh === true

          // Live path — authoritative RPC fetch
          if (wantsLive) {
            if (!liveEnabled) {
              return 'Live balances are disabled by plugin config (liveBalances:false). Set liveBalances:true in cordis.patch.yml, or call get_balances without live to read the cached treasury ledger.'
            }

            const wallet = requireWallet(ctx)
            let address: string
            try {
              address = await wallet.address(walletName)
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e)
              return `Cannot fetch live balances: ${formatWalletUnavailable(walletName, msg, wallet.list())}`
            }

            // Chain-filtered fetch: narrow chain registry when filter is set
            const targetChains = args.chain ? chains.filter(c => c.chain === args.chain) : chains
            if (args.chain && targetChains.length === 0) {
              const known = chains.map(c => c.chain).join(', ') || 'none'
              return `Unknown chain filter "${args.chain}". Known configured chains: ${known}. Pass one of these names or omit chain to query all.`
            }

            let liveResult: LiveFetchResult
            try {
              const [walletResult, fpProbe] = await Promise.all([
                fetchAllLiveBalances(address, targetChains, tokens, { timeoutMs, ...priceOptions() }),
                probeFilecoinPay(ctx, targetChains, timeoutMs),
              ])
              liveResult = attachFilecoinPay(walletResult, fpProbe)
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e)
              // Distinguish address / config errors from RPC errors
              const treasuryFallback = treasury ? (() => {
                try {
                  const r = treasury.report()
                  return ` Treasury fallback: state ${r.state} runway ${formatRunway(r.runwayDays, r.dailyBurnUsd)} balances [${formatTreasuryTable(r.balances, chains, tokens)}].`
                } catch {
                  return ''
                }
              })() : ''
              return `Live fetch failed: ${msg}.${treasuryFallback} Next: retry get_balances {"live":true} or omit live to read cached treasury balances.`
            }

            // Optionally sync to treasury (durably, so runway/state recompute)
            let syncNote = ''
            if (wantsSync && treasury) {
              try {
                // When a chain filter is active we must NOT blank other chains'
                // rows: read current treasury, replace only the fetched chains' slices.
                const treasuryBalances = toTreasuryBalances(liveResult)
                if (args.chain) {
                  const existing = treasury.report().balances.filter(b => b.chain !== args.chain)
                  const merged = [...existing, ...treasuryBalances]
                  const updated = await treasury.updateBalances(merged)
                  syncNote = `\nTreasury synced (chain ${args.chain}): state ${updated.state} runway ${formatRunway(updated.runwayDays)}.`
                } else {
                  // Full sync — whole sheet replace. Filter out zero-price testnet noise only
                  // if the sheet would otherwise be empty: keep whatever was fetched.
                  const updated = await treasury.updateBalances(treasuryBalances)
                  syncNote = `\nTreasury synced (all chains): state ${updated.state} runway ${formatRunway(updated.runwayDays)}.`
                }
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e)
                syncNote = `\nTreasury sync failed (live data NOT persisted): ${msg}`
              }
            } else if (wantsSync && !treasury) {
              syncNote = '\nTreasury sync requested but treasury seam is not mounted — live result not persisted.'
            } else if (!wantsSync) {
              syncNote = '\nTreasury NOT updated (pass {"live":true,"sync":true} to persist into the treasury ledger).'
            }

            // Also surface all wallet addresses agnostically
            let walletAddrs = ''
            try {
              const infos = wallet.list()
              if (infos.length > 1) {
                const parts = await Promise.all(
                  infos.map(async w => {
                    try {
                      return `${w.name}:${w.chain}=${await wallet.address(w.name)}`
                    } catch {
                      return `${w.name}:${w.chain}=<err>`
                    }
                  }),
                )
                walletAddrs = `\nWallets: ${parts.join(' | ')}`
              }
            } catch {}

            ctx.emit('wallet/balances', {
              address,
              balances: toTreasuryBalances(liveResult).map(balance => ({
                chain: balance.chain,
                token: balance.token,
                amount: balance.amount,
                usd: balance.usdEstimate,
              })),
            })
            return `${formatLiveResult(liveResult, args.chain, chains, tokens)}${syncNote}${walletAddrs}`
          }

          // -----------------------------------------------------------------
          // Treasury path — fast, durable, no RPC
          // -----------------------------------------------------------------
          if (!treasury) {
            return 'Treasury unavailable (ctx.treasury not mounted). Call get_balances with {"live":true} to query on-chain RPC balances directly (requires liveBalances:true).'
          }

          let report: ReturnType<TreasurySeam['report']>
          try {
            report = treasury.report()
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            return `Treasury read failed: ${msg}. Next: call get_balances with {"live":true} for a direct RPC check.`
          }

          // Chain-filtered view at presentation (not at seam)
          const view = args.chain ? report.balances.filter(b => b.chain === args.chain) : report.balances
          const runwayDesc = formatRunway(report.runwayDays, report.dailyBurnUsd)
          const policyNote = formatTreasuryPolicyNote(report.state, report.balances.length > 0)

          if (view.length === 0) {
            const knownChains = chains.map(c => c.chain)
            const unknownFilterNote = args.chain && !knownChains.includes(args.chain)
              ? ` Known configured chains: ${knownChains.join(', ') || 'none'}.`
              : ''
            try {
              const wallet = requireWallet(ctx)
              const infos = wallet.list()
              const addrs = infos.length === 0
                ? ['none configured']
                : await Promise.all(
                    infos.map(async w => {
                      try {
                        return `${w.name} (${w.chain}): ${await wallet.address(w.name)}`
                      } catch {
                        return `${w.name} (${w.chain}): <unavailable>`
                      }
                    }),
                  )
              const hint = liveEnabled
                ? ' Next: call get_balances with {"live":true,"sync":true} for authoritative on-chain data (the treasury ledger may be stale), or wallet_info for funding details.'
                : ' Next: call wallet_info for funding details.'
              return `No treasury balances for chain ${args.chain ?? 'any'} — state ${report.state} runway ${runwayDesc}${policyNote}.${unknownFilterNote} Wallets: ${addrs.join(' | ')}. Fund by sending native gas or tokens to the appropriate address.${hint}`
            } catch {
              return `No treasury balances for chain ${args.chain ?? 'any'} — state ${report.state} runway ${runwayDesc}${policyNote}.${unknownFilterNote}`
            }
          }

          const balancesDesc = formatTreasuryTable(view, chains, tokens)

          let walletAddrs = ''
          try {
            const wallet = requireWallet(ctx)
            const infos = wallet.list()
            const first = infos[0]
            if (infos.length === 1 && first !== undefined && first.name === walletName) {
              const addr = await wallet.address(walletName)
              walletAddrs = ` Wallet ${walletName} (${first.chain}): ${addr}.`
            } else if (infos.length > 0) {
              const parts = await Promise.all(
                infos.map(async w => {
                  try {
                    return `${w.name}:${w.chain}=${await wallet.address(w.name)}`
                  } catch {
                    return `${w.name}:${w.chain}=<err>`
                  }
                }),
              )
              walletAddrs = ` Wallets: ${parts.join(' | ')}.`
            }
          } catch {}

          const liveHint = liveEnabled ? ' Next: pass {"live":true} for authoritative RPC balances (or {"live":true,"sync":true} to update treasury).' : ''
          return `Treasury state: ${report.state} runway ${runwayDesc} balances [${balancesDesc}] (total $${(report.totalValueUsd / 1_000_000).toFixed(2)})${policyNote}.${walletAddrs}${liveHint}`
        },
      }),
    ),
  )
}
