/**
 * dsh-bankr-launch — Bankr token launcher for DeepSeek Harness, over
 * `@bankr/launch-sdk` (replaces the retired mint.club dsh-royalty-router).
 *
 * Eight model-facing tools:
 * - `bankr_status` — factory status, chain quotes, pad terms + bond (read).
 * - `bankr_plan` — launch dry-run: predicted token, frozen terms,
 *   approvals, gas estimate. Sends nothing (read).
 * - `bankr_launch` — plan → approve → simulate → send (execute).
 * - `bankr_register_pad` — register your own open launchpad, paying the
 *   registry bond; the SDK cannot launch on Bankr's signed pad 0 (execute).
 * - `bankr_launch_info` — chain facts + trading status + fee state +
 *   index entry for one token (read).
 * - `bankr_launches` — Bankr's launch index listing for this chain (read).
 * - `bankr_claim` — claim one launch's fees for the wallet (execute).
 * - `bankr_claim_all` — claim everything owed on this chain (execute).
 *
 * Reads are free (`presentCall: {kind:'read'}`) — no signing, no spending.
 * Execute tools (`presentCall: {kind:'execute'}`) sign per operation
 * through `ctx.wallet` (the dsh-storage-synapse `toAccount` bridge
 * pattern; works with both `ows` and `raw` providers) and need a
 * `wallet` name in config plus `dsh-wallet` + `dsh-wallet-ethereum`
 * mounted. No new custody code: configuration carries names, never keys.
 * The plugin declares `inject = ['tools', 'wallet']`, so both must be
 * mounted (reads never sign, but Cordis forbids touching undeclared
 * services).
 *
 * Agent workflow: `bankr_status` (paused/gated? bond? pad terms) →
 * `bankr_register_pad` once per chain → `bankr_plan` (show the frozen
 * terms) → `bankr_launch` with the returned/intended `launchpadId` →
 * `bankr_launch_info` to verify → `bankr_claim`/`bankr_claim_all` to
 * sweep the keep.
 *
 * @module dsh-bankr-launch
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import type { LaunchClient } from '@bankr/launch-sdk'
// Type-only: the read-back hook contract (runtime access to the guard stays
// optional via `ctx.reflect.get`, so this plugin mounts cleanly unguarded).
import type { CheckContext, CheckDecision } from 'dsh-exactly-once'
import { createExecuteClient, createReadClient, resolveChainOpts, type ChainOpts } from './chain.ts'
import {
  claimAllKeyFor,
  claimAllTool,
  claimKeyFor,
  claimTool,
  ExecuteLedger,
  internals,
  launchInfoTool,
  launchKeyFor,
  launchTool,
  launchesTool,
  planTool,
  registerPadKeyFor,
  registerPadTool,
  renderBankrClaim,
  renderBankrClaimAll,
  renderBankrLaunch,
  renderBankrLaunches,
  renderBankrLaunchInfo,
  renderBankrPlan,
  renderBankrRegisterPad,
  renderBankrStatus,
  statusTool,
  verifyClaim,
  verifyLaunch,
} from './tools.ts'
import type {
  ClaimArgs,
  LaunchArgs,
  RegisterPadArgs,
} from './tools.ts'
import {
  createSigningWallet,
  requireWalletName,
  resolveWalletAddress,
  withWalletLane,
} from './wallet.ts'

export { createExecuteClient, createReadClient, resolveChainOpts } from './chain.ts'
export type { ChainOpts, LaunchChain } from './chain.ts'
export {
  createSigningAccount,
  createSigningWallet,
  requireWalletName,
  resolveWalletAddress,
  withWalletLane,
} from './wallet.ts'
export * from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** A Bankr launch committed through `bankr_launch`. */
    'bankr/launched'(event: {
      chain: string
      token?: string
      symbol?: string
      tx?: string
      launchpadId?: string
    }): void
    /** A launchpad registration committed through `bankr_register_pad`. */
    'bankr/pad-registered'(event: {
      chain: string
      launchpadId?: string
      tx?: string
    }): void
    /** A fee claim committed through `bankr_claim`. */
    'bankr/claimed'(event: {
      chain: string
      token?: string
      tx?: string
      claimableTokenBefore?: string
      claimableQuoteBefore?: string
    }): void
  }
}

/** Cordis plugin name. */
export const name = 'bankr-launch'
/**
 * Tool registry plus the wallet seam. Cordis only lets a plugin touch
 * services it declares, so the wallet must be listed even though only the
 * execute tools sign — reads never invoke `ctx.wallet.sign*`, but the
 * plugin stays dormant where `dsh-wallet` is not mounted (same shape as
 * `dsh-storage-synapse`). `dsh-wallet-ethereum` is additionally required
 * for actual signing.
 */
export const inject = ['tools', 'wallet'] as const

/** Plugin configuration — chain, RPC, default pad, signing wallet. No secrets. */
export interface Config {
  /** SDK chain name: base | robinhood | arbitrum | arc | ethereum | bnb (default base). */
  readonly chain?: string
  /** EIP-155 chain id; names the chain when `chain` is unset (default 8453). */
  readonly chainId?: number
  /** RPC endpoint. SDK chain default when unset; required on Arc. */
  readonly rpcUrl?: string
  /** Default launchpad id (decimal string) for plans/launches naming none.
   * Set it after `bankr_register_pad` returns your pad id. */
  readonly launchpadId?: string
  /**
   * dsh-wallet name that signs `bankr_launch` / `bankr_register_pad` /
   * `bankr_claim` / `bankr_claim_all`. Reads work without it (plans then
   * need an explicit `launcher` arg).
   */
  readonly wallet?: string
  /** Register launches with Bankr's index at 5 confirmations (default true). */
  readonly indexRegistration?: boolean
  /** Bankr API base URL override (default https://api.bankr.bot). */
  readonly apiUrl?: string
}

export const Config: z<Config> = z.object({
  chain: z.string().default('base'),
  chainId: z.number(),
  rpcUrl: z.string(),
  launchpadId: z.string(),
  wallet: z.string(),
  indexRegistration: z.boolean().default(true),
  apiUrl: z.string(),
})

const launchShape = {
  name: { type: 'string', required: true, description: 'Token name (1-100 characters).' },
  symbol: { type: 'string', required: true, description: 'Token symbol (1-20 characters).' },
  launchpadId: { type: 'string', description: 'Open launchpad id as a decimal string (e.g. "7"). Defaults to configured launchpadId. Never pass "0" (Bankr\'s signed pad) — call bankr_register_pad first to obtain your own.' },
  launcher: { type: 'string', description: 'Launcher EVM address (0x…, 42 chars). Defaults to the configured wallet; bankr_launch always broadcasts from the signing wallet.' },
  quote: { type: 'string', description: 'Quote token symbol listed by bankr_status (e.g. "WETH", "USDC") or a 0x… ERC-20 address. Default: chain wrapped native.' },
  metadataUri: { type: 'string', description: 'Token metadata URI (e.g. ipfs://…); frozen permanently at launch unless metadataAdmin is set.' },
  metadataAdmin: { type: 'string', description: 'EVM address (0x…) permitted to update metadataUri post-launch. Omit to freeze metadataUri forever.' },
  feeRecipient: { type: 'string', description: 'Single creator fee recipient (0x…). Default: launcher. Set feeRecipient OR feeRecipients, not both.' },
  feeRecipients: { type: 'array', description: 'Creator fee split: 1-10 entries [{address:"0x…", shareBps}] whose shareBps total 10000 (100 bps = 1%). Alternative to feeRecipient.' },
  devBuyAmount: { type: 'string', description: 'Optional initial dev buy in the quote token\'s smallest base units as a quoted decimal string (no decimal point — e.g. "10000000000000000" for 0.01 18-dec WETH or "25000000" for 25 6-dec USDC; large JSON numbers lose precision and are rejected). Funded from the signing wallet.' },
  devBuySlippageBps: { type: 'number', description: 'Dev-buy slippage tolerance in bps (100 bps = 1%, default 200). Requires devBuyAmount.' },
  startFdv: { type: 'string', description: 'Starting fully diluted valuation (FDV) in quote base units as a quoted decimal string. Required only for custom quotes not listed in bankr_status.' },
  curveName: { type: 'string', description: 'Built-in bonding curve preset: "runner_v1" (default), "degen", or "thin_topside". Set curveName OR curve, not both.' },
  curve: { type: 'object', additionalProperties: true, description: 'Custom curve: {bands:[{widthTicks,shareBps}]} (last band widthTicks 0) or {marketCaps:[…]}. Supported only on pads that permit custom curves (check bankr_status).' },
  supply: { type: 'string', description: 'Total token supply in 18-decimal base units as a quoted decimal string (e.g. "1000000000000000000000000000" for 1B tokens). Default: pad default.' },
  fees: { type: 'object', additionalProperties: true, description: 'Directional swap fee schedules in pips (10000 pips = 1%): {buy:{startPips,steadyPips,decaySecs}, sell:{…}}. Default: pad default. Set fees OR schedule, not both.' },
  schedule: { type: 'object', additionalProperties: true, description: 'Single fee schedule {startPips,steadyPips,decaySecs} in pips (10000 pips = 1%) applied to both buys and sells. Alternative to fees.' },
  holderShareBps: { type: 'number', description: 'Share of creator fees routed to token holders in bps (10000 = 100%). Default: pad default.' },
  autoLpBps: { type: 'number', description: 'Auto-liquidity share of the creator side in bps (100 bps = 1%). Default: pad default.' },
  buybackBps: { type: 'number', description: 'Buyback share of the creator side in bps (100 bps = 1%). Default: pad default.' },
  referrerBps: { type: 'number', description: 'Referrer slice of each swap fee in bps (100 bps = 1%). Default: pad default.' },
  feeCeilingPips: { type: 'number', description: 'With an extension: maximum combined base + extension fee in pips (10000 pips = 1%). Default: pad default.' },
  vesting: { type: 'object', additionalProperties: true, description: 'Creator token vesting: {bps, recipient?, cliffSeconds?, durationSeconds?}. Default: pad default.' },
  startTime: { type: 'number', description: 'Unix timestamp (seconds) when public trading opens (must fall within the pad\'s allowed window). Default: immediately at launch.' },
  deadlineSeconds: { type: 'number', description: 'Plan validity window in seconds (default 1200; increase for slow signers).' },
  extension: { type: 'object', additionalProperties: true, description: 'Optional hook extension preset passed to the SDK, e.g. {preset:"sniper_tax",buyPips,sellPips,endSecs}, {preset:"decay_tax",…}, or {preset:"pump_brake",…}. Default: none.' },
  salt: { type: 'string', description: 'Optional explicit bytes32 salt (0x + 64 hex chars). Default: derived deterministically from this launch intent so retries read back the committed token instead of double-launching.' },
  allowBankrPad: { type: 'boolean', description: 'Override local refusal of Bankr pad 0 (default false; the SDK cannot sign for pad 0 and will fail with AUTHORIZATION_INVALID).' },
} as const

/** What the execute read-back hooks consult: the attempt ledger plus chain reads. */
export interface ExecuteHookDeps {
  ledger: ExecuteLedger
  opts: ChainOpts
  /** A fresh read client per check (no wallet). */
  getClient: () => LaunchClient
  /** The configured wallet's address, if any (launcher/account default). */
  getLauncher: () => Promise<`0x${string}` | undefined>
}

/**
 * Build the exactly-once read-back hooks for the four execute tools over
 * one ledger: settled attempts replay, in-flight attempts report unknown
 * (the body attaches on dispatch), and ledger misses fall through to
 * chain read-back where one exists — `proceed` only on proven absence,
 * `unknown` when the chain cannot answer. Exported for tests; `apply`
 * registers these lazily.
 */
export function createExecuteHooks(deps: ExecuteHookDeps): {
  checkLaunch: (input: unknown) => Promise<CheckDecision>
  checkRegisterPad: (input: unknown) => Promise<CheckDecision>
  checkClaim: (input: unknown) => Promise<CheckDecision>
  checkClaimAll: (input: unknown) => Promise<CheckDecision>
} {
  /** Ledger-only peek for tools with no chain read-back. `resolve` supplies
   * the defaulted account/operator the send path keys on (the guard sees
   * raw args, where the wallet default is still implicit). */
  const ledgerOnly = (resolve: (input: never) => Promise<string>, keyOf: (input: never, who: `0x${string}`) => string) =>
    async (input: unknown): Promise<CheckDecision> => {
      let key: string
      try {
        const who = await resolve(input as never)
        key = keyOf(input as never, who as `0x${string}`)
      } catch {
        return { kind: 'unknown' }
      }
      const hit = deps.ledger.peek(key)
      if (hit === undefined) return { kind: 'unknown' }
      return hit.kind === 'replay' ? { kind: 'replay', value: hit.value } : { kind: 'unknown' }
    }
  const resolveWho = async (who: string | undefined): Promise<string> => {
    if (who !== undefined) return who
    const resolved = await deps.getLauncher()
    if (resolved === undefined) throw new Error('no wallet account to key on')
    return resolved
  }
  const checkLaunch = async (input: unknown): Promise<CheckDecision> => {
    const args = input as LaunchArgs
    const launcher = args.launcher !== undefined
      ? (args.launcher as `0x${string}`)
      : await deps.getLauncher().catch(() => undefined)
    if (launcher === undefined) return { kind: 'unknown' }
    let key: string
    try {
      key = launchKeyFor(args, launcher, deps.opts)
    } catch {
      return { kind: 'unknown' } // invalid args: the send surfaces the real error
    }
    const hit = deps.ledger.peek(key)
    if (hit !== undefined) return hit.kind === 'replay' ? { kind: 'replay', value: hit.value } : { kind: 'unknown' }
    let verdict: Awaited<ReturnType<typeof verifyLaunch>>
    try {
      verdict = await verifyLaunch(deps.getClient(), deps.opts, args, launcher)
    } catch {
      return { kind: 'unknown' }
    }
    if (verdict.state === 'committed') return { kind: 'replay', value: verdict.value }
    if (verdict.state === 'absent') return { kind: 'proceed' }
    return { kind: 'unknown' }
  }
  const checkRegisterPad = ledgerOnly(
    async (input: RegisterPadArgs) => resolveWho(input.operator),
    (input, who) => registerPadKeyFor(input, who))
  const checkClaim = async (input: unknown): Promise<CheckDecision> => {
    const args = input as ClaimArgs
    const account = args.account !== undefined
      ? (args.account as `0x${string}`)
      : await deps.getLauncher().catch(() => undefined)
    if (account === undefined) return { kind: 'unknown' }
    let key: string
    try {
      key = claimKeyFor(args, account)
    } catch {
      return { kind: 'unknown' }
    }
    const hit = deps.ledger.peek(key)
    if (hit !== undefined) return hit.kind === 'replay' ? { kind: 'replay', value: hit.value } : { kind: 'unknown' }
    let verdict: Awaited<ReturnType<typeof verifyClaim>>
    try {
      verdict = await verifyClaim(deps.getClient(), (args.token as `0x${string}`), account)
    } catch {
      return { kind: 'unknown' }
    }
    if (verdict.state === 'committed') return { kind: 'replay', value: verdict.value }
    if (verdict.state === 'absent') return { kind: 'proceed' }
    return { kind: 'unknown' }
  }
  const checkClaimAll = ledgerOnly(
    async (input: { account?: string }) => resolveWho(input.account),
    (_input, who) => claimAllKeyFor(who))
  return { checkLaunch, checkRegisterPad, checkClaim, checkClaimAll }
}

/**
 * Register the Bankr launcher tools.
 * @param ctx - Plugin context carrying the tool registry (and, for execute
 *   tools, the wallet seam).
 * @param config - Validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const opts = resolveChainOpts(config)
  const getLauncher = async (): Promise<`0x${string}` | undefined> => {
    if (config.wallet === undefined || config.wallet.trim() === '') return undefined
    try {
      return await resolveWalletAddress(ctx, config.wallet)
    } catch {
      return undefined
    }
  }
  const readDeps = async () => ({
    client: createReadClient(opts),
    opts,
    launcher: await getLauncher(),
  })
  // Signing client is built per execute: reads never touch ctx.wallet, and
  // a missing wallet name fails only when an execute tool actually runs.
  // A fresh SDK client per call also keeps its used-salt set per attempt.
  const executeDeps = async () => {
    const walletName = requireWalletName(config)
    const { walletClient, account } = await createSigningWallet(ctx, walletName, opts)
    return {
      client: createExecuteClient(opts, walletClient),
      opts,
      wallet: walletClient,
      account,
    }
  }
  // Exactly-once: one attempt ledger per mount plus lazily registered
  // read-back hooks (mount-order-proof: each execute call hooks up when the
  // guard is present, and works unguarded otherwise).
  const ledger = new ExecuteLedger()
  const hooks = createExecuteHooks({
    ledger,
    opts,
    getClient: () => createReadClient(opts),
    getLauncher,
  })
  let hooked = false
  const hookDisposers: Array<() => void> = []
  function ensureHooks(): void {
    if (hooked) return
    const guard = ctx.reflect.get('exactlyOnce') as
      | { registerCheck?: (name: string, fn: (check: CheckContext) => Promise<CheckDecision>) => () => void }
      | undefined
    if (guard === null || guard === undefined || typeof guard.registerCheck !== 'function') return
    hookDisposers.push(
      guard.registerCheck('bankr_launch', check => hooks.checkLaunch(check.args)),
      guard.registerCheck('bankr_register_pad', check => hooks.checkRegisterPad(check.args)),
      guard.registerCheck('bankr_claim', check => hooks.checkClaim(check.args)),
      guard.registerCheck('bankr_claim_all', check => hooks.checkClaimAll(check.args)),
    )
    hooked = true
  }
  ctx.effect(() => () => {
    for (const dispose of hookDisposers.splice(0)) {
      try {
        dispose()
      } catch {}
    }
    hooked = false
  })

  // ── bankr_status (live reads) ──────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_status',
    description:
      'Inspect the Bankr launch factory on the configured chain (free read, no signing). '
      + 'Pass an optional launchpadId (decimal string; defaults to configured launchpadId) to also fetch that pad\'s terms. '
      + 'Returns factory paused/gated status, supported quote tokens + decimals, registration bond, and pad levers. '
      + 'Next: if open and you have no pad yet, call bankr_register_pad once per chain (pad 0 is Bankr-signed and unusable); if you have an open launchpadId, call bankr_plan.',
    parameters: {
      launchpadId: { type: 'string', description: 'Optional launchpad id (decimal string, e.g. "7") whose bound terms to inspect. Defaults to configured launchpadId.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrStatus(v, opts) as never },
    execute: async (args: never): Promise<unknown> => statusTool(await readDeps(), args as never),
    presentCall: args => {
      const id = (args as unknown as { launchpadId?: string })?.launchpadId
      return { card: 'generic', title: id ? `Bankr status (pad #${id})` : 'Bankr status', kind: 'read' }
    },
  })))

  // ── bankr_plan (dry-run) ───────────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_plan',
    description:
      'Dry-run a Bankr token launch without signing or spending gas. '
      + 'Pass name, symbol, an open launchpadId (decimal string, never "0"), and optional quote/devBuyAmount (quoted base-unit integer)/curve/fees. '
      + 'Returns predictedToken, poolId, frozen launch terms, required ERC-20 approvals, and gas estimate. '
      + 'Next: verify terms (immutable once mined) and check wallet funds with get_balances {"live":true}, then call bankr_launch promptly with the same args (plans go stale when ticks move).',
    parameters: launchShape as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrPlan(v, opts) as never },
    execute: async (args: never): Promise<unknown> => planTool(await readDeps(), args as never),
    presentCall: args => ({ card: 'generic', title: `Launch plan ${(args as unknown as { symbol: string }).symbol}`, kind: 'read' }),
  })))

  // ── bankr_launch (approve → simulate → send; signs via ctx.wallet) ──
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_launch',
    description:
      'Deploy an ERC-20 token and its locked Uniswap v4 pool on Bankr (executes on-chain via ctx.wallet, funding gas and any devBuyAmount). '
      + 'Pass name, symbol, an open launchpadId (from bankr_register_pad or config; pad 0 is refused), and optional quote/devBuyAmount (quoted base-unit integer)/curve/fees — dry-run with bankr_plan first. '
      + 'Returns committed token address, poolId, launchpadId, and txHash (retries of identical intent replay/verify via deterministic salt instead of double-launching). '
      + 'Next: verify pool/trading/index state with bankr_launch_info; if rejected for gas/balance or pad errors, check get_balances {"live":true} or bankr_status.',
    parameters: launchShape as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrLaunch(v, opts) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const launchArgs = args as unknown as LaunchArgs
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const key = launchKeyFor(launchArgs, deps.account, opts)
      const { value: result, source } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => launchTool(deps, launchArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_launch timed out after ${ms}ms — the launch may have committed; `
            + 'retry with identical arguments so the attempt ledger and deterministic-salt check resolve it before any re-send',
          ),
          verify: () => verifyLaunch(deps.client, opts, launchArgs, deps.account),
        })
      if (source !== 'ledger') {
        const row = result as { token?: string; symbol?: string; txHash?: string; launchpadId?: string }
        ctx.emit('bankr/launched', {
          chain: opts.chain,
          token: row?.token,
          symbol: row?.symbol ?? launchArgs.symbol,
          tx: row?.txHash,
          launchpadId: row?.launchpadId,
        })
      }
      return result
    },
    presentCall: args => ({ card: 'generic', title: `Bankr launch ${(args as unknown as { symbol: string }).symbol}`, kind: 'execute' }),
  })))

  // ── bankr_register_pad (bond → own open launchpad; signs) ──────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_register_pad',
    description:
      'Register your own open Bankr launchpad on the configured chain (one on-chain tx paying the registry bond shown by bankr_status; required once per chain because pad 0 is Bankr-signed). '
      + 'Pass optional operator (0x…, default signing wallet), payees ([{address, shareBps}] of the pad fee share, default signing wallet at 10000 bps), and metadataUri. '
      + 'Returns the new launchpadId, txHash, and bondWei paid. '
      + 'Next: pass the returned launchpadId to bankr_plan and bankr_launch (or save it as launchpadId in config). Check bankr_status and get_balances {"live":true} before calling.',
    parameters: {
      operator: { type: 'string', description: 'Optional pad operator EVM address (0x…). Default: the signing wallet.' },
      payees: { type: 'array', description: 'Optional pad fee payees [{address:"0x…", shareBps}] sharing the pad\'s fee slice (10000 bps = 100%). Default: signing wallet at 10000.' },
      metadataUri: { type: 'string', description: 'Optional pad branding/metadata URI (must fit the registry byte limit).' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrRegisterPad(v, opts) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const padArgs = args as unknown as RegisterPadArgs
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const operator = padArgs.operator === undefined ? deps.account : (padArgs.operator as `0x${string}`)
      const key = registerPadKeyFor(padArgs, operator)
      const { value: result, source } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => registerPadTool(deps, padArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_register_pad timed out after ${ms}ms — the registration may have committed; `
            + 'retry with identical arguments so the attempt ledger resolves it before any re-send (a fresh registration pays a second bond)',
          ),
        })
      if (source !== 'ledger') {
        const row = result as { launchpadId?: string; txHash?: string }
        ctx.emit('bankr/pad-registered', {
          chain: opts.chain,
          launchpadId: row?.launchpadId,
          tx: row?.txHash,
        })
      }
      return result
    },
    presentCall: () => ({ card: 'generic', title: 'Register Bankr launchpad', kind: 'execute' }),
  })))

  // ── bankr_launch_info (live reads) ─────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_launch_info',
    description:
      'Inspect a single Bankr token launch on-chain and in Bankr\'s index (free read, no signing). '
      + 'Pass token (0x… ERC-20 address) and optional account (0x… fee recipient; defaults to the launch\'s first fee recipient). '
      + 'Returns on-chain pool/pad/fee configuration (info: null if not a Bankr launch on this chain), trading status, claimable token/quote fees, and index metadata (null until ~5 confirmations). '
      + 'Next: if claimable fees exceed gas, collect them with bankr_claim (or bankr_claim_all across all launches).',
    parameters: {
      token: { type: 'string', required: true, description: 'Launched ERC-20 token address (0x…, 42 chars).' },
      account: { type: 'string', description: 'Optional fee recipient EVM address (0x…) to inspect claimable fees for. Default: launch\'s first fee recipient.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrLaunchInfo(v, opts) as never },
    execute: async (args: never): Promise<unknown> => launchInfoTool(await readDeps(), args as never),
    presentCall: args => ({ card: 'generic', title: `Launch info ${(args as unknown as { token: string }).token}`, kind: 'read' }),
  })))

  // ── bankr_launches (index reads) ───────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_launches',
    description:
      'Browse launches from Bankr\'s public index on the configured chain, newest first (free read, no signing). '
      + 'Pass optional filters (launchpadId, launcher 0x…, builder slug, q name/symbol/0x search, limit 1-100, cursor from nextCursor, visibility "listed"|"all" — use "all" on Ethereum/BNB where launches are hidden by default). '
      + 'Returns matching launch rows plus nextCursor. '
      + 'Next: pass any tokenAddress to bankr_launch_info for authoritative on-chain trading and fee state, or pass nextCursor as cursor for the next page.',
    parameters: {
      launchpadId: { type: 'string', description: 'Optional launchpad id filter (decimal string).' },
      launcher: { type: 'string', description: 'Optional launcher address filter (0x…).' },
      builder: { type: 'string', description: 'Optional builder attribution slug filter.' },
      q: { type: 'string', description: 'Case-insensitive name/symbol substring, or an exact 0x… token address.' },
      limit: { type: 'number', description: 'Page size from 1 to 100 (default 20).' },
      cursor: { type: 'string', description: 'Pagination cursor from a previous call\'s nextCursor.' },
      visibility: { type: 'string', description: '"listed" (default) or "all" (include hidden launches — required on Ethereum and BNB).' },
    } as never,
    output: {
      schema: { type: 'object', additionalProperties: true } as never,
      render: (args, v) => renderBankrLaunches(v, opts, args as { visibility?: string }) as never,
    },
    execute: async (args: never): Promise<unknown> => launchesTool(await readDeps(), args as never),
    presentCall: () => ({ card: 'generic', title: 'Bankr launch index', kind: 'read' }),
  })))

  // ── bankr_claim (collect one launch's fees; signs) ─────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_claim',
    description:
      'Claim accrued trading fees for one Bankr launch (executes on-chain via ctx.wallet). '
      + 'Pass token (0x… ERC-20 address), optional account (0x… payout recipient, default signing wallet), and optional side ("token" or "quote"; omit to claim both). '
      + 'Returns pre-claim balances and submitted txHashes (retries verify on-chain zero balance to avoid duplicate claims). '
      + 'Next: check bankr_launch_info first so fees exceed gas; after claiming, call get_balances {"live":true,"sync":true} to update wallet/treasury balances.',
    parameters: {
      token: { type: 'string', required: true, description: 'Launched ERC-20 token address (0x…, 42 chars).' },
      account: { type: 'string', description: 'Optional fee account (0x…) to claim and receive payouts for. Default: signing wallet.' },
      side: { type: 'string', description: 'Optional single currency to claim: "token" or "quote". Omit to claim both.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrClaim(v, opts) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const claimArgs = args as unknown as ClaimArgs
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const account = claimArgs.account === undefined ? deps.account : (claimArgs.account as `0x${string}`)
      const key = claimKeyFor(claimArgs, deps.account)
      const { value: result, source } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => claimTool(deps, claimArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_claim timed out after ${ms}ms — the claim may have committed; `
            + 'retry with identical arguments so the attempt ledger and fee-state check resolve it before any re-send',
          ),
          verify: () => verifyClaim(deps.client, (claimArgs.token as `0x${string}`), account),
        })
      if (source !== 'ledger') {
        const row = result as { token?: string; txHashes?: string[]; claimableQuoteBefore?: string; claimableTokenBefore?: string }
        ctx.emit('bankr/claimed', {
          chain: opts.chain,
          token: row?.token,
          tx: row?.txHashes?.[row.txHashes.length - 1],
          claimableTokenBefore: row?.claimableTokenBefore,
          claimableQuoteBefore: row?.claimableQuoteBefore,
        })
      }
      return result
    },
    presentCall: args => {
      const a = args as unknown as { token: string; side?: string }
      return { card: 'generic', title: a.side ? `Claim ${a.side} fees ${a.token}` : `Claim fees ${a.token}`, kind: 'execute' }
    },
  })))

  // ── bankr_claim_all (collect everything owed; signs) ───────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_claim_all',
    description:
      'Sweep all Bankr launch fees and pull balances owed to an account on the configured chain (executes on-chain via ctx.wallet; live chains only — refused on forks). '
      + 'Pass optional account (0x… payout recipient; defaults to signing wallet). '
      + 'Returns ordered txHashes and the executed settlement plan. '
      + 'Next: call get_balances {"live":true,"sync":true} to confirm swept funds; on fork RPCs or to claim one token selectively, use bankr_claim instead.',
    parameters: {
      account: { type: 'string', description: 'Optional account (0x…) to sweep fees and pull balances for. Default: signing wallet.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderBankrClaimAll(v, opts) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const claimAllArgs = args as unknown as { account?: string }
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const account = claimAllArgs.account === undefined ? deps.account : (claimAllArgs.account as `0x${string}`)
      const key = claimAllKeyFor(account)
      const { value: result } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => claimAllTool(deps, claimAllArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_claim_all timed out after ${ms}ms — the claim may have committed; `
            + 'retry with identical arguments so the attempt ledger resolves it before any re-send',
          ),
        })
      return result
    },
    presentCall: () => ({ card: 'generic', title: 'Claim all Bankr fees', kind: 'execute' }),
  })))
}
