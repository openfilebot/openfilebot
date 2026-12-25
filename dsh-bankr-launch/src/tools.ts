/**
 * Tool logic for dsh-bankr-launch.
 *
 * Pure-ish functions over `@bankr/launch-sdk`, kept separate from the
 * Cordis wiring in `index.ts` so they are unit-testable without a harness:
 * - `statusTool` — factory status, chain quotes, pad terms + bond (RPC reads).
 * - `planTool` — launch dry-run: validated plan, predicted token, frozen
 *   terms, approvals, gas estimate. Sends nothing.
 * - `launchTool` — approve → simulate → send a Bankr launch (needs a signer).
 * - `registerPadTool` — register your own open launchpad (pays the bond).
 * - `launchInfoTool` — a launch from chain + trading status + fee state +
 *   Bankr's index entry.
 * - `launchesTool` — Bankr's launch index listing for this chain.
 * - `claimTool` / `claimAllTool` — claim launch fees owed to the wallet.
 *
 * Bigints cross the tool boundary as decimal strings; `jsonSafe` enforces
 * that recursively on the way out. The SDK validates every launch term
 * against the pad's ranges and throws coded, actionable errors — this
 * module translates shapes (decimal string → bigint, name → address) and
 * refuses the one case the SDK cannot do: Bankr's own signed pad (id 0).
 *
 * @module dsh-bankr-launch/tools
 */

import { createHash } from 'node:crypto'
import {
  CHAINS,
  type LaunchChain,
  type LaunchClient,
  type LaunchInput,
} from '@bankr/launch-sdk'
import { erc20Abi, type WalletClient } from 'viem'
import { readContract, waitForTransactionReceipt } from 'viem/actions'
import { parseLaunchpadId, type ChainOpts } from './chain.ts'

export interface ReadDeps {
  client: LaunchClient
  opts: ChainOpts
  /** Launcher for plans when the caller names none (the configured
   * wallet's address, resolved by index.ts without signing). */
  launcher?: `0x${string}` | undefined
}

/** Reads plus a signer: what the execute tools need. `index.ts` builds the
 * wallet client over `ctx.wallet`; tests pass a real or stub client. */
export interface ExecuteDeps extends ReadDeps {
  wallet: WalletClient
  /** The signing wallet's address: launcher and default fee account. */
  account: `0x${string}`
}

/** 0x-prefixed 20-byte address, or an actionable error (never echoes input). */
export function assertAddress(value: unknown, field: string): `0x${string}` {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`dsh-bankr-launch: ${field} must be a 0x-prefixed 20-byte address (42 chars: 0x + 40 hex digits)`)
  }
  return value as `0x${string}`
}

/** Decimal-string bigint, or an actionable error. Safe-integer numbers are
 * accepted too (small values survive JSON losslessly); larger magnitudes
 * must arrive quoted. */
export function big(value: unknown, field: string): bigint {
  try {
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim())
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  } catch { /* fall through to the error below */ }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new Error(
      `dsh-bankr-launch: ${field} must be a decimal-string integer in smallest base units `
      + '(quote large wei amounts as strings, e.g. "10000000000000000", because JSON numbers >2^53 lose precision)',
    )
  }
  if (typeof value === 'string' && /^-?\d+\.\d+$/.test(value.trim())) {
    throw new Error(
      `dsh-bankr-launch: ${field} must be a decimal-string integer in smallest base units `
      + '(no decimal point — convert whole tokens to base units, e.g. "10000000000000000" for 0.01 of an 18-decimal token)',
    )
  }
  throw new Error(
    `dsh-bankr-launch: ${field} must be a decimal-string integer in smallest base units (e.g. "10000000000000000")`,
  )
}

/** Plain number for bps/pips/seconds fields; decimal-string integers are
 * accepted too (models burned by the lossless-JSON rule send everything
 * quoted — rejecting those would trap callers both ways). */
export function num(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    if (Number.isSafeInteger(n)) return n
  }
  throw new Error(
    `dsh-bankr-launch: ${field} must be a number or decimal-string integer (whole integer units such as bps/pips/seconds, e.g. 200)`,
  )
}

/** Resolve the native gas currency metadata for a Bankr launch chain. */
function nativeCurrencyOf(chain: LaunchChain): { symbol: string; decimals: number } {
  const native = CHAINS[chain]?.viemChain?.nativeCurrency
  return {
    symbol: native?.symbol ?? 'ETH',
    decimals: native?.decimals ?? 18,
  }
}

/**
 * Format a decimal-string or bigint smallest-unit quantity into a readable
 * amount while keeping the exact raw base units visible for auditability.
 */
export function formatBaseUnits(
  raw: string | bigint | undefined,
  decimals = 18,
  symbol?: string,
): string {
  if (raw === undefined) return 'unknown'
  const rawStr = typeof raw === 'bigint' ? raw.toString() : raw.trim()
  if (!/^-?\d+$/.test(rawStr)) return rawStr
  const value = BigInt(rawStr)
  const negative = value < 0n
  const abs = negative ? -value : value
  const suffix = symbol ? ` ${symbol}` : ''
  if (abs === 0n) return `0${suffix}`
  const divisor = 10n ** BigInt(decimals)
  const whole = abs / divisor
  const frac = abs % divisor
  let human: string
  if (frac === 0n) {
    human = `${negative ? '-' : ''}${whole.toString()}`
  } else {
    const fracStr = frac.toString().padStart(decimals, '0').replace(/0+$/, '')
    const capped = fracStr.slice(0, 6).replace(/0+$/, '')
    if (capped.length === 0) {
      human = whole === 0n ? `${negative ? '-' : ''}<0.000001` : `${negative ? '-' : ''}${whole.toString()}`
    } else {
      human = `${negative ? '-' : ''}${whole.toString()}.${capped}`
    }
  }
  const unitName = decimals === 18 && (symbol === 'ETH' || symbol === 'BNB') ? 'wei' : 'base units'
  return `${human}${suffix} (${rawStr} ${unitName})`
}

/**
 * Classify common viem / RPC / `@bankr/launch-sdk` failures into actionable
 * recovery messages telling callers what failed and which tool/parameter fixes
 * it. Existing `dsh-bankr-launch:` validation errors pass through unchanged.
 */
export function translateBankrError(tool: string, opts: ChainOpts, cause: unknown): Error {
  if (cause instanceof Error && cause.message.startsWith('dsh-bankr-launch:')) return cause
  const raw = cause instanceof Error ? cause.message : String(cause)
  const { symbol: nativeSymbol } = nativeCurrencyOf(opts.chain)
  const isExecute = tool === 'bankr_launch' || tool === 'bankr_register_pad' || tool === 'bankr_claim' || tool === 'bankr_claim_all'

  if (/insufficient funds|exceeds the balance|gas \* price \+ value|INSUFFICIENT_FUNDS/i.test(raw)) {
    return new Error(
      `dsh-bankr-launch (${tool} on ${opts.chain}): insufficient native ${nativeSymbol} for gas or value — `
      + `check balances with get_balances {"live":true} (or wallet_info for the funding address), `
      + `fund the signing wallet on ${opts.chain} (chainId ${opts.chainId}), or lower/omit devBuyAmount. (${raw})`,
      { cause },
    )
  }
  if (/ERC20InsufficientBalance|transfer amount exceeds balance|ERC20InsufficientAllowance|insufficient allowance/i.test(raw)) {
    return new Error(
      `dsh-bankr-launch (${tool} on ${opts.chain}): insufficient quote token balance or allowance — `
      + 'check token balances with get_balances {"live":true}, lower/omit devBuyAmount, or choose another quote listed in bankr_status. '
      + `(${raw})`,
      { cause },
    )
  }
  if (/AUTHORIZATION_INVALID|UnauthorizedPad|InvalidLaunchpad|launchpad.*not found|pad 0/i.test(raw)) {
    return new Error(
      `dsh-bankr-launch (${tool} on ${opts.chain}): launchpad rejected authorization — `
      + 'Bankr pad 0 and signer-gated pads cannot be used directly; call bankr_register_pad to create your own open launchpad, '
      + `or inspect available pad terms with bankr_status. (${raw})`,
      { cause },
    )
  }
  if (tool === 'bankr_claim_all' && /fork|not available|unsupported/i.test(raw)) {
    return new Error(
      `dsh-bankr-launch (bankr_claim_all on ${opts.chain}): bulk index claims are unavailable on fork RPCs — `
      + `call bankr_claim {"token":"0x..."} per token instead. (${raw})`,
      { cause },
    )
  }
  if (/fetch failed|ECONNREFUSED|ETIMEDOUT|HTTP request failed|status: 429|timed out/i.test(raw)) {
    return new Error(
      `dsh-bankr-launch (${tool} on ${opts.chain}): RPC/network request failed — `
      + 'verify rpcUrl in bankr-launch config (or FORK_RPC env) and retry'
      + `${isExecute ? ' (the attempt ledger prevents duplicate sends)' : ''}. (${raw})`,
      { cause },
    )
  }
  return cause instanceof Error ? cause : new Error(`dsh-bankr-launch (${tool} on ${opts.chain}): ${raw}`, { cause })
}

/** Recursively render bigints as decimal strings (Infinity-safe) for tool output.
 * Mirrors JSON semantics for the rest: `undefined` (and functions/symbols)
 * are dropped from objects and nulled in arrays — the harness lossless
 * validator rejects `undefined` anywhere, while `JSON.stringify` would
 * silently drop it, hiding the mismatch until boot. */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return value > 0 ? 'infinity' : '-infinity'
  }
  if (Array.isArray(value)) return value.map((v) => jsonSafe(v) ?? null)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol')
        .map(([k, v]) => [k, jsonSafe(v)]),
    )
  }
  return value
}

export interface FeeScheduleArg {
  startPips?: number
  steadyPips?: number
  decaySecs?: number
}

export interface FeeRecipientArg {
  address: string
  shareBps: number
}

/** Tool-boundary launch args. Bigints are decimal strings; everything left
 * unset takes the launchpad's default (read it with `bankr_status`). */
export interface LaunchArgs {
  name: string
  symbol: string
  /** Launcher (msg.sender at the factory). Defaults to the configured
   * wallet; execute tools always launch from the signing wallet. */
  launcher?: string
  /** Launchpad id (decimal string). Defaults to config `launchpadId`.
   * Pad 0 (Bankr's own, Bankr-signed) is refused — register your own
   * pad with `bankr_register_pad` or name an open one. */
  launchpadId?: string | number
  /** Pass `allowBankrPad: true` to attempt pad 0 anyway (the SDK refuses
   * its missing signature with a coded error). */
  allowBankrPad?: boolean
  /** Named quote symbol for the chain ('WETH', 'USDC', …) or a 0x address. */
  quote?: string
  metadataUri?: string
  metadataAdmin?: string
  feeRecipient?: string
  feeRecipients?: FeeRecipientArg[]
  /** Dev buy in the quote's base units (decimal string). Native quote:
   * paid as msg.value; ERC-20 quote: approved to the factory. */
  devBuyAmount?: string
  devBuySlippageBps?: number | string
  /** Start FDV of the whole supply in quote base units (decimal string).
   * Required for quotes Bankr does not list. */
  startFdv?: string
  /** Built-in curve by name: runner_v1 | degen | thin_topside. */
  curveName?: string
  /** Custom curve bands {bands:[{widthTicks,shareBps}…], startFdvUsd?} or
   * {marketCaps:[…]} ranges (pad must allow own curves). */
  curve?: Record<string, unknown> | unknown[]
  /** Total supply in token base units (decimal string). Default: the pad's. */
  supply?: string
  /** Fee schedules in pips: {buy:{startPips,steadyPips,decaySecs}, sell:{…}}
   * or one `schedule` for both directions. Default: the pad's. */
  fees?: { buy?: FeeScheduleArg; sell?: FeeScheduleArg }
  schedule?: FeeScheduleArg
  holderShareBps?: number | string
  autoLpBps?: number | string
  buybackBps?: number | string
  referrerBps?: number | string
  feeCeilingPips?: number | string
  vesting?: {
    bps: number | string
    recipient?: string
    cliffSeconds?: number | string
    durationSeconds?: number | string
  }
  startTime?: number | string
  deadlineSeconds?: number | string
  /** Extension preset/custom input, passed through to the SDK verbatim
   * (e.g. {preset:'sniper_tax', buyPips, sellPips, endSecs}). */
  extension?: Record<string, unknown> | unknown[]
  /** Explicit bytes32 salt. Default (launches): derived deterministically
   * from the canonical launch input so a retry reads back instead of
   * double-launching; pass your own (e.g. vanity-mined) salt to override. */
  salt?: string
}

function buildSchedule(value: FeeScheduleArg | undefined, field: string): FeeScheduleArg | undefined {
  if (value === undefined) return undefined
  const out: FeeScheduleArg = {}
  if (value.startPips !== undefined) out.startPips = num(value.startPips, `${field}.startPips`)
  if (value.steadyPips !== undefined) out.steadyPips = num(value.steadyPips, `${field}.steadyPips`)
  if (value.decaySecs !== undefined) out.decaySecs = num(value.decaySecs, `${field}.decaySecs`)
  return out
}

export interface BuildLaunchOpts {
  /** Derive the salt from the canonical input (launch + read-back path). */
  deterministicSalt?: boolean
}

/**
 * Build an SDK `LaunchInput` from tool args: shape translation and early
 * actionable errors only — every economic range is the SDK's/check's to
 * refuse, on the pad's live terms.
 */
export function buildLaunchInput(
  args: LaunchArgs,
  launcher: `0x${string}`,
  opts: ChainOpts,
  buildOpts: BuildLaunchOpts = {},
): LaunchInput {
  if (typeof args.name !== 'string' || args.name.trim() === '') {
    throw new Error('dsh-bankr-launch: name must be a non-empty string (1-100 characters)')
  }
  if (typeof args.symbol !== 'string' || args.symbol.trim() === '') {
    throw new Error('dsh-bankr-launch: symbol must be a non-empty string (1-20 characters)')
  }
  const from = args.launcher === undefined ? launcher : assertAddress(args.launcher, 'launcher')

  let launchpadId: bigint | undefined
  if (args.launchpadId !== undefined) launchpadId = parseLaunchpadId(args.launchpadId, 'launchpadId')
  else if (opts.launchpadId !== undefined) launchpadId = opts.launchpadId
  if (launchpadId === undefined) {
    throw new Error(
      'dsh-bankr-launch: no launchpadId — register your own open launchpad with '
      + 'bankr_register_pad (or pass an open pad id / set config launchpadId); '
      + "Bankr's own pad (0) is signed by Bankr and this SDK cannot launch on it",
    )
  }
  if (launchpadId === 0n && args.allowBankrPad !== true) {
    throw new Error(
      "dsh-bankr-launch: launchpadId 0 is Bankr's own pad, signed by Bankr — this SDK "
      + 'cannot launch on it. Register your own launchpad with bankr_register_pad or '
      + 'pass an open launchpadId (pass allowBankrPad:true to attempt it anyway).',
    )
  }
  if (args.curveName !== undefined && args.curve !== undefined) {
    throw new Error('dsh-bankr-launch: set curveName or curve, not both')
  }
  if (args.feeRecipient !== undefined && args.feeRecipients !== undefined) {
    throw new Error('dsh-bankr-launch: set feeRecipient or feeRecipients, not both')
  }
  if (args.fees !== undefined && args.schedule !== undefined) {
    throw new Error('dsh-bankr-launch: set fees or schedule, not both')
  }

  const input: Record<string, unknown> = {
    name: args.name,
    symbol: args.symbol,
    launcher: from,
    launchpadId,
  }
  if (args.quote !== undefined) {
    input.quote = /^0x[0-9a-fA-F]{40}$/.test(args.quote)
      ? assertAddress(args.quote, 'quote')
      : args.quote
  }
  if (args.metadataUri !== undefined) input.metadataUri = args.metadataUri
  if (args.metadataAdmin !== undefined) input.metadataAdmin = assertAddress(args.metadataAdmin, 'metadataAdmin')
  if (args.feeRecipient !== undefined) input.feeRecipient = assertAddress(args.feeRecipient, 'feeRecipient')
  if (args.feeRecipients !== undefined) {
    if (!Array.isArray(args.feeRecipients) || args.feeRecipients.length < 1 || args.feeRecipients.length > 10) {
      throw new Error('dsh-bankr-launch: feeRecipients must list 1-10 recipients')
    }
    const recipients = args.feeRecipients.map((r, i) => ({
      address: assertAddress(r?.address, `feeRecipients[${i}].address`),
      shareBps: num(r?.shareBps, `feeRecipients[${i}].shareBps`),
    }))
    const total = recipients.reduce((sum, r) => sum + r.shareBps, 0)
    if (total !== 10_000) {
      throw new Error(`dsh-bankr-launch: feeRecipients shareBps must total 10000, got ${total}`)
    }
    input.feeRecipients = recipients
  }
  if (args.devBuyAmount !== undefined) {
    input.devBuy = {
      amount: big(args.devBuyAmount, 'devBuyAmount'),
      ...(args.devBuySlippageBps === undefined ? {} : { slippageBps: num(args.devBuySlippageBps, 'devBuySlippageBps') }),
    }
  } else if (args.devBuySlippageBps !== undefined) {
    throw new Error('dsh-bankr-launch: devBuySlippageBps needs devBuyAmount')
  }
  if (args.startFdv !== undefined) input.startFdv = big(args.startFdv, 'startFdv')
  if (args.curveName !== undefined) input.curve = args.curveName
  else if (args.curve !== undefined) input.curve = args.curve
  if (args.supply !== undefined) input.supply = big(args.supply, 'supply')
  if (args.fees !== undefined) {
    input.fees = {
      buy: buildSchedule(args.fees.buy, 'fees.buy'),
      sell: buildSchedule(args.fees.sell, 'fees.sell'),
    }
  }
  if (args.schedule !== undefined) input.schedule = buildSchedule(args.schedule, 'schedule')
  if (args.holderShareBps !== undefined) input.holderShareBps = num(args.holderShareBps, 'holderShareBps')
  if (args.autoLpBps !== undefined) input.autoLpBps = num(args.autoLpBps, 'autoLpBps')
  if (args.buybackBps !== undefined) input.buybackBps = num(args.buybackBps, 'buybackBps')
  if (args.referrerBps !== undefined) input.referrerBps = num(args.referrerBps, 'referrerBps')
  if (args.feeCeilingPips !== undefined) input.feeCeilingPips = num(args.feeCeilingPips, 'feeCeilingPips')
  if (args.vesting !== undefined) {
    input.vesting = {
      bps: num(args.vesting.bps, 'vesting.bps'),
      ...(args.vesting.recipient === undefined ? {} : { recipient: assertAddress(args.vesting.recipient, 'vesting.recipient') }),
      ...(args.vesting.cliffSeconds === undefined ? {} : { cliffSeconds: num(args.vesting.cliffSeconds, 'vesting.cliffSeconds') }),
      ...(args.vesting.durationSeconds === undefined ? {} : { durationSeconds: num(args.vesting.durationSeconds, 'vesting.durationSeconds') }),
    }
  }
  if (args.startTime !== undefined) input.startTime = num(args.startTime, 'startTime')
  if (args.deadlineSeconds !== undefined) input.deadlineSeconds = num(args.deadlineSeconds, 'deadlineSeconds')
  if (args.extension !== undefined) input.extension = args.extension
  if (args.salt !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(args.salt)) {
      throw new Error('dsh-bankr-launch: salt must be a 0x-prefixed bytes32 hex string')
    }
    input.salt = args.salt
  } else if (buildOpts.deterministicSalt === true) {
    // Derived from the canonical input (sans salt): the same launch intent
    // always predicts the same token, which is what makes commit-point
    // read-back (verifyLaunch) possible after a timeout or restart.
    input.salt = `0x${createHash('sha256').update(JSON.stringify(jsonSafe(input))).digest('hex')}`
  }
  return input as unknown as LaunchInput
}

export interface StatusArgs {
  launchpadId?: string | number
}

/** Live chain status plus, for a pad id (arg or config), its bound terms
 * and the registration bond — everything an agent needs before planning,
 * registering, or launching. */
export async function statusTool(deps: ReadDeps, args: StatusArgs): Promise<unknown> {
  const caps = CHAINS[deps.opts.chain]
  const padId = args.launchpadId !== undefined
    ? parseLaunchpadId(args.launchpadId, 'launchpadId')
    : deps.opts.launchpadId
  try {
    const status = await deps.client.status()
    const settings = deps.client.contracts().settings
    const [levers] = await Promise.all([settings.levers()])
    const pad = padId === undefined ? undefined : await settings.pad(padId)
    return jsonSafe({
      chain: caps.chain,
      chainId: caps.chainId,
      quotes: Object.fromEntries(
        Object.entries(caps.quotes).map(([symbol, q]) => [symbol, { address: q.address, decimals: q.decimals }]),
      ),
      defaultQuote: caps.defaultQuote,
      status,
      registrationBondWei: (levers as { registrationBondWei?: bigint }).registrationBondWei,
      levers,
      ...(padId === undefined ? {} : { launchpadId: padId.toString(), pad }),
      note: status.paused
        ? 'Launches are paused at the factory — nothing can launch right now.'
        : status.gated
          ? 'Only Bankr\'s own launchpad (0) may launch here; own-pad launches are gated off.'
          : 'Own-pad launches are open (register one with bankr_register_pad, or pass an open launchpadId).',
    })
  } catch (err) {
    throw translateBankrError('bankr_status', deps.opts, err)
  }
}

/** Dry-run: the validated plan with predicted token/pool, frozen terms,
 * approvals, economics and gas estimate. Sends nothing; a plan goes stale
 * (start tick / authorization are fixed in it), so re-plan before sending. */
export async function planTool(deps: ReadDeps, args: LaunchArgs): Promise<unknown> {
  const launcher = (args.launcher === undefined
    ? deps.launcher
    : assertAddress(args.launcher, 'launcher')) as `0x${string}` | undefined
  if (launcher === undefined) {
    throw new Error(
      "dsh-bankr-launch: bankr_plan needs a launcher address — pass 'launcher' (0x...) or "
      + "configure 'wallet' under bankr-launch in cordis.patch.yml (its address becomes the launcher)",
    )
  }
  const input = buildLaunchInput(args, launcher, deps.opts)
  try {
    const plan = await deps.client.plan(input)
    return jsonSafe(plan)
  } catch (err) {
    throw translateBankrError('bankr_plan', deps.opts, err)
  }
}

/** Send a launch: the SDK approves any ERC-20 dev buy, simulates, sends,
 * and parses the receipt (re-planning on a moved tick / lapsed pin before
 * anything is broadcast). The wallet funds gas and any dev buy. */
export async function launchTool(deps: ExecuteDeps, args: LaunchArgs): Promise<unknown> {
  if (args.launcher !== undefined && assertAddress(args.launcher, 'launcher') !== deps.account) {
    throw new Error(
      'dsh-bankr-launch: launcher must be the signing wallet address '
      + `(${deps.account}); omit launcher or pass ${deps.account} because the signed account is msg.sender at the factory`,
    )
  }
  const input = buildLaunchInput(args, deps.account, deps.opts, { deterministicSalt: true })
  try {
    const result = await deps.client.launch(input)
    return jsonSafe(result)
  } catch (err) {
    throw translateBankrError('bankr_launch', deps.opts, err)
  }
}

export interface LaunchInfoArgs {
  token: string
  /** Fee account to read (default: the launch's first fee recipient). */
  account?: string
}

/** One launch, read whole: chain facts, trading status, the account's fee
 * state, and Bankr's index entry (null until indexed). */
export async function launchInfoTool(deps: ReadDeps, args: LaunchInfoArgs): Promise<unknown> {
  const token = assertAddress(args.token, 'token')
  const account = args.account === undefined ? undefined : assertAddress(args.account, 'account')
  try {
    const info = await deps.client.launchInfo(token)
    if (info === null) {
      return jsonSafe({
        token,
        info: null,
        note: `not a Bankr launch on ${deps.opts.chain} (chain ${deps.opts.chainId})`,
      })
    }
    const [trading, fees, index] = await Promise.all([
      deps.client.tradingStatus(token),
      deps.client.fees.get(token, account),
      deps.client.index.launch(token).catch(() => null),
    ])
    return jsonSafe({ token, info, trading, fees, index })
  } catch (err) {
    throw translateBankrError('bankr_launch_info', deps.opts, err)
  }
}

export interface LaunchesArgs {
  launchpadId?: string | number
  launcher?: string
  builder?: string
  q?: string
  limit?: number | string
  cursor?: string
  visibility?: string
}

/** Bankr's launch index on this chain, newest first. On Ethereum/BNB every
 * indexed launch is hidden with null market data — pass visibility:'all'
 * there for usable reads. */
export async function launchesTool(deps: ReadDeps, args: LaunchesArgs): Promise<unknown> {
  if (args.visibility !== undefined && args.visibility !== 'listed' && args.visibility !== 'all') {
    throw new Error('dsh-bankr-launch: visibility must be "listed" or "all"')
  }
  const query: Record<string, unknown> = {}
  if (args.launchpadId !== undefined) query.launchpad = parseLaunchpadId(args.launchpadId, 'launchpadId').toString()
  if (args.launcher !== undefined) query.launcher = assertAddress(args.launcher, 'launcher')
  if (args.builder !== undefined) query.builder = args.builder
  if (args.q !== undefined) query.q = args.q
  if (args.cursor !== undefined) query.cursor = args.cursor
  if (args.visibility !== undefined) query.visibility = args.visibility
  if (args.limit !== undefined) {
    query.limit = Math.min(100, Math.max(1, Math.round(num(args.limit, 'limit'))))
  }
  try {
    const page = await deps.client.index.launches(query as never)
    return jsonSafe(page)
  } catch (err) {
    throw translateBankrError('bankr_launches', deps.opts, err)
  }
}

export interface RegisterPadArgs {
  /** Pad operator (default: the signing wallet, which also sends the tx). */
  operator?: string
  /** Pad payees: {address, shareBps} each — the pad's take of every fee.
   * Default: the signing wallet at 10000 (all of the pad's share). */
  payees?: FeeRecipientArg[]
  metadataUri?: string
}

/** Send one unsigned tx through the signing wallet and require success. */
async function sendTx(deps: ExecuteDeps, tx: { to: `0x${string}`; data: `0x${string}`; value: bigint; gas?: bigint }) {
  const hash = await deps.wallet.sendTransaction({
    account: deps.account,
    chain: CHAINS[deps.opts.chain].viemChain,
    to: tx.to,
    data: tx.data,
    value: tx.value,
    ...(tx.gas === undefined ? {} : { gas: tx.gas }),
  })
  const receipt = await waitForTransactionReceipt(deps.client.publicClient as never, { hash })
  if (receipt.status !== 'success') {
    throw new Error(`dsh-bankr-launch: transaction ${hash} reverted on ${deps.opts.chain}`)
  }
  return receipt
}

/** Register your own open launchpad: one transaction paying the registry
 * bond (read it via bankr_status). The pad starts from the owner's
 * template; launches on it need no Bankr signature. Returns the new id. */
export async function registerPadTool(deps: ExecuteDeps, args: RegisterPadArgs): Promise<unknown> {
  const operator = args.operator === undefined ? deps.account : assertAddress(args.operator, 'operator')
  const payees = (args.payees ?? [{ address: deps.account, shareBps: 10_000 }]).map((p, i) => ({
    address: assertAddress(p?.address, `payees[${i}].address`),
    shareBps: num(p?.shareBps, `payees[${i}].shareBps`),
  }))
  if (payees.length === 0) {
    throw new Error('dsh-bankr-launch: payees must list at least one pad payee')
  }
  try {
    const status = await deps.client.status()
    if (status.paused) {
      throw new Error(
        `dsh-bankr-launch: launches are paused at the factory on ${deps.opts.chain}; cannot register a launchpad — check bankr_status later before retrying`,
      )
    }
    if (status.gated) {
      throw new Error(
        `dsh-bankr-launch: only Bankr's own launchpad may launch on ${deps.opts.chain} (factory is gated); cannot register a launchpad — check bankr_status or switch to an open chain`,
      )
    }
    const launchpads = deps.client.contracts().launchpads
    const tx = await launchpads.register({
      operator,
      payees,
      ...(args.metadataUri === undefined ? {} : { metadataUri: args.metadataUri }),
    })
    const receipt = await sendTx(deps, tx)
    const launchpadId = launchpads.launchpadIdFromReceipt(receipt)
    return jsonSafe({
      launchpadId: launchpadId.toString(),
      txHash: receipt.transactionHash,
      operator,
      payees,
      bondWei: tx.value.toString(),
      note: 'Pass this launchpadId to bankr_plan/bankr_launch (or set config launchpadId) — launches on your own open pad need no signature.',
    })
  } catch (err) {
    throw translateBankrError('bankr_register_pad', deps.opts, err)
  }
}

export interface ClaimArgs {
  token: string
  /** Fee account (default: the signing wallet). */
  account?: string
  /** Claim one currency only ('token' | 'quote'); default both. */
  side?: string
}

/** Claim one launch's fees for the account: reads the claimable state,
 * builds the claim tx(s), sends them, returns the hashes. */
export async function claimTool(deps: ExecuteDeps, args: ClaimArgs): Promise<unknown> {
  const token = assertAddress(args.token, 'token')
  const account = args.account === undefined ? deps.account : assertAddress(args.account, 'account')
  if (args.side !== undefined && args.side !== 'token' && args.side !== 'quote') {
    throw new Error('dsh-bankr-launch: side must be "token" or "quote" (or omit side to claim both)')
  }
  try {
    const before = await deps.client.fees.get(token, account)
    const txs = await deps.client.fees.buildClaim(token, account, args.side === undefined ? undefined : { side: args.side })
    const txHashes: string[] = []
    for (const tx of txs) {
      const receipt = await sendTx(deps, tx)
      txHashes.push(receipt.transactionHash)
    }
    return jsonSafe({
      token,
      account,
      side: args.side ?? 'both',
      claimableTokenBefore: before.claimableToken,
      claimableQuoteBefore: before.claimableQuote,
      txHashes,
    })
  } catch (err) {
    throw translateBankrError('bankr_claim', deps.opts, err)
  }
}

/** Claim everything the account is owed on this chain (all launches plus
 * pull balances), per Bankr's account index. Refused on forks. */
export async function claimAllTool(deps: ExecuteDeps, args: { account?: string }): Promise<unknown> {
  const account = args.account === undefined ? deps.account : assertAddress(args.account, 'account')
  try {
    const { txs, plan } = await deps.client.fees.buildClaimAll(account)
    const txHashes: string[] = []
    for (const tx of txs) {
      const receipt = await sendTx(deps, tx)
      txHashes.push(receipt.transactionHash)
    }
    return jsonSafe({ account, txHashes, plan })
  } catch (err) {
    throw translateBankrError('bankr_claim_all', deps.opts, err)
  }
}

// ── Model-facing text renderers (progressive disclosure: readable units + Next) ──

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function detailsBlock(value: unknown): string {
  return `Details:\n${JSON.stringify(value, null, 2)}`
}

/** Render `bankr_status` with readable bond units, quote summary, and clear next step. */
export function renderBankrStatus(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const chain = asString(data.chain) ?? opts.chain
  const chainId = typeof data.chainId === 'number' ? data.chainId : opts.chainId
  const status = asRecord(data.status)
  const paused = status.paused === true
  const gated = status.gated === true
  const stateLabel = paused ? 'PAUSED' : gated ? 'GATED (Bankr pad 0 only)' : 'OPEN'
  const native = nativeCurrencyOf(opts.chain)
  const bondText = formatBaseUnits(asString(data.registrationBondWei), native.decimals, native.symbol)
  const defaultQuote = asString(data.defaultQuote)
  const quotesObj = asRecord(data.quotes)
  const quotesList = Object.entries(quotesObj)
    .map(([sym, meta]) => {
      const q = asRecord(meta)
      const dec = typeof q.decimals === 'number' ? `${q.decimals} dec` : '?'
      return `${sym} (${dec}${sym === defaultQuote ? ', default' : ''})`
    })
    .join(', ')
  const padId = asString(data.launchpadId)
  const lines = [
    `Bankr factory on ${chain} (chainId ${chainId}): ${stateLabel}`,
    `- Registration bond: ${bondText}`,
    `- Supported quotes: ${quotesList || defaultQuote || 'none'}`,
  ]
  if (padId !== undefined) {
    lines.push(`- Launchpad #${padId}: ${data.pad !== undefined && data.pad !== null ? 'loaded (see pad terms below)' : 'not found'}`)
  }
  const next = paused
    ? 'Next: wait until the factory unpauses and re-check with bankr_status.'
    : gated
      ? 'Next: own-pad launches are disabled on this chain; switch to an open chain (e.g. base) or re-check bankr_status later.'
      : padId !== undefined
        ? `Next: call bankr_plan with launchpadId "${padId}" to dry-run launch terms before spending gas.`
        : 'Next: call bankr_register_pad once to create your own open launchpad (pad 0 is Bankr-signed), or pass an existing open launchpadId to bankr_plan.'
  lines.push(next)
  lines.push(detailsBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render `bankr_plan` dry-run with predicted addresses, gas/approval overview, and next step. */
export function renderBankrPlan(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const predictedToken = asString(data.predictedToken) ?? 'unknown'
  const poolId = asString(data.poolId)
  const launchpadId = asString(data.launchpadId) ?? opts.launchpadId?.toString()
  const approvals = Array.isArray(data.approvals) ? data.approvals : undefined
  const gasEstimate = asString(data.gasEstimate) ?? (typeof data.gasEstimate === 'number' ? String(data.gasEstimate) : undefined)
  const lines = [
    `Bankr launch dry-run on ${opts.chain} (chainId ${opts.chainId}) — NO transaction sent:`,
    `- Predicted token: ${predictedToken}${launchpadId ? ` (launchpad #${launchpadId})` : ''}`,
  ]
  if (poolId !== undefined) lines.push(`- Pool ID: ${poolId}`)
  if (approvals !== undefined) lines.push(`- ERC-20 approvals required: ${approvals.length}`)
  if (gasEstimate !== undefined) lines.push(`- Estimated gas: ${gasEstimate}`)
  lines.push(
    'Next: review the frozen terms below (immutable once mined) and check wallet funds with get_balances {"live":true}; '
    + 'call bankr_launch immediately with the same arguments when ready (plans go stale if ticks move).',
  )
  lines.push(detailsBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render `bankr_launch` commit or on-chain verified replay with token/tx identifiers and next step. */
export function renderBankrLaunch(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const token = asString(data.token) ?? 'unknown'
  const symbol = asString(data.symbol)
  const txHash = asString(data.txHash) ?? 'unknown'
  const launchpadId = asString(data.launchpadId)
  const poolId = asString(data.poolId)
  const verifiedReplay = txHash.startsWith('unknown:verified-on-chain:')
  const header = verifiedReplay
    ? `Bankr launch already committed on ${opts.chain} (chainId ${opts.chainId}) — verified on-chain via deterministic salt (no duplicate tx sent):`
    : `Bankr token launched on ${opts.chain} (chainId ${opts.chainId}):`
  const lines = [
    header,
    `- Token${symbol ? ` (${symbol})` : ''}: ${token}${launchpadId ? ` (launchpad #${launchpadId})` : ''}`,
    `- Transaction: ${txHash}`,
  ]
  if (poolId !== undefined) lines.push(`- Pool ID: ${poolId}`)
  lines.push(
    `Next: call bankr_launch_info {"token":"${token}"} to check live pool/trading/index status, `
    + `and call bankr_claim {"token":"${token}"} later once trading fees exceed gas.`,
  )
  lines.push(detailsBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render `bankr_register_pad` with the new launchpadId, readable bond paid, and next step. */
export function renderBankrRegisterPad(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const launchpadId = asString(data.launchpadId) ?? 'unknown'
  const txHash = asString(data.txHash) ?? 'unknown'
  const operator = asString(data.operator) ?? 'unknown'
  const native = nativeCurrencyOf(opts.chain)
  const bondText = formatBaseUnits(asString(data.bondWei), native.decimals, native.symbol)
  const lines = [
    `Bankr open launchpad #${launchpadId} registered on ${opts.chain} (chainId ${opts.chainId}):`,
    `- Operator: ${operator}`,
    `- Bond paid: ${bondText}`,
    `- Transaction: ${txHash}`,
    `Next: pass launchpadId "${launchpadId}" to bankr_plan and bankr_launch (or set launchpadId: "${launchpadId}" in bankr-launch config).`,
    detailsBlock(value),
  ]
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Look up known quote token symbol and decimals from the chain's quote table. */
function resolveQuoteMeta(chain: LaunchChain, quoteRef: unknown): { symbol: string; decimals: number } | undefined {
  if (typeof quoteRef !== 'string' || quoteRef.trim() === '') return undefined
  const needle = quoteRef.trim().toLowerCase()
  const quotes = CHAINS[chain]?.quotes ?? {}
  for (const [symbol, meta] of Object.entries(quotes)) {
    if (symbol.toLowerCase() === needle || meta.address.toLowerCase() === needle) {
      return { symbol, decimals: meta.decimals }
    }
  }
  return undefined
}

/** Render `bankr_launch_info` with live trading/fee/index status and next step. */
export function renderBankrLaunchInfo(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const token = asString(data.token) ?? 'unknown'
  if (data.info === null || data.info === undefined) {
    return [{
      type: 'text',
      text: [
        `Token ${token} is NOT a Bankr launch on ${opts.chain} (chainId ${opts.chainId}).`,
        `Next: verify the token address and configured chain, or search Bankr's index with bankr_launches {"q":"${token}"}.`,
        detailsBlock(value),
      ].join('\n'),
    }]
  }
  const info = asRecord(data.info)
  const trading = asRecord(data.trading)
  const fees = asRecord(data.fees)
  const claimableToken = asString(fees.claimableToken) ?? '0'
  const claimableQuote = asString(fees.claimableQuote) ?? '0'
  const hasClaimable = claimableToken !== '0' || claimableQuote !== '0'
  const launchpadId = asString(info.launchpadId)
  const quoteMeta = resolveQuoteMeta(opts.chain, info.quote ?? info.quoteToken)
  const quoteText = quoteMeta !== undefined
    ? formatBaseUnits(claimableQuote, quoteMeta.decimals, quoteMeta.symbol)
    : (claimableQuote === '0' ? '0' : `${claimableQuote} base units`)
  const tradingText = typeof trading.started === 'boolean'
    ? (trading.started ? 'live' : 'not yet started')
    : 'see trading details'
  const indexText = data.index !== null && data.index !== undefined
    ? 'indexed'
    : 'pending index (normal until ~5 confirmations; chain data above is authoritative)'
  const lines = [
    `Bankr launch ${token} on ${opts.chain} (chainId ${opts.chainId})${launchpadId ? ` (launchpad #${launchpadId})` : ''}:`,
    `- Trading: ${tradingText} | Index: ${indexText}`,
    `- Claimable fees: token ${formatBaseUnits(claimableToken, 18)}, quote ${quoteText}`,
    hasClaimable
      ? `Next: call bankr_claim {"token":"${token}"} if claimable fees justify gas (or bankr_claim_all across all launches).`
      : 'Next: nothing claimable yet — wait until trading fees exceed gas before calling bankr_claim.',
    detailsBlock(value),
  ]
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render `bankr_launches` index page with concise listing, empty-state guidance, and pagination pointer. */
export function renderBankrLaunches(
  value: unknown,
  opts: ChainOpts,
  args?: { visibility?: string },
): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const launches = Array.isArray(data.launches) ? data.launches : []
  const nextCursor = asString(data.nextCursor)
  const lines: string[] = [
    `Bankr launch index on ${opts.chain} (chainId ${opts.chainId}): ${launches.length} launch${launches.length === 1 ? '' : 'es'} returned`,
  ]
  if (launches.length === 0) {
    if ((opts.chain === 'ethereum' || opts.chain === 'bnb') && args?.visibility !== 'all') {
      lines.push(
        `Next: launches on ${opts.chain} are hidden by default in Bankr's index — retry bankr_launches with {"visibility":"all"}.`,
      )
    } else {
      lines.push(
        'Next: widen or clear filters, or call bankr_launch_info with a known 0x token address for immediate on-chain state (fresh launches take ~5 confirmations to index).',
      )
    }
  } else {
    for (const item of launches.slice(0, 10)) {
      const row = asRecord(item)
      const addr = asString(row.tokenAddress) ?? asString(row.token) ?? 'unknown'
      const sym = asString(row.symbol) ?? '?'
      const name = asString(row.name)
      lines.push(`- ${sym}${name ? ` (${name})` : ''}: ${addr}`)
    }
    if (launches.length > 10) {
      lines.push(`- …and ${launches.length - 10} more in Details below`)
    }
    if (nextCursor !== undefined) {
      lines.push(`Next: pass {"cursor":"${nextCursor}"} to bankr_launches for the next page, or pass any token address to bankr_launch_info.`)
    } else {
      lines.push('Next: pass any token address above to bankr_launch_info for live pool, trading, and claimable fee details.')
    }
  }
  lines.push(detailsBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render `bankr_claim` with tx hashes, pre-claim fees, replay clarity, and next step. */
export function renderBankrClaim(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const token = asString(data.token) ?? 'unknown'
  const account = asString(data.account) ?? 'unknown'
  const side = asString(data.side) ?? 'both'
  const singleTx = asString(data.txHash)
  if (singleTx !== undefined && singleTx.startsWith('unknown:verified-by-fee-state:')) {
    return [{
      type: 'text',
      text: [
        `Bankr fees for ${token} on ${opts.chain} (${account}) are already claimed on-chain (0 claimable remaining — no duplicate tx sent).`,
        'Next: call get_balances {"live":true} to check wallet balances, or bankr_launch_info to inspect ongoing trading fees.',
        detailsBlock(value),
      ].join('\n'),
    }]
  }
  const txHashes = Array.isArray(data.txHashes) ? data.txHashes.map(String) : []
  const tokenBefore = asString(data.claimableTokenBefore) ?? '0'
  const quoteBefore = asString(data.claimableQuoteBefore) ?? '0'
  const quoteBeforeText = quoteBefore === '0' ? '0' : `${quoteBefore} base units`
  const lines = txHashes.length === 0
    ? [
        `No claim transactions sent for ${token} on ${opts.chain} — nothing claimable for ${account} (side: ${side}).`,
        `Next: call bankr_launch_info {"token":"${token}"} to inspect fee state before claiming again.`,
      ]
    : [
        `Claimed Bankr fees for ${token} on ${opts.chain} (chainId ${opts.chainId}) -> ${account} (side: ${side}):`,
        `- Pre-claim claimable: token ${formatBaseUnits(tokenBefore, 18)}, quote ${quoteBeforeText}`,
        `- Transactions (${txHashes.length}): ${txHashes.join(', ')}`,
        'Next: call get_balances {"live":true,"sync":true} to confirm updated wallet balances in treasury.',
      ]
  lines.push(detailsBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render `bankr_claim_all` batch sweep summary and next step. */
export function renderBankrClaimAll(value: unknown, opts: ChainOpts): { type: 'text'; text: string }[] {
  const data = asRecord(value)
  const account = asString(data.account) ?? 'unknown'
  const txHashes = Array.isArray(data.txHashes) ? data.txHashes.map(String) : []
  const lines = txHashes.length === 0
    ? [
        `No Bankr fees owed to ${account} on ${opts.chain} (chainId ${opts.chainId}) — 0 transactions sent.`,
        'Next: check individual tokens with bankr_launch_info if a launch is newly deployed (<5 confirmations).',
      ]
    : [
        `Swept all Bankr fees owed to ${account} on ${opts.chain} (chainId ${opts.chainId}) (${txHashes.length} tx):`,
        `- Transactions: ${txHashes.join(', ')}`,
        'Next: call get_balances {"live":true,"sync":true} to confirm swept balances in the wallet and treasury ledger.',
      ]
  lines.push(detailsBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

// ── Exactly-once: attempt ledger + commit-point read-back ────────────────
// The SDK's launch()/claim sends wait for receipts; a caller timeout can
// leave no hash to look up. The ledger closes that hole without touching
// the SDK: runs attach to in-flight sends, late settles are recorded for
// the retry (the raced send is never cancelled), and chain read-back —
// the deterministic-salt predicted token for launches, zero claimable
// for claims — covers restarts. Register-pad and claim-all have no
// reliable read-back (a pad id is only in its receipt; owed-state moves
// with every trade), so they rely on the ledger alone. The wallet lane
// (withWalletLane) serializes sends per wallet so concurrent executes
// never share a nonce.

/** Test seam: bounds one execute's receipt wait (production: three minutes). */
export const internals = { executeTimeoutMs: 180_000 }

/** Chain read-back verdict: committed, provably absent, or unreadable. */
export type VerifyResult<T> =
  | { state: 'committed'; value: T }
  | { state: 'absent' }
  | { state: 'unreadable' }

/** Where one `run` result came from: this call sent, the ledger replayed, or chain read-back verified. */
export interface RunResult<T> {
  value: T
  source: 'sent' | 'ledger' | 'verified'
}

/** Options for {@link ExecuteLedger.run}. */
export interface RunOptions<T> {
  /** Bound for this caller's wait (the send itself is never cancelled). */
  timeoutMs: number
  /** Ambiguous-timeout error (thrown to the caller; the attempt stays live). */
  onTimeout: (ms: number) => Error
  /** Chain read-back consulted before sending (restart cover). */
  verify?: () => Promise<VerifyResult<T>>
}

interface Attempt {
  status: 'starting' | 'running' | 'settled' | 'failed'
  value?: unknown
  promise: Promise<unknown>
}

/** Stable attempt key for one launch intent: the deterministic salt IS the
 * intent hash (invalid args throw, as in the send path). */
export function launchKeyFor(args: LaunchArgs, launcher: `0x${string}`, opts: ChainOpts): string {
  const input = buildLaunchInput(args, launcher, opts, { deterministicSalt: true }) as unknown as { salt?: string }
  return `launch:${input.salt}`
}

/** Stable attempt key for one pad registration (operator, payees, branding). */
export function registerPadKeyFor(args: RegisterPadArgs, operator: `0x${string}`): string {
  const canonical = jsonSafe({
    operator,
    payees: args.payees ?? [{ address: operator, shareBps: 10_000 }],
    metadataUri: args.metadataUri ?? '',
  })
  return `pad:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`
}

/** Stable attempt key for one fee claim (token, account, side). */
export function claimKeyFor(args: ClaimArgs, account: `0x${string}`): string {
  const token = assertAddress(args.token, 'token')
  const who = args.account === undefined ? account : assertAddress(args.account, 'account')
  const side = args.side ?? 'both'
  if (side !== 'both' && side !== 'token' && side !== 'quote') {
    throw new Error('dsh-bankr-launch: side must be "token" or "quote"')
  }
  return `claim:${token.toLowerCase()}:${who.toLowerCase()}:${side}`
}

/** Stable attempt key for one claim-all (account). */
export function claimAllKeyFor(account: `0x${string}`): string {
  return `claim-all:${account.toLowerCase()}`
}

/** Race one send against this caller's deadline (the send itself is never cancelled). */
function raceTimeout<T>(work: Promise<T>, ms: number, onTimeout: (ms: number) => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout(ms)), ms)
      }),
    ])
  } finally {
    // The timer belongs to the race, not the work: release it when the
    // work settles (clearing an already-fired timer is a no-op).
    if (timer !== undefined) {
      const release = timer
      void work.then(() => clearTimeout(release), () => clearTimeout(release))
    }
  }
}

/**
 * One attempt ledger per plugin mount: concurrent runs for one key share a
 * single send, settled runs replay, and a timed-out caller leaves the send
 * running so the retry finds the late result instead of double-sending.
 */
export class ExecuteLedger {
  private readonly attempts = new Map<string, Attempt>()

  /**
   * Run one keyed send exactly once.
   * @param key - the attempt key (launch/claim key fn).
   * @param send - the send itself (already wallet-lane-wrapped by the caller).
   * @param opts - timeout plus optional chain read-back.
   * @returns the value and where it came from.
   */
  run<T>(key: string, send: () => Promise<T>, opts: RunOptions<T>): Promise<RunResult<T>> {
    const prior = this.attempts.get(key) as Attempt | undefined
    if (prior !== undefined && prior.status === 'settled') {
      return Promise.resolve({ value: prior.value as T, source: 'ledger' as const })
    }
    if (prior !== undefined && prior.status !== 'failed') {
      return (prior.promise as Promise<T>).then(value => ({ value, source: 'ledger' as const }))
    }
    // Claim the key synchronously: concurrent runs attach to the gate
    // instead of verifying/sending twice.
    let resolveGate!: (value: T) => void
    let rejectGate!: (error: unknown) => void
    const gate = new Promise<T>((resolve, reject) => {
      resolveGate = resolve
      rejectGate = reject
    })
    // Followers attach via derived promises; sink the base rejection.
    void gate.catch(() => undefined)
    this.attempts.set(key, { status: 'starting', promise: gate as Promise<unknown> })
    return this.execute(key, resolveGate, rejectGate, send, opts)
  }

  /** Read-back peek for exactly-once hooks: replay, unknown, or undefined (verify, then send). */
  peek(key: string): { kind: 'replay'; value: unknown } | { kind: 'unknown' } | undefined {
    const prior = this.attempts.get(key)
    if (prior === undefined || prior.status === 'failed') return undefined
    if (prior.status === 'settled') return { kind: 'replay', value: prior.value }
    return { kind: 'unknown' }
  }

  private async execute<T>(
    key: string,
    resolveGate: (value: T) => void,
    rejectGate: (error: unknown) => void,
    send: () => Promise<T>,
    opts: RunOptions<T>,
  ): Promise<RunResult<T>> {
    if (opts.verify !== undefined) {
      let verdict: VerifyResult<T>
      try {
        verdict = await opts.verify()
      } catch {
        verdict = { state: 'unreadable' }
      }
      if (verdict.state === 'committed') {
        this.attempts.set(key, { status: 'settled', value: verdict.value, promise: Promise.resolve(verdict.value) })
        resolveGate(verdict.value)
        return { value: verdict.value, source: 'verified' }
      }
      // Absent or unreadable: fall through to the send (an unreadable
      // chain fails loud inside the send's own reads).
    }
    let task: Promise<T>
    try {
      task = send()
    } catch (error: unknown) {
      // Thrown before anything was sent (invalid args): retryable, no record.
      this.attempts.set(key, { status: 'failed', promise: Promise.reject(error) })
      this.attempts.get(key)?.promise.catch(() => undefined)
      rejectGate(error)
      throw error
    }
    this.attempts.set(key, { status: 'running', promise: task as Promise<unknown> })
    // Late settle: the raced send is never cancelled, so record whatever
    // it eventually decides for the retry. Sink the derived rejection —
    // the base task's rejection still reaches the racer and followers.
    void task.then(
      (value) => {
        this.attempts.set(key, { status: 'settled', value, promise: Promise.resolve(value) })
        resolveGate(value)
      },
      (error: unknown) => {
        if (this.attempts.get(key)?.status === 'running') {
          this.attempts.set(key, { status: 'failed', promise: Promise.reject(error) })
          this.attempts.get(key)?.promise.catch(() => undefined)
        }
        rejectGate(error)
      },
    ).catch(() => undefined)
    const value = await raceTimeout(task, opts.timeoutMs, opts.onTimeout)
    return { value, source: 'sent' }
  }
}

/**
 * Commit-point read-back for `bankr_launch`: the launch salt is derived
 * deterministically from the canonical input, so `plan()` predicts the
 * exact token a committed launch created. `launchInfo` non-null at that
 * address plus an ERC-20 name match proves OUR launch landed (a stranger
 * cannot collide the salt-derived CREATE2 address with a different name).
 * The original result (tx hash) is unrecoverable — the replay value says
 * exactly that.
 */
export async function verifyLaunch(
  client: LaunchClient,
  opts: ChainOpts,
  args: LaunchArgs,
  launcher: `0x${string}`,
): Promise<VerifyResult<unknown>> {
  let input: LaunchInput
  try {
    input = buildLaunchInput(args, launcher, opts, { deterministicSalt: true })
  } catch {
    return { state: 'unreadable' } // invalid args: let the send surface the real error
  }
  let plan
  try {
    plan = await client.plan(input)
  } catch {
    return { state: 'unreadable' }
  }
  let info
  try {
    info = await client.launchInfo(plan.predictedToken)
  } catch {
    return { state: 'unreadable' }
  }
  if (info === null) return { state: 'absent' }
  let name: unknown
  try {
    name = await readContract(client.publicClient, {
      address: plan.predictedToken,
      abi: erc20Abi,
      functionName: 'name',
    })
  } catch {
    name = undefined
  }
  if (name !== args.name) return { state: 'absent' }
  return {
    state: 'committed',
    value: {
      txHash: `unknown:verified-on-chain:${plan.predictedToken}`,
      token: plan.predictedToken,
      poolId: plan.poolId,
      chain: opts.chain,
      launchpadId: plan.launchpadId.toString(),
      symbol: args.symbol,
    },
  }
}

/**
 * Commit-point read-back for `bankr_claim`: an account with nothing
 * claimable on the launch any more (both currencies zero) has been
 * claimed — by this attempt or an earlier one; either way the claim
 * holds and re-claiming would move nothing.
 */
export async function verifyClaim(
  client: LaunchClient,
  token: `0x${string}`,
  account: `0x${string}`,
): Promise<VerifyResult<unknown>> {
  let state
  try {
    state = await client.fees.get(token, account)
  } catch {
    return { state: 'unreadable' }
  }
  if (state.claimableToken > 0n || state.claimableQuote > 0n) return { state: 'absent' }
  return {
    state: 'committed',
    value: {
      token,
      account,
      txHash: `unknown:verified-by-fee-state:${token}`,
    },
  }
}

export type { LaunchChain }
