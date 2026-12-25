/**
 * Synapse pinning & Filecoin Pay rail for dsh: `ctx.synapse` (store / retrieve /
 * pin / pin-status / paymentStatus / fund over Filecoin Onchain Cloud) plus
 * five model-facing tools — `synapse_pin`, `synapse_pin_status`,
 * `synapse_list_pins`, `synapse_payment_status`, and `synapse_fund` — so any
 * agent can inspect wallet vs. Filecoin Pay balances, fund Warm Storage
 * idempotently, and pin files seamlessly.
 *
 * Pins are tracked durably (see ./pending.ts): a pin that stores fine but is
 * not yet findable live parks in `pending_verification` instead of returning
 * a hollow success, a host watcher probes it and wakes the owning session on
 * completion (no model polling), and `synapse_list_pins` rediscovers pending
 * pins when a handle was lost (e.g. to context compaction).
 *
 * Custody & seam discipline:
 * - Every request is authenticated by a viem Account whose signing callbacks
 *   delegate to `ctx.wallet` (`signTransaction`, `signMessage`, and raw
 *   `signDigest` for EIP-712 / EIP-2612 permits). No private key or credential
 *   reference ever enters configuration.
 * - On-chain writes serialize through `ctx.wallet.withLock` (re-entrant-safe
 *   via `AsyncLocalStorage` so inner `signTransaction` callbacks never deadlock
 *   with outer `fund` locks).
 * - Enforcement belongs solely to `dsh-treasury/policy` when enabled; this
 *   plugin reports capital movements via `synapse/funded` and never enforces
 *   unilaterally or misclassifies escrowed USDFC deposits as single-day burn.
 *
 * @module dsh-storage-synapse
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
// Type-only: the read-back hook contract (runtime access to the guard stays
// optional via `ctx.reflect.get`, so this plugin mounts cleanly unguarded).
import type { CheckContext, CheckDecision } from 'dsh-exactly-once'
import { hashFileSha256 } from './singleBlockCar.ts'
import {
  DEFAULT_AUTO_FUND_RUNWAY_DAYS,
  DEFAULT_MAX_AUTO_FUND_USDFC,
  parseFixed18,
  preview,
} from './synapse.ts'
import type {
  Cid,
  FundRequest,
  FundResult,
  PaymentStatusSnapshot,
  PinStatus,
  StoreInput,
} from './synapse.ts'
import type { SynapseFundedEvent, SynapsePinnedEvent } from './types.ts'
import { SynapseError, toSynapseError } from './errors.ts'
import type { SynapseErrorCode } from './errors.ts'
import {
  cidContentKey,
  isTerminalPinState,
  newPinId,
  PinStore,
  shaContentKey,
} from './pending.ts'
import type { PinState, PendingPin, PendingPinWatcher, StoredPin } from './pending.ts'

export { classifySynapseError, SynapseError } from './errors.ts'
export type { SynapseErrorClass, SynapseErrorCode } from './errors.ts'
export {
  cidContentKey,
  isTerminalPinState,
  newPinId,
  PinStore,
  shaContentKey,
} from './pending.ts'
export type { PinState, PendingPin, PendingPinWatcherOptions, StoredPin, WakeAgent as PinWakeAgent } from './pending.ts'

export type {
  Cid,
  FundRequest,
  FundResult,
  PaymentEstimate,
  PaymentStatusSnapshot,
  PinStatus,
  StoreInput,
  StoreOptions,
} from './synapse.ts'
export type { SynapseFundedEvent, SynapsePinnedEvent } from './types.ts'

/**
 * Test seam: bounds the read-back retries that ride out Filecoin
 * eventual-consistency false negatives (production: three checks, 500ms
 * apart).
 */
export const internals = {
  checkRetries: 3,
  checkRetryMs: 5_000,
  /** First delay between liveness probes on the pin store path (doubles up to the cap). */
  probeRetryMs: 1_000,
  /** Cap on the probe backoff interval. */
  probeMaxIntervalMs: 30_000,
  /** How long a pin flight keeps probing inline before parking in `pending_verification` (the watcher sweep continues). */
  probeWindowMs: 10 * 60_000,
}

/**
 * Pin status plus durable tracking fields (handle id, lifecycle state).
 * Plain optionals (no `| undefined`) so tool outputs match the
 * schema-inferred shape under `exactOptionalPropertyTypes`.
 */
export interface TrackedPinStatus {
  readonly cid: string
  readonly provider: string
  readonly expiresAt: number
  readonly redundancy: number
  readonly pieceCid?: string
  readonly id: string
  readonly state: PinState
  readonly pending: boolean
  readonly error?: string
  readonly code?: SynapseErrorCode
}

const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms))

/** Caller session id from a tool execution (`String(agent.id)`; `undefined` for agentless calls). */
export function sessionIdOf(exec: { agent?: { id?: unknown } } | undefined): string | undefined {
  const id = exec?.agent?.id
  return id === undefined || id === null ? undefined : String(id)
}

/** Cordis plugin name. */
export const name = 'storage-synapse'
/** Signing identity (`ctx.wallet`) and the tool registry. */
export const inject = ['wallet', 'tools']

/** Plugin configuration — wallet-gated (AccountConfig), no privateKeyRef. */
export interface Config {
  /** Configured `dsh-wallet` wallet name that identifies the payer. Required. */
  wallet: string
  /** Filecoin RPC URL (e.g. https://api.calibration.node.glif.io/rpc/v1). Required. Websocket schemes are normalized to HTTP(S). */
  rpcUrl: string
  /** Filecoin network: calibration (default) or mainnet. */
  networkMode?: 'calibration' | 'mainnet'
  /** Whether to enable the Filecoin CDN for retrievals. */
  withCDN?: boolean
  /** Workaround for calibration #615: number of copies (default 1 to avoid 2-copy replication failure). */
  copies?: number
  /**
   * Provider IDs to exclude from auto-selection. Default empty: calibration's
   * endorsed set is tiny (observed as exactly [4, 9]) and excluding all of it
   * fails every upload with "No endorsed provider available". Exclude only a
   * provider you have live evidence is down; the store path retries once
   * without exclusions on selection failure anyway.
   */
  excludeProviderIds?: number[]
  /** Explicit provider IDs to use (overrides auto-selection). Never second-guessed by the retry path. */
  providerIds?: number[]
  /**
   * Optional JSON path persisting the root→piece ledger checkPin verifies
   * against. Without it the ledger is memory-only: restarts forget which
   * pieces carry which roots and status degrades to "not pinned".
   */
  pieceLedgerPath?: string
  /**
   * Automatically approve Warm Storage and deposit USDFC from the agent's
   * wallet into Filecoin Pay before uploading when available funds or
   * allowances are short. Default `true` everywhere (bounded by `maxAutoFundUsdfc`).
   */
  autoFund?: boolean
  /** Maximum USDFC a single auto-fund operation may deposit (decimal string, default `"10"`). */
  maxAutoFundUsdfc?: string
  /** Target net storage runway in days when auto-funding uploads (default `30`). */
  autoFundRunwayDays?: number
  /**
   * Optional JSON path persisting pending-pin records (durable handles,
   * restart recovery, FBL leaf checkpoints). Defaults to
   * `synapse-pins.pending.json` beside `pieceLedgerPath` when that is set;
   * memory-only otherwise.
   */
  pinStorePath?: string
  /** Completion-watcher scan interval in ms; the watcher wakes owning sessions on terminal pins. `0` disables push (pull still works). Default `60000` (each sweep probes live network endpoints, so 10s was too chatty). */
  watcherPollMs?: number
  /** Default inline wait budget for `synapse_pin` in ms (default `30000`). */
  defaultWaitMs?: number
  /** Hard upper bound on `synapse_pin` inline wait in ms (default `300000`). */
  maxWaitMs?: number
}

/** Config schema — no credential fields, only wallet name + public RPC URL + funding policy. */
export const Config: z<Config> = z.object({
  wallet: z.string().required(),
  rpcUrl: z.string().required(),
  networkMode: z.union(['calibration', 'mainnet']).default('calibration'),
  withCDN: z.boolean().default(true),
  copies: z.number().step(1).min(1).max(3).default(1),
  excludeProviderIds: z.array(z.number().step(1).min(0)).default([]),
  providerIds: z.array(z.number().step(1).min(0)),
  pieceLedgerPath: z.string(),
  autoFund: z.boolean().default(true),
  maxAutoFundUsdfc: z.string().default(DEFAULT_MAX_AUTO_FUND_USDFC),
  autoFundRunwayDays: z.number().step(1).min(0).default(DEFAULT_AUTO_FUND_RUNWAY_DAYS),
  pinStorePath: z.string(),
  watcherPollMs: z.number().step(1).min(0).default(60_000),
  defaultWaitMs: z.number().step(1).min(0).default(30_000),
  maxWaitMs: z.number().step(1).min(0).default(300_000),
})

/**
 * The `ctx.synapse` seam: Filecoin Synapse SDK only (reference parity).
 * No Kubo, no localhost:5001 — uploads pay USDFC through Filecoin Pay via a
 * wallet-gated viem Account (no raw key).
 */
export class SynapseRuntime {
  private filecoin: import('./synapse.ts').FilecoinBackend | null = null
  /** Uploaded bytes by sha256: CIDs are content-deterministic, so a repeat stores once. */
  private readonly uploads = new Map<string, Cid>()
  /** Durable pending-pin registry (handles, FBL checkpoints, restart recovery). */
  readonly pinStore: PinStore
  /** In-flight pin operations by record id (single-flight per record). */
  private readonly pinFlights = new Map<string, Promise<StoredPin>>()
  /** Default inline wait budget for tool pin calls (ms). */
  readonly defaultWaitMs: number
  /** Hard upper bound on inline wait for tool pin calls (ms). */
  readonly maxWaitMs: number
  /** Disposers for lazily registered exactly-once hooks (empty while unguarded). */
  private hookDisposers: Array<() => void> = []
  /** Re-entrancy marker so nested wallet-locked calls never deadlock the same wallet lane. */
  private readonly walletLockScope = new AsyncLocalStorage<boolean>()
  private readonly _rpcUrl: string
  private readonly _networkMode?: 'calibration' | 'mainnet' | undefined
  private readonly _withCDN?: boolean | undefined
  private readonly _copies: number
  private readonly _excludeProviderIds?: bigint[] | undefined
  private readonly _providerIds?: bigint[] | undefined
  private readonly _pieceLedgerPath?: string | undefined
  private readonly _autoFund: boolean
  private readonly _maxAutoFundUsdfc: string
  private readonly _autoFundRunwayDays: number

  constructor(
    private readonly ctx: Context,
    private readonly wallet: string,
    opts: {
      rpcUrl: string
      networkMode?: 'calibration' | 'mainnet' | undefined
      withCDN?: boolean | undefined
      copies?: number
      excludeProviderIds?: number[]
      providerIds?: number[]
      pieceLedgerPath?: string
      autoFund?: boolean
      maxAutoFundUsdfc?: string
      autoFundRunwayDays?: number
      pinStorePath?: string
      defaultWaitMs?: number
      maxWaitMs?: number
    },
  ) {
    if (!opts.rpcUrl) {
      throw new Error('dsh-storage-synapse: rpcUrl required (Filecoin-only, no Kubo fallback)')
    }
    this._rpcUrl = opts.rpcUrl
    this._networkMode = opts.networkMode
    this._withCDN = opts.withCDN
    this._copies = opts.copies ?? 1
    this._excludeProviderIds = opts.excludeProviderIds?.length ? opts.excludeProviderIds.map(n => BigInt(n)) : undefined
    this._providerIds = opts.providerIds?.length ? opts.providerIds.map(n => BigInt(n)) : undefined
    this._pieceLedgerPath = opts.pieceLedgerPath
    this._autoFund = opts.autoFund ?? true
    this._maxAutoFundUsdfc = opts.maxAutoFundUsdfc ?? DEFAULT_MAX_AUTO_FUND_USDFC
    this._autoFundRunwayDays = opts.autoFundRunwayDays ?? DEFAULT_AUTO_FUND_RUNWAY_DAYS
    this.pinStore = new PinStore(opts.pinStorePath)
    this.defaultWaitMs = Math.max(0, Math.floor(opts.defaultWaitMs ?? 30_000))
    this.maxWaitMs = Math.max(this.defaultWaitMs, Math.floor(opts.maxWaitMs ?? 300_000))
  }

  /** Run one task in the named wallet's exclusive lane without deadlocking on re-entry. */
  private async withWalletLock<T>(task: () => Promise<T>): Promise<T> {
    if (this.walletLockScope.getStore() === true) return await task()
    const walletSeam: any = (this.ctx as any).wallet
    if (walletSeam !== null && walletSeam !== undefined && typeof walletSeam.withLock === 'function') {
      return await walletSeam.withLock(this.wallet, () => this.walletLockScope.run(true, task))
    }
    return await this.walletLockScope.run(true, task)
  }

  /** Build a viem Account delegating signing to `ctx.wallet` (no raw key cached). */
  private async createAccount(): Promise<import('viem').Account> {
    const walletSeam: any = (this.ctx as any).wallet
    if (!walletSeam?.address || typeof walletSeam.signTransaction !== 'function') {
      throw new Error('dsh-storage-synapse: ctx.wallet not mounted or missing signTransaction (needs dsh-wallet + dsh-wallet-ethereum)')
    }
    const address = await walletSeam.address(this.wallet) as `0x${string}`
    const { toAccount } = await import('viem/accounts')
    const { serializeTransaction } = await import('viem')
    const walletName = this.wallet
    const withWalletLock = <T>(task: () => Promise<T>) => this.withWalletLock(task)
    return toAccount({
      address,
      async signMessage({ message }: { message: string | { raw: string | Uint8Array } }): Promise<`0x${string}`> {
        let payload: string
        if (typeof message === 'string') payload = message
        else if (typeof (message as any).raw === 'string') payload = (message as any).raw
        else if ((message as any).raw instanceof Uint8Array) {
          const { bytesToHex } = await import('viem')
          payload = bytesToHex((message as any).raw)
        }
        else payload = String(message)
        const { signature } = await walletSeam.signMessage(walletName, payload)
        return signature as `0x${string}`
      },
      async signTransaction(transaction: any): Promise<`0x${string}`> {
        return await withWalletLock(async () => {
          const serialized = serializeTransaction(transaction)
          const { signature: signedRaw } = await walletSeam.signTransaction(walletName, serialized)
          return signedRaw as `0x${string}`
        })
      },
      async signTypedData(typedData: any): Promise<`0x${string}`> {
        // Filecoin Synapse EIP-712: CreateDataSet / AddPieces / SchedulePieceRemovals /
        // TerminateService / ERC-2612 USDFC Permit (synapse-core typed-data).
        // The digest must be signed RAW (secp256k1 over the 32 bytes, like viem's
        // privateKeyToAccount). EIP-191 prefixing recovers to a garbage address on-chain.
        if (typeof walletSeam.signDigest !== 'function') {
          throw new Error(
            'dsh-storage-synapse: ctx.wallet lacks signDigest (needs dsh-wallet-ethereum with raw digest signing) — '
            + 'refusing to EIP-191-sign an EIP-712 digest',
          )
        }
        const { hashTypedData, recoverAddress } = await import('viem')
        const digest = hashTypedData(typedData as any) as `0x${string}`
        const res = await walletSeam.signDigest(walletName, digest)
        const signature = (typeof res === 'string' ? res : (res as { signature: string }).signature) as `0x${string}`
        // Self-verify signature recovery when a full 65-byte hex signature is returned
        // so signer/key mismatches surface immediately with domain diagnostics (never logging secrets).
        if (/^0x[0-9a-fA-F]{130}$/.test(signature)) {
          try {
            const recovered = await recoverAddress({ hash: digest, signature })
            if (recovered.toLowerCase() !== address.toLowerCase()) {
              const domainInfo = preview(typedData?.domain ?? {}, 200)
              console.log(
                `[synapse] signTypedData recovery mismatch primaryType=${String(typedData?.primaryType ?? '?')} `
                + `expected=${address} recovered=${recovered} domain=${domainInfo}`,
              )
              throw new Error(
                `dsh-storage-synapse: EIP-712 signature recovered ${recovered} instead of wallet ${address} `
                + `(primaryType=${String(typedData?.primaryType ?? '?')}, domain=${domainInfo})`,
              )
            }
          } catch (err: unknown) {
            if (err instanceof Error && err.message.startsWith('dsh-storage-synapse:')) throw err
          }
        }
        return signature
      },
    } as any)
  }

  private emitFunded(res: FundResult): void {
    const event: SynapseFundedEvent = {
      address: res.status.address,
      network: res.status.network,
      chain: res.status.chain,
      depositedUsdfc: res.depositedUsdfc,
      depositedRaw: res.depositedRaw,
      totalDepositedUsdfc: res.status.depositedUsdfc,
      totalDepositedRaw: res.status.depositedUsdfcRaw,
      allowancesUpdated: res.allowancesUpdated,
      ...(res.transactionHash !== undefined ? { txHash: res.transactionHash } : {}),
      ...(res.allowanceTransactionHash !== undefined ? { allowanceTxHash: res.allowanceTransactionHash } : {}),
      reason: res.reason,
    }
    this.ctx.emit('synapse/funded', event)
  }

  private async ensureBackend(): Promise<import('./synapse.ts').FilecoinBackend> {
    if (this.filecoin) return this.filecoin
    const { FilecoinBackend } = await import('./synapse.ts')
    const getAccount = () => this.createAccount()
    this.filecoin = new FilecoinBackend({
      getAccount,
      rpcUrl: this._rpcUrl,
      networkMode: this._networkMode,
      withCDN: this._withCDN,
      copies: this._copies,
      excludeProviderIds: this._excludeProviderIds,
      providerIds: this._providerIds,
      pieceLedgerPath: this._pieceLedgerPath,
      autoFund: this._autoFund,
      maxAutoFundUsdfc: this._maxAutoFundUsdfc,
      autoFundRunwayDays: this._autoFundRunwayDays,
      withWalletLock: task => this.withWalletLock(task),
      onFunded: res => this.emitFunded(res),
    })
    return this.filecoin
  }

  // @ts-ignore unused but documents mode
  private get backend(): 'filecoin' { return 'filecoin' as const }

  /**
   * Register the `synapse_pin` and `synapse_fund` read-back hooks once the
   * guard is present. Lazy (called from every write path) so registration
   * never depends on plugin mount order; a no-op while unguarded, idempotent
   * once registered.
   */
  hook(): void {
    if (this.hookDisposers.length > 0) return
    const guard = this.ctx.reflect.get('exactlyOnce') as
      | { registerCheck?: (name: string, fn: (check: CheckContext) => Promise<CheckDecision>) => () => void }
      | undefined
    if (guard === null || guard === undefined || typeof guard.registerCheck !== 'function') return
    this.hookDisposers = [
      guard.registerCheck('synapse_pin', check => this.checkPinTool(check.args)),
      guard.registerCheck('synapse_fund', check => this.checkFundTool(check.args)),
    ]
  }

  /** Retire all read-back hooks (plugin disposal). */
  unhook(): void {
    for (const dispose of this.hookDisposers.splice(0)) {
      try {
        dispose()
      } catch {}
    }
  }

  /**
   * Read-back hook for `synapse_pin` repeats after ambiguous outcomes. A
   * `cid` retry checks the pin directly; a `path` retry resolves by
   * content hash through the upload ledger, then checks the pin.
   */
  async checkPinTool(input: unknown): Promise<CheckDecision> {
    this.hook()
    const args = (input ?? {}) as { path?: unknown; cid?: unknown }
    if (typeof args.cid === 'string' && args.cid !== '') {
      return await this.checkPinned(args.cid)
    }
    if (typeof args.path === 'string' && args.path !== '') {
      let sha: string
      try {
        sha = (await hashFileSha256(args.path)).hex
      } catch {
        return { kind: 'unknown' }
      }
      let cid = this.uploads.get(sha)
      if (cid === undefined) {
        // Durable fallback: a pin recorded before a restart still resolves
        // by content hash instead of forcing a blind re-upload.
        const record = await this.pinStore.findByContentKey(shaContentKey(sha)).catch(() => undefined)
        cid = record?.cid
        if (cid !== undefined) this.uploads.set(sha, cid)
      }
      if (cid === undefined) return { kind: 'unknown' }
      return await this.checkPinned(cid)
    }
    return { kind: 'unknown' }
  }

  /**
   * Read-back hook for `synapse_fund` repeats after ambiguous outcomes.
   * Because funding targets are declarative, checking live on-chain Filecoin
   * Pay balance and Warm Storage approval tells us definitively whether the
   * prior broadcast already landed.
   */
  async checkFundTool(input: unknown): Promise<CheckDecision> {
    this.hook()
    const args = (input ?? {}) as {
      setup?: unknown
      targetDepositUsdfc?: unknown
      targetRunwayDays?: unknown
      path?: unknown
      fileSizeBytes?: unknown
    }
    try {
      let fileSizeBytes: number | undefined
      if (typeof args.fileSizeBytes === 'number' && Number.isFinite(args.fileSizeBytes) && args.fileSizeBytes >= 0) {
        fileSizeBytes = args.fileSizeBytes
      } else if (typeof args.path === 'string' && args.path !== '') {
        fileSizeBytes = (await stat(args.path)).size
      }
      const targetRunwayDays = typeof args.targetRunwayDays === 'number' && Number.isFinite(args.targetRunwayDays)
        ? args.targetRunwayDays
        : undefined
      const snap = await this.paymentStatus(
        fileSizeBytes !== undefined
          ? { fileSizeBytes, ...(targetRunwayDays !== undefined ? { targetRunwayDays } : {}) }
          : undefined,
      )
      if (snap.needsAllowanceUpdate) return { kind: 'proceed' }

      if (typeof args.targetDepositUsdfc === 'string' && args.targetDepositUsdfc.trim() !== '') {
        const target = parseFixed18(args.targetDepositUsdfc, 'targetDepositUsdfc')
        if (BigInt(snap.depositedUsdfcRaw) >= target) {
          return {
            kind: 'replay',
            value: {
              adjusted: false,
              allowancesUpdated: false,
              depositedRaw: '0',
              depositedUsdfc: '0',
              reason: 'already-funded',
              status: snap,
            } satisfies FundResult,
          }
        }
        return { kind: 'proceed' }
      }

      if (snap.estimate !== undefined) {
        if (snap.estimate.ready) {
          return {
            kind: 'replay',
            value: {
              adjusted: false,
              allowancesUpdated: false,
              depositedRaw: '0',
              depositedUsdfc: '0',
              reason: 'already-funded',
              status: snap,
            } satisfies FundResult,
          }
        }
        return { kind: 'proceed' }
      }

      if (targetRunwayDays !== undefined && snap.runwayState === 'active') {
        if (snap.runwayDays >= targetRunwayDays) {
          return {
            kind: 'replay',
            value: {
              adjusted: false,
              allowancesUpdated: false,
              depositedRaw: '0',
              depositedUsdfc: '0',
              reason: 'already-funded',
              status: snap,
            } satisfies FundResult,
          }
        }
        return { kind: 'proceed' }
      }

      // Auto-setup / unknown target: safe to proceed because fund() itself is idempotent on chain state.
      return { kind: 'proceed' }
    } catch {
      return { kind: 'unknown' }
    }
  }

  /** Pin verdict with bounded retries over Filecoin false negatives. */
  private async checkPinned(cid: Cid): Promise<CheckDecision> {
    for (let attempt = 0; attempt < internals.checkRetries; attempt += 1) {
      if (attempt > 0 && internals.checkRetryMs > 0) {
        await new Promise(done => setTimeout(done, internals.checkRetryMs))
      }
      let status: PinStatus
      try {
        status = await this.checkPin(cid)
      } catch {
        return { kind: 'unknown' } // the node cannot answer at all
      }
      if (status.redundancy > 0) return { kind: 'replay', value: status }
    }
    return { kind: 'proceed' }
  }

  /**
   * Read live on-chain Filecoin Pay & Warm Storage status (EOA gas, EOA USDFC,
   * Filecoin Pay gross/locked/available USDFC, Warm Storage approval, burn rate,
   * runway, and optional upload cost dry-run). Pure read — zero spend.
   */
  async paymentStatus(opts?: { fileSizeBytes?: number; targetRunwayDays?: number }): Promise<PaymentStatusSnapshot> {
    const be = await this.ensureBackend()
    return await be.paymentStatus(opts)
  }

  /**
   * Declaratively ensure Warm Storage operator approval and deposit USDFC from
   * the agent's wallet into Filecoin Pay to meet the requested target.
   * Deposit-only (never withdraws). Idempotent on chain state.
   */
  async fund(req?: FundRequest): Promise<FundResult> {
    this.hook()
    const be = await this.ensureBackend()
    return await be.fund(req)
  }

  /**
   * Store bytes or a local file on Filecoin (CIDv1). Repeat stores of identical
   * content return the recorded CID without re-uploading (CIDs are
   * content-deterministic). File inputs stream from disk without buffering the
   * payload in the Node heap.
   */
  async store(
    input: StoreInput,
    _signal?: AbortSignal,
    onProgress?: (event: unknown) => void,
    gate?: string,
  ): Promise<{ cid: Cid; pieceCid?: string | undefined }> {
    this.hook()
    let sha: string
    let digest: Uint8Array
    let size: number
    if (input instanceof Uint8Array) {
      const buf = createHash('sha256').update(input).digest()
      digest = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      sha = buf.toString('hex')
      size = input.byteLength
    } else {
      const hashed = await hashFileSha256(input.path)
      digest = hashed.digest
      sha = hashed.hex
      size = hashed.size
    }
    const known = this.uploads.get(sha)
    if (known !== undefined) return { cid: known }
    // Durable record (tool pin, possibly from before a restart): a committed
    // CID replays without re-uploading; checkpointed FBL leaves resume the tail.
    const record = await this.pinStore.findByContentKey(shaContentKey(sha)).catch(() => undefined)
    if (record?.cid !== undefined) {
      this.uploads.set(sha, record.cid)
      return { cid: record.cid, pieceCid: record.pieceCid }
    }
    const be = await this.ensureBackend()
    const stored = await be.store(input, {
      signal: _signal,
      onProgress,
      digest,
      size,
      gate,
      ...(record?.leafPieces?.length ? { knownLeafPieces: record.leafPieces } : {}),
      ...(record ? {
        onLeafStored: async (index: number, total: number, leafPieceCid: string) => {
          const leafPieces = [...(record.leafPieces ?? [])]
          leafPieces[index] = leafPieceCid
          record.leafPieces = leafPieces
          record.leavesTotal = total
          record.updatedAt = new Date().toISOString()
          await this.pinStore.put(record).catch(() => {})
        },
      } : {}),
    })
    this.uploads.set(sha, stored.cid)
    if (record) {
      // Tool-tracked store committed: park for liveness probing (the flight
      // or watcher sweep flips it to `pinned` only on verified redundancy).
      record.cid = stored.cid
      record.pieceCid = stored.pieceCid
      if (record.state === 'storing') record.state = 'pending_verification'
      record.updatedAt = new Date().toISOString()
      await this.pinStore.put(record).catch(() => {})
    }
    return stored
  }

  /** Retrieve stored bytes by CID. */
  async retrieve(cid: Cid, _signal?: AbortSignal): Promise<Uint8Array> {
    const be = await this.ensureBackend()
    return be.retrieve(cid, _signal)
  }

  /**
   * Pin one CID (honest liveness read). Emits `synapse/pinned` only when the
   * pin is verified live (redundancy > 0) — a committed-but-not-yet-findable
   * piece is not a completed pin, and downstream listeners must not be told
   * otherwise.
   */
  async pin(cid: Cid, _signal?: AbortSignal): Promise<PinStatus> {
    this.hook()
    const be = await this.ensureBackend()
    const st = await be.pin(cid)
    if (st.redundancy > 0) {
      this.ctx.emit('synapse/pinned', {
        cid,
        pieceCid: st.pieceCid,
        redundancy: st.redundancy,
      } satisfies SynapsePinnedEvent)
    }
    return st
  }

  /** Check one CID's pin health. Fail-soft: unreachable status answers "not pinned". */
  async checkPin(cid: Cid, _signal?: AbortSignal): Promise<PinStatus> {
    const be = await this.ensureBackend()
    return be.checkPin(cid)
  }

  /** Fetch one tracked pin record by handle id. */
  async getPinRecord(id: string): Promise<StoredPin | undefined> {
    return await this.pinStore.get(id)
  }

  /** Fetch the newest tracked pin record for a root CID. */
  async findPinByCid(cid: Cid): Promise<StoredPin | undefined> {
    return await this.pinStore.findByCid(cid)
  }

  /**
   * Begin (or resume) a tracked pin: the live record for this content key
   * when one exists (non-terminal, or already pinned — exactly-once),
   * otherwise a fresh record. Failed records never resume; a resubmit
   * after one starts fresh under a new id.
   */
  async beginPinRecord(input: {
    contentKey: string
    title: string
    sessionId?: string | undefined
    path?: string | undefined
    sha256?: string | undefined
    cid?: string | undefined
  }): Promise<StoredPin> {
    const existing = await this.pinStore.findByContentKey(input.contentKey)
    if (existing) {
      if (!existing.path && input.path) existing.path = input.path
      if (!existing.cid && input.cid) existing.cid = input.cid
      existing.updatedAt = new Date().toISOString()
      await this.pinStore.put(existing)
      return existing
    }
    const now = new Date().toISOString()
    const record: StoredPin = {
      id: newPinId(),
      contentKey: input.contentKey,
      state: input.cid !== undefined ? 'pending_verification' : 'storing',
      title: input.title,
      createdAt: now,
      updatedAt: now,
      ...(input.sessionId !== undefined ? { ownerSessionId: input.sessionId } : {}),
      ...(input.path !== undefined ? { path: input.path } : {}),
      ...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
      ...(input.cid !== undefined ? { cid: input.cid } : {}),
    }
    await this.pinStore.put(record)
    return record
  }

  /** Model-facing status snapshot of one tracked record. */
  pinStatusFromRecord(record: StoredPin): TrackedPinStatus {
    const pinned = record.state === 'pinned'
    return {
      cid: record.cid ?? '',
      provider: 'filecoin',
      expiresAt: pinned ? 0 : -1,
      redundancy: record.redundancy ?? (pinned ? 1 : 0),
      ...(record.pieceCid !== undefined ? { pieceCid: record.pieceCid } : {}),
      id: record.id,
      state: record.state,
      pending: !isTerminalPinState(record.state),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.code !== undefined ? { code: record.code } : {}),
    }
  }

  /** Flip a record to `pinned` on verified redundancy; emit `synapse/pinned` exactly once. */
  private async finalizePinned(record: StoredPin, st: PinStatus, alreadyEmitted: boolean): Promise<StoredPin> {
    record.state = 'pinned'
    record.cid = st.cid
    record.pieceCid = st.pieceCid ?? record.pieceCid
    record.redundancy = st.redundancy
    record.error = undefined
    record.code = undefined
    record.permanent = undefined
    record.updatedAt = new Date().toISOString()
    const emit = !alreadyEmitted && !record.emittedPinned
    if (emit) record.emittedPinned = true
    await this.pinStore.put(record)
    if (emit) {
      this.ctx.emit('synapse/pinned', {
        cid: st.cid,
        pieceCid: record.pieceCid,
        redundancy: st.redundancy,
      } satisfies SynapsePinnedEvent)
    }
    return record
  }

  /**
   * Start (or join) the background operation for one record: store when no
   * CID is known, then probe liveness with bounded backoff until verified,
   * parking in `pending_verification` when the probe window closes (the
   * watcher sweep keeps probing). Never rejects — failures land on the
   * record (`failed`, or `pending_verification` for ambiguous transport
   * outcomes that must be probed, never blindly resubmitted).
   */
  startPinFlight(record: StoredPin, args: {
    path?: string | undefined
    cid?: string | undefined
    gate?: string | undefined
    signal?: AbortSignal | undefined
    onProgress?: ((event: unknown) => void) | undefined
  }): Promise<StoredPin> {
    const existing = this.pinFlights.get(record.id)
    if (existing) return existing
    const flight = this.runPinFlight(record.id, args).finally(() => {
      this.pinFlights.delete(record.id)
    })
    this.pinFlights.set(record.id, flight)
    return flight
  }

  private async runPinFlight(recordId: string, args: {
    path?: string | undefined
    cid?: string | undefined
    gate?: string | undefined
    signal?: AbortSignal | undefined
    onProgress?: ((event: unknown) => void) | undefined
  }): Promise<StoredPin> {
    let record = await this.pinStore.get(recordId)
    if (!record) {
      return {
        id: recordId, contentKey: '', state: 'failed', title: '',
        createdAt: '', updatedAt: '', error: 'pin record missing',
      }
    }
    try {
      let cid = record.cid ?? args.cid
      if (!cid && args.path) {
        const stored = await this.store({ path: args.path }, args.signal, args.onProgress, args.gate)
        cid = stored.cid
        record = (await this.pinStore.get(recordId)) ?? record
        record.cid = cid
        record.pieceCid = stored.pieceCid ?? record.pieceCid
        if (record.state === 'storing') record.state = 'pending_verification'
        record.updatedAt = new Date().toISOString()
        await this.pinStore.put(record)
      } else if (cid && !record.cid) {
        record.cid = cid
        record.state = 'pending_verification'
        record.updatedAt = new Date().toISOString()
        await this.pinStore.put(record)
      }
      if (!cid) {
        record.state = 'failed'
        record.code = 'SYNAPSE_INVALID_REQUEST'
        record.permanent = true
        record.error = 'no path or cid to pin'
        record.updatedAt = new Date().toISOString()
        await this.pinStore.put(record)
        return record
      }
      // Probe with bounded backoff: a freshly committed piece may take a
      // while to become findable (PDP finalization). Park — never report
      // success — when the window closes unverified.
      const deadline = Date.now() + Math.max(0, internals.probeWindowMs)
      let interval = Math.max(0, internals.probeRetryMs)
      for (;;) {
        const st = await this.pin(cid, args.signal)
        if (st.redundancy > 0) {
          record = (await this.pinStore.get(recordId)) ?? record
          return await this.finalizePinned(record, st, true)
        }
        if (Date.now() >= deadline) {
          record = (await this.pinStore.get(recordId)) ?? record
          record.state = 'pending_verification'
          record.error = 'stored but not yet confirmed live on any provider — probing continues in the background'
          record.updatedAt = new Date().toISOString()
          await this.pinStore.put(record)
          return record
        }
        if (interval > 0) await sleep(interval)
        interval = interval === 0 ? 0 : Math.min(interval * 2, Math.max(1, internals.probeMaxIntervalMs))
      }
    } catch (error: unknown) {
      const err = error instanceof SynapseError ? error : toSynapseError(error)
      record = (await this.pinStore.get(recordId)) ?? record
      if (err.code === 'SYNAPSE_TRANSPORT_UNKNOWN') {
        // Outcome unknown: the store may have committed. Park for probing —
        // a resubmit elsewhere without probing could double-spend.
        record.state = 'pending_verification'
        record.error = `ambiguous store outcome: ${err.message} — probe by status before resubmitting`
      } else {
        record.state = 'failed'
        record.error = err.message
      }
      record.code = err.code
      record.permanent = err.permanent
      record.updatedAt = new Date().toISOString()
      await this.pinStore.put(record).catch(() => {})
      return record
    }
  }

  /**
   * Refresh one record against live state: probe a committed CID once and
   * finalize when verified; re-drive an ambiguous store idempotently when
   * only the source path is known. Terminal records replay as stored.
   * Throws `SYNAPSE_NOT_FOUND` (permanent) for unknown ids.
   */
  async refreshPinRecord(id: string): Promise<StoredPin> {
    let record = await this.pinStore.get(id)
    if (!record) {
      throw new SynapseError(`dsh-storage-synapse: unknown pin id ${id} — call synapse_list_pins to rediscover pending pins`, {
        code: 'SYNAPSE_NOT_FOUND', permanent: true,
      })
    }
    if (isTerminalPinState(record.state)) return record
    if (this.pinFlights.has(id)) return record
    if (!record.cid) {
      if (record.path) {
        void this.startPinFlight(record, { path: record.path })
        return (await this.pinStore.get(id)) ?? record
      }
      return record
    }
    const st = await this.checkPin(record.cid)
    if (st.redundancy > 0) {
      record = (await this.pinStore.get(id)) ?? record
      if (!isTerminalPinState(record.state)) return await this.finalizePinned(record, st, false)
      return record
    }
    return (await this.pinStore.get(id)) ?? record
  }

  /**
   * This session's pending pins, each refreshed live first (a pin that
   * verified while its id was forgotten finalizes here and drops off the
   * pending list). Terminal records are never listed.
   */
  async listPendingPins(sessionId?: string): Promise<PendingPin[]> {
    for (const record of await this.pinStore.pending(sessionId)) {
      await this.refreshPinRecord(record.id).catch(() => {})
    }
    const pending = await this.pinStore.pending(sessionId)
    const now = Date.now()
    return pending.map(record => {
      const created = Date.parse(record.createdAt)
      return {
        id: record.id,
        title: record.title,
        state: record.state as PendingPin['state'],
        cid: record.cid,
        pieceCid: record.pieceCid,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ageMs: Number.isFinite(created) ? Math.max(0, now - created) : 0,
        error: record.error,
        code: record.code,
      }
    })
  }

  /** Watcher seam: every pending record across sessions. */
  async listAllPendingPins(): Promise<StoredPin[]> {
    return await this.pinStore.pending(undefined)
  }

  /** Watcher seam: probe-and-finalize one record. */
  async refreshPinById(id: string): Promise<StoredPin> {
    return await this.refreshPinRecord(id)
  }

  /** Watcher seam: recently-terminal records for one session. */
  async recentTerminalPins(sessionId: string, windowMs: number, now: number): Promise<StoredPin[]> {
    return await this.pinStore.recentTerminal(sessionId, windowMs, now)
  }
}

/** JSON-schema of the pin-status value both pin tools return. */
const PIN_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    cid: { type: 'string', required: true },
    provider: { type: 'string', required: true },
    expiresAt: { type: 'number', required: true, description: '0 = permanent, -1 = not pinned.' },
    redundancy: { type: 'number', required: true, description: 'Replica count; 0 = not pinned.' },
    pieceCid: { type: 'string', description: 'CommP piece CID carrying the root (present when the ledger maps it).' },
    id: { type: 'string', description: 'Durable pin handle id (pin_…) for tracked pins.' },
    state: { type: 'string', description: 'Lifecycle state for tracked pins: storing | pending_verification | pinned | failed.' },
    pending: { type: 'boolean', description: 'True while the pin is not terminal (still storing or awaiting live verification).' },
    error: { type: 'string', description: 'Failure/ambiguity detail when state is failed or pending_verification.' },
    code: { type: 'string', description: 'Classified error code (SYNAPSE_…) when present.' },
  },
} as const

const PENDING_PIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    state: { type: 'string', required: true },
    cid: { type: 'string' },
    pieceCid: { type: 'string' },
    createdAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    ageMs: { type: 'number', required: true },
    error: { type: 'string' },
    code: { type: 'string' },
  },
} as const

const LIST_PINS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    pending: { type: 'array', items: PENDING_PIN_SCHEMA },
  },
} as const

const PAYMENT_ESTIMATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fileSizeBytes: { type: 'number', required: true },
    copies: { type: 'number', required: true },
    withCDN: { type: 'boolean', required: true },
    newDataSetCount: { type: 'number', required: true },
    ready: { type: 'boolean', required: true },
    depositNeededRaw: { type: 'string', required: true },
    depositNeededUsdfc: { type: 'string', required: true },
    canSelfFundFromWallet: { type: 'boolean', required: true },
    walletShortfallRaw: { type: 'string', required: true },
    walletShortfallUsdfc: { type: 'string', required: true },
    reasonCode: { type: 'string', required: true },
  },
} as const

const PAYMENT_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    network: { type: 'string', required: true },
    chain: { type: 'string', required: true },
    chainId: { type: 'number', required: true },
    address: { type: 'string', required: true },
    filBalanceRaw: { type: 'string', required: true },
    filBalance: { type: 'string', required: true },
    hasSufficientGas: { type: 'boolean', required: true },
    walletUsdfcRaw: { type: 'string', required: true },
    walletUsdfc: { type: 'string', required: true },
    depositedUsdfcRaw: { type: 'string', required: true },
    depositedUsdfc: { type: 'string', required: true },
    lockedUsdfcRaw: { type: 'string', required: true },
    lockedUsdfc: { type: 'string', required: true },
    availableUsdfcRaw: { type: 'string', required: true },
    availableUsdfc: { type: 'string', required: true },
    warmStorageApproved: { type: 'boolean', required: true },
    needsAllowanceUpdate: { type: 'boolean', required: true },
    spendRatePerDayRaw: { type: 'string', required: true },
    spendRatePerDayUsdfc: { type: 'string', required: true },
    runwayState: { type: 'string', required: true },
    runwayDays: { type: 'number', required: true },
    runwayHours: { type: 'number', required: true },
    coverageDays: { type: 'number', required: true },
    coverageHours: { type: 'number', required: true },
    estimate: PAYMENT_ESTIMATE_SCHEMA,
  },
} as const

const FUND_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    adjusted: { type: 'boolean', required: true },
    allowancesUpdated: { type: 'boolean', required: true },
    depositedRaw: { type: 'string', required: true },
    depositedUsdfc: { type: 'string', required: true },
    transactionHash: { type: 'string' },
    allowanceTransactionHash: { type: 'string' },
    reason: { type: 'string', required: true },
    status: { ...PAYMENT_STATUS_SCHEMA, required: true },
  },
} as const

/** Plain-optional tool output shapes (no `| undefined`) for strict `exactOptionalPropertyTypes`. */
type PaymentStatusToolOutput = Omit<PaymentStatusSnapshot, 'estimate'> & {
  readonly estimate?: NonNullable<PaymentStatusSnapshot['estimate']>
}

type FundResultToolOutput = Omit<FundResult, 'transactionHash' | 'allowanceTransactionHash' | 'status'> & {
  readonly transactionHash?: string
  readonly allowanceTransactionHash?: string
  readonly status: PaymentStatusToolOutput
}

function toPaymentStatusOutput(snap: PaymentStatusSnapshot): PaymentStatusToolOutput {
  const { estimate, ...rest } = snap
  return estimate !== undefined ? { ...rest, estimate } : rest
}

function toFundResultOutput(res: FundResult): FundResultToolOutput {
  const { transactionHash, allowanceTransactionHash, status, ...rest } = res
  return {
    ...rest,
    ...(transactionHash !== undefined ? { transactionHash } : {}),
    ...(allowanceTransactionHash !== undefined ? { allowanceTransactionHash } : {}),
    status: toPaymentStatusOutput(status),
  }
}

/** Stat a local file path for tool inputs with classified, actionable errors. */
async function statLocalFile(rawPath: string, toolName: string): Promise<{ path: string; size: number }> {
  const trimmed = rawPath.trim()
  if (trimmed === '') {
    throw new SynapseError(
      `${toolName}: path must be a non-empty local file path`,
      { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
    )
  }
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(trimmed)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new SynapseError(
        `${toolName}: local file not found at "${trimmed}" — verify the file path exists on disk before retrying`,
        { code: 'SYNAPSE_NOT_FOUND', permanent: true },
        { cause: err },
      )
    }
    throw toSynapseError(err)
  }
  if (!info.isFile()) {
    throw new SynapseError(
      `${toolName}: "${trimmed}" is a directory, not a file — archive directories into a single file before pinning or estimating`,
      { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
    )
  }
  return { path: trimmed, size: info.size }
}

/** Render one pin status as the model-facing text block. */
function renderStatus(value: PinStatus | TrackedPinStatus): { type: 'text'; text: string }[] {
  const tracked = value as TrackedPinStatus
  if (tracked.state !== undefined) {
    if (tracked.state === 'pinned') {
      const piece = value.pieceCid !== undefined && value.pieceCid !== '' ? `, piece ${value.pieceCid}` : ''
      return [{ type: 'text', text: `${value.cid}: pinned (provider ${value.provider}${piece})` }]
    }
    if (tracked.state === 'failed') {
      const codeTag = tracked.code !== undefined ? ` [${tracked.code}]` : ''
      const next = tracked.code === 'SYNAPSE_PAYMENT'
        ? 'check synapse_payment_status and top up with synapse_fund before calling synapse_pin again.'
        : `fix the cause and re-submit with synapse_pin (or inspect id "${tracked.id}" via synapse_pin_status).`
      return [{ type: 'text', text: `${value.cid || tracked.id}: failed${codeTag} (${tracked.error ?? 'unknown error'}) — ${next}` }]
    }
    const where = value.cid !== '' ? value.cid : tracked.id
    return [{ type: 'text', text: `${where}: ${tracked.state} (id ${tracked.id}). Do not call synapse_pin_status in a loop; the host will wake this session when the pin verifies. Use synapse_pin_status only when you need an on-demand check.`
      + `\nIf this id is lost (compaction or long context), call synapse_list_pins to rediscover this session's pending pins without the exact id.` }]
  }
  const health = value.redundancy > 0 ? 'pinned' : 'not pinned'
  const piece = value.pieceCid !== undefined && value.pieceCid !== '' ? `, piece ${value.pieceCid}` : ''
  return [{ type: 'text', text: `${value.cid}: ${health} (provider ${value.provider}${piece})` }]
}

/** Render the pending-pin list as model-facing text. */
function renderPendingPins(value: {
  pending?: Array<{
    id: string; title: string; state: string; cid?: string; error?: string; ageMs?: number
  }>
}): { type: 'text'; text: string }[] {
  const pending = value.pending ?? []
  if (pending.length === 0) {
    return [{ type: 'text', text: 'No pending pins for this session. Completed pins drop off this list — check a known CID or pin_… id with synapse_pin_status, or submit a new upload with synapse_pin.' }]
  }
  const lines = pending.map(pin => {
    const cid = pin.cid !== undefined ? `, cid ${pin.cid}` : ''
    const why = pin.error !== undefined ? ` — ${pin.error}` : ''
    const age = pin.ageMs !== undefined ? ` — started ${pin.ageMs > 60_000 ? `${Math.round(pin.ageMs / 60_000)}m ago` : `${Math.round(pin.ageMs / 1000)}s ago`}` : ''
    return `- ${pin.title} (id ${pin.id}, ${pin.state}${cid})${why}${age}`
  })
  lines.push('Poll the one you mean with synapse_pin_status (id "<id>" above). When several are pending, pick by title — never guess. The host wakes this session when a pin verifies — do not poll in a loop.')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render Filecoin Pay + wallet status clearly so any agent distinguishes wallet vs. contract balances and knows what next. */
function renderPaymentStatus(value: Omit<PaymentStatusToolOutput, 'runwayState'> & { readonly runwayState: string }): { type: 'text'; text: string }[] {
  const nativeSymbol = value.chainId === 314159 ? 'tFIL' : 'FIL'
  const runwayText = value.runwayState === 'active'
    ? `${value.runwayDays}d ${value.runwayHours}h net runway (${value.coverageDays}d ${value.coverageHours}h total coverage, burn ${value.spendRatePerDayUsdfc} USDFC/day)`
    : 'no active spend'
  const lines = [
    `Filecoin Pay status (${value.network}, ${value.chain}) for ${value.address}:`,
    `- Wallet: ${value.filBalance} ${nativeSymbol} (${value.hasSufficientGas ? 'gas ok' : 'INSUFFICIENT GAS'}), ${value.walletUsdfc} USDFC`,
    `- Filecoin Pay contract: ${value.depositedUsdfc} USDFC deposited (${value.availableUsdfc} available, ${value.lockedUsdfc} locked)`,
    `- Warm Storage operator: ${value.warmStorageApproved ? 'approved' : 'NOT approved (needs allowance update)'}`,
    `- Storage runway: ${runwayText}`,
  ]
  if (value.estimate !== undefined) {
    const est = value.estimate
    const verdict = est.ready
      ? 'ready (no deposit or approval needed)'
      : est.canSelfFundFromWallet
        ? `needs ${est.depositNeededUsdfc} USDFC deposit${value.needsAllowanceUpdate ? ' + Warm Storage approval' : ''} — wallet can self-fund`
        : `BLOCKED — needs ${est.depositNeededUsdfc} USDFC deposit (wallet shortfall: ${est.walletShortfallUsdfc} USDFC${value.hasSufficientGas ? '' : ', insufficient gas'})`
    lines.push(
      `- Upload estimate (${est.fileSizeBytes} bytes, copies=${est.copies}, withCDN=${est.withCDN}, newDataSets=${est.newDataSetCount}): ${verdict}`,
    )
    if (!value.hasSufficientGas) {
      lines.push(`Next: fund wallet ${value.address} on ${value.chain} with ${nativeSymbol} for gas before calling synapse_fund or synapse_pin.`)
    } else if (est.ready) {
      lines.push('Next: ready to pin — call synapse_pin with path (or cid).')
    } else if (est.canSelfFundFromWallet) {
      lines.push(`Next: call synapse_pin directly (autoFund deposits ${est.depositNeededUsdfc} USDFC from wallet), or pre-fund explicitly with synapse_fund.`)
    } else {
      lines.push(`Next: fund wallet ${value.address} on ${value.chain} with at least ${est.walletShortfallUsdfc} USDFC, then retry synapse_payment_status or synapse_fund.`)
    }
  } else if (!value.hasSufficientGas) {
    lines.push(`Next: fund wallet ${value.address} on ${value.chain} with ${nativeSymbol} for gas before calling synapse_fund or synapse_pin.`)
  } else if (!value.warmStorageApproved || value.availableUsdfcRaw === '0') {
    lines.push('Next: pass path or fileSizeBytes here to dry-run an upload, or call synapse_fund (setup: true) to approve Warm Storage and seed Filecoin Pay.')
  } else {
    lines.push('Next: call synapse_pin to upload and pin content, or pass path/fileSizeBytes here to estimate a specific upload.')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Render a funding/approval outcome with verified post-commit balances and tx hash(es). */
function renderFundResult(value: Omit<FundResultToolOutput, 'status'> & { readonly status?: Omit<PaymentStatusToolOutput, 'runwayState'> & { readonly runwayState: string } }): { type: 'text'; text: string }[] {
  const summary = value.adjusted
    ? `Filecoin Pay updated (${value.reason}): deposited ${value.depositedUsdfc} USDFC`
      + `${value.allowancesUpdated ? ', Warm Storage operator approved' : ''}`
      + `${value.transactionHash ? `, tx ${value.transactionHash}` : ''}`
      + `${value.allowanceTransactionHash ? `, approval tx ${value.allowanceTransactionHash}` : ''}.`
    : 'Filecoin Pay already meets target (no deposit or approval transaction needed).'
  const statusText = value.status !== undefined ? (renderPaymentStatus(value.status)[0]?.text ?? '') : ''
  return [{ type: 'text', text: statusText ? `${summary}\n${statusText}` : summary }]
}

/**
 * Provide `ctx.synapse` and register the Filecoin Synapse pin & payment tools.
 * @param ctx - Plugin context.
 * @param config - Validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const pieceLedgerPath = (config as any).pieceLedgerPath as string | undefined
  const synapse = new SynapseRuntime(ctx, config.wallet, {
    rpcUrl: config.rpcUrl,
    networkMode: config.networkMode,
    withCDN: config.withCDN,
    copies: (config as any).copies,
    excludeProviderIds: (config as any).excludeProviderIds?.length ? (config as any).excludeProviderIds : undefined,
    providerIds: (config as any).providerIds?.length ? (config as any).providerIds : undefined,
    ...(pieceLedgerPath !== undefined ? { pieceLedgerPath } : {}),
    autoFund: (config as any).autoFund,
    maxAutoFundUsdfc: (config as any).maxAutoFundUsdfc,
    autoFundRunwayDays: (config as any).autoFundRunwayDays,
    pinStorePath: (config as any).pinStorePath
      ?? (pieceLedgerPath ? join(dirname(pieceLedgerPath), 'synapse-pins.pending.json') : undefined),
    defaultWaitMs: (config as any).defaultWaitMs,
    maxWaitMs: (config as any).maxWaitMs,
  })
  ctx.provide('synapse', synapse)

  // Completion watcher (push): wakes owning sessions when a parked pin
  // verifies. The read-back hooks register lazily from the runtime's write
  // paths (mount-order-proof); this effect only retires them — and the
  // watcher — on disposal.
  const watcher = startPinWatcher(ctx, synapse, { watcherPollMs: (config as any).watcherPollMs ?? 60_000 })
  ctx.effect(() => () => {
    watcher?.stop()
    synapse.unhook()
  })

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'synapse_pin',
    description: 'Persist content on Filecoin Onchain Cloud (Warm Storage) and pin it. '
      + 'Give a local file path to upload and pin it (returns root CID and CommP pieceCid), or an existing CID to verify/renew it. File size does not matter. '
      + 'The pin is tracked durably under an id (pin_…): waitMs bounds the inline wait for live verification (default 30s); '
      + 'past the budget the call returns state pending_verification — do not poll in a loop or resubmit blindly, the host wakes '
      + 'this session when the pin verifies. If you lose the id, call synapse_list_pins to rediscover pending pins. '
      + 'If the call fails for payment reasons, check synapse_payment_status and fund with synapse_fund.',
    parameters: {
      path: { type: 'string', description: 'Local file to upload and pin. Exactly one of path or cid.' },
      gate: { type: 'string', description: 'Optional gate token contract (0x…) gating this content; stamped as Filecoin data-set metadata (source=haven, gate=<address>) on new sets so storage joins to the Arkiv gate.' },
      cid: { type: 'string', description: 'Existing content identifier to pin or renew. Exactly one of path or cid.' },
      waitMs: { type: 'integer', description: 'Inline wait budget in ms for live verification (default 30000, max 300000; 0 returns right after submit). Past the budget the pin continues in the background and the host wakes this session on completion.' },
    },
    output: { schema: PIN_STATUS_SCHEMA, render: (_args, value) => renderStatus(value) },
    async execute(args: { path?: string; cid?: string; gate?: string; waitMs?: number }, exec): Promise<TrackedPinStatus> {
      console.log(`[synapse_pin] called path=${args.path ?? ''} cid=${args.cid ?? ''} waitMs=${args.waitMs ?? ''}`)
      const hasPath = args.path !== undefined
      const hasCid = args.cid !== undefined
      if (hasPath === hasCid) {
        throw new SynapseError(
          'provide exactly one of path (local file to upload and pin) or cid (existing CID to verify/renew)',
          { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
        )
      }
      const cleanPath = args.path?.trim()
      const cleanCid = args.cid?.trim()
      if (hasPath && !cleanPath) {
        throw new SynapseError('path must be a non-empty local file path', { code: 'SYNAPSE_INVALID_REQUEST', permanent: true })
      }
      if (hasCid && !cleanCid) {
        throw new SynapseError('cid must be a non-empty content identifier', { code: 'SYNAPSE_INVALID_REQUEST', permanent: true })
      }
      if (args.waitMs !== undefined && (!Number.isInteger(args.waitMs) || args.waitMs < 0)) {
        throw new SynapseError('waitMs must be a non-negative integer (milliseconds, e.g. 30000)', { code: 'SYNAPSE_INVALID_REQUEST', permanent: true })
      }
      const waitMs = Math.min(args.waitMs ?? synapse.defaultWaitMs, synapse.maxWaitMs)
      const signal: AbortSignal | undefined = (exec as any)?.signal
      const onProgress = (event: unknown) => {
        try { console.log(`[synapse_pin] progress ${JSON.stringify(event)?.slice(0, 300)}`) } catch {}
        try { (exec as any)?.onProgress?.(event) } catch {}
        try { (synapse as any).ctx?.emit?.('synapse/progress', event as any) } catch {}
      }
      try {
        const sessionId = sessionIdOf(exec)
        let record: StoredPin
        if (cleanPath !== undefined) {
          await statLocalFile(cleanPath, 'synapse_pin')
          let hashed: Awaited<ReturnType<typeof hashFileSha256>>
          try {
            hashed = await hashFileSha256(cleanPath)
          } catch (e: unknown) {
            throw toSynapseError(e)
          }
          record = await synapse.beginPinRecord({
            contentKey: shaContentKey(hashed.hex),
            title: basename(cleanPath),
            sessionId,
            path: cleanPath,
            sha256: hashed.hex,
          })
        } else {
          record = await synapse.beginPinRecord({
            contentKey: cidContentKey(cleanCid as string),
            title: cleanCid as string,
            sessionId,
            cid: cleanCid as string,
          })
        }
        if (record.state === 'pinned') return synapse.pinStatusFromRecord(record)
        const flight = synapse.startPinFlight(record, {
          path: cleanPath,
          cid: cleanCid,
          gate: args.gate,
          signal,
          onProgress,
        })
        // Bounded inline wait: return the moment the flight settles, or the
        // current snapshot when the wait budget closes (background continues).
        await Promise.race([flight.then(() => undefined), sleep(waitMs)])
        const current = (await synapse.getPinRecord(record.id)) ?? record
        if (current.state === 'failed') {
          throw new SynapseError(current.error ?? 'pin failed', {
            code: current.code ?? 'SYNAPSE_BACKEND_ERROR',
            permanent: current.permanent ?? false,
          })
        }
        console.log(`[synapse_pin] done id=${current.id} state=${current.state} cid=${current.cid ?? ''}`)
        return synapse.pinStatusFromRecord(current)
      } catch (e: any) {
        console.log(`[synapse_pin] error ${e?.message ?? e} ${e?.stack?.slice(0, 600) ?? ''}`)
        throw e
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Pin ${args.path !== undefined ? basename(args.path) : args.cid ?? ''} on Synapse`,
      kind: 'execute',
    }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'synapse_pin_status',
    description: 'Check liveness of a Filecoin Warm Storage pin. '
      + 'Pass the durable pin id (pin_…) from synapse_pin to check a tracked pin (replays terminal results even after a restart), '
      + 'or pass a cid for a live one-shot check — returns pin state, redundancy, and CommP pieceCid when mapped. '
      + 'Do not poll in a loop while pending (the host wakes this session on verification); call synapse_list_pins if you lost the id, '
      + 'or synapse_pin to re-pin if not pinned.',
    parameters: {
      cid: { type: 'string', description: 'Root content identifier to check live. Exactly one of cid or id.' },
      id: { type: 'string', description: 'Durable pin handle id (pin_…) returned by synapse_pin. Exactly one of cid or id.' },
    },
    output: { schema: PIN_STATUS_SCHEMA, render: (_args, value) => renderStatus(value) },
    execute: async (args: { cid?: string; id?: string }, exec): Promise<TrackedPinStatus | {
      cid: string; provider: string; expiresAt: number; redundancy: number; pieceCid?: string
    }> => {
      const hasCid = args.cid !== undefined
      const hasId = args.id !== undefined
      if (hasCid === hasId) {
        throw new SynapseError(
          'provide exactly one of id (pin_… handle from synapse_pin) or cid (content identifier); call synapse_list_pins if you lost the id',
          { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
        )
      }
      const cleanId = args.id?.trim()
      const cleanCid = args.cid?.trim()
      if (hasId && !cleanId) {
        throw new SynapseError('id must be a non-empty pin handle (pin_…) — call synapse_list_pins to rediscover pending pins', {
          code: 'SYNAPSE_INVALID_REQUEST', permanent: true,
        })
      }
      if (hasCid && !cleanCid) {
        throw new SynapseError('cid must be a non-empty content identifier', {
          code: 'SYNAPSE_INVALID_REQUEST', permanent: true,
        })
      }
      const sessionId = sessionIdOf(exec)
      if (cleanId !== undefined) {
        const record = await synapse.getPinRecord(cleanId)
        if (!record || !PinStore.ownerPermits(record, sessionId)) {
          throw new SynapseError(`dsh-storage-synapse: unknown pin id ${cleanId} — call synapse_list_pins to rediscover pending pins`, {
            code: 'SYNAPSE_NOT_FOUND', permanent: true,
          })
        }
        return synapse.pinStatusFromRecord(await synapse.refreshPinRecord(record.id))
      }
      const record = await synapse.findPinByCid(cleanCid as string)
      if (record && PinStore.ownerPermits(record, sessionId)) {
        return synapse.pinStatusFromRecord(await synapse.refreshPinRecord(record.id))
      }
      const st: PinStatus = await synapse.checkPin(cleanCid as string, (exec as any)?.signal)
      return {
        cid: st.cid,
        provider: st.provider,
        expiresAt: st.expiresAt,
        redundancy: st.redundancy,
        ...(st.pieceCid !== undefined ? { pieceCid: st.pieceCid } : {}),
      }
    },
    presentCall: args => ({ card: 'generic', title: `Pin status of ${args.id ?? args.cid ?? ''}`, kind: 'read' }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'synapse_list_pins',
    description: 'List this session\'s in-flight Synapse pins (storing or pending_verification), refreshed live. '
      + 'Pass no arguments; returns each pending pin\'s id, title, state, age, and cid/pieceCid when committed (completed or failed pins drop off). '
      + 'Call this when a pin id was lost (e.g. after context compaction) instead of re-uploading, then pick by title and pass id to synapse_pin_status only when an on-demand check is needed.',
    parameters: {},
    output: { schema: LIST_PINS_SCHEMA, render: (_args, value) => renderPendingPins(value) },
    execute: async (_args: Record<string, never>, exec): Promise<{
      pending: Array<{
        id: string; title: string; state: string; createdAt: string; updatedAt: string; ageMs: number
        cid?: string; pieceCid?: string; error?: string; code?: string
      }>
    }> => ({
      pending: (await synapse.listPendingPins(sessionIdOf(exec))).map(pin => ({
        id: pin.id,
        title: pin.title,
        state: pin.state,
        createdAt: pin.createdAt,
        updatedAt: pin.updatedAt,
        ageMs: pin.ageMs,
        ...(pin.cid !== undefined ? { cid: pin.cid } : {}),
        ...(pin.pieceCid !== undefined ? { pieceCid: pin.pieceCid } : {}),
        ...(pin.error !== undefined ? { error: pin.error } : {}),
        ...(pin.code !== undefined ? { code: pin.code } : {}),
      })),
    }),
    presentCall: () => ({ card: 'generic', title: 'List pending Synapse pins', kind: 'read' }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'synapse_payment_status',
    description: 'Inspect Filecoin storage payment state without spending gas. '
      + 'Pass no arguments for an account snapshot, or pass at most one of path or fileSizeBytes (plus optional targetRunwayDays) for a free dry-run upload estimate; '
      + 'returns wallet FIL/tFIL gas, liquid wallet USDFC, Filecoin Pay contract USDFC (deposited, available, locked), Warm Storage approval, and storage runway. '
      + 'Pins auto-fund approval/deposit shortfalls from wallet USDFC when autoFund is enabled (default); call synapse_fund to pre-fund explicitly or top up the wallet if blocked.',
    parameters: {
      path: { type: 'string', description: 'Optional local file path to estimate upload deposit requirements for. At most one of path or fileSizeBytes.' },
      fileSizeBytes: { type: 'number', description: 'Optional non-negative byte size to estimate upload deposit requirements for. At most one of path or fileSizeBytes.' },
      targetRunwayDays: { type: 'number', description: 'Optional non-negative net runway days to include in the upload estimate (default configured autoFundRunwayDays).' },
    },
    output: { schema: PAYMENT_STATUS_SCHEMA, render: (_args, value) => renderPaymentStatus(value) },
    async execute(args: { path?: string; fileSizeBytes?: number; targetRunwayDays?: number }): Promise<PaymentStatusToolOutput> {
      if (args.path !== undefined && args.fileSizeBytes !== undefined) {
        throw new SynapseError(
          'provide at most one of path (local file) or fileSizeBytes (byte size), not both',
          { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
        )
      }
      if (args.fileSizeBytes !== undefined && (!Number.isFinite(args.fileSizeBytes) || args.fileSizeBytes < 0)) {
        throw new SynapseError(
          `fileSizeBytes must be a non-negative number, got ${args.fileSizeBytes}`,
          { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
        )
      }
      if (args.targetRunwayDays !== undefined && (!Number.isFinite(args.targetRunwayDays) || args.targetRunwayDays < 0)) {
        throw new SynapseError(
          `targetRunwayDays must be a non-negative number, got ${args.targetRunwayDays}`,
          { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
        )
      }
      const fileSizeBytes = args.path !== undefined
        ? (await statLocalFile(args.path, 'synapse_payment_status')).size
        : args.fileSizeBytes
      const snap = await synapse.paymentStatus({
        ...(fileSizeBytes !== undefined ? { fileSizeBytes } : {}),
        ...(args.targetRunwayDays !== undefined ? { targetRunwayDays: args.targetRunwayDays } : {}),
      })
      return toPaymentStatusOutput(snap)
    },
    presentCall: args => ({
      card: 'generic',
      title: args.path !== undefined ? `Check Filecoin Pay readiness for ${basename(args.path)}` : 'Check Filecoin Pay status',
      kind: 'read',
    }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'synapse_fund',
    description: 'Declaratively approve the Filecoin Warm Storage operator and deposit USDFC from the agent wallet '
      + 'into the Filecoin Pay contract (deposit-only, never withdraws; idempotent no-op when already met on-chain). '
      + 'Pass no targets (or setup:true alone) for automatic first-time setup; OR pass targetDepositUsdfc alone for a minimum deposit floor; '
      + 'OR pass targetRunwayDays and/or at most one of path or fileSizeBytes to fund an upcoming upload (with optional maxDepositUsdfc ceiling). '
      + 'Returns adjusted flag, depositedUsdfc, tx hash(es), and post-commit Filecoin Pay status; next call synapse_pin to store and pin.',
    parameters: {
      setup: { type: 'boolean', description: 'Run auto-setup from live pricing (initial dataset lockups + 1 USDFC runway). Cannot be combined with targetDepositUsdfc or targetRunwayDays.' },
      targetDepositUsdfc: { type: 'string', description: 'Minimum gross deposited USDFC balance in Filecoin Pay (decimal string, e.g. "5" or "2.62"). Mutually exclusive with targetRunwayDays and setup:true.' },
      targetRunwayDays: { type: 'number', description: 'Minimum net storage runway in days (non-negative, e.g. 30). Mutually exclusive with targetDepositUsdfc and setup:true; may combine with path or fileSizeBytes.' },
      path: { type: 'string', description: 'Optional local file path to size the funding plan for. At most one of path or fileSizeBytes.' },
      fileSizeBytes: { type: 'number', description: 'Optional non-negative upcoming file size in bytes. At most one of path or fileSizeBytes.' },
      maxDepositUsdfc: { type: 'string', description: 'Optional maximum USDFC ceiling this call may deposit (decimal string, e.g. "10").' },
    },
    output: { schema: FUND_RESULT_SCHEMA, render: (_args, value) => renderFundResult(value) },
    async execute(args: {
      setup?: boolean
      targetDepositUsdfc?: string
      targetRunwayDays?: number
      path?: string
      fileSizeBytes?: number
      maxDepositUsdfc?: string
    }): Promise<FundResultToolOutput> {
      if (args.path !== undefined && args.fileSizeBytes !== undefined) {
        throw new SynapseError(
          'provide at most one of path (local file) or fileSizeBytes (byte size), not both',
          { code: 'SYNAPSE_INVALID_REQUEST', permanent: true },
        )
      }
      const fileSizeBytes = args.path !== undefined
        ? (await statLocalFile(args.path, 'synapse_fund')).size
        : args.fileSizeBytes
      const res = await synapse.fund({
        ...(args.setup !== undefined ? { setup: args.setup } : {}),
        ...(args.targetDepositUsdfc !== undefined ? { targetDepositUsdfc: args.targetDepositUsdfc } : {}),
        ...(args.targetRunwayDays !== undefined ? { targetRunwayDays: args.targetRunwayDays } : {}),
        ...(fileSizeBytes !== undefined ? { fileSizeBytes } : {}),
        ...(args.maxDepositUsdfc !== undefined ? { maxDepositUsdfc: args.maxDepositUsdfc } : {}),
      })
      return toFundResultOutput(res)
    },
    presentCall: args => ({
      card: 'generic',
      title: args.targetDepositUsdfc !== undefined
        ? `Fund Filecoin Pay to ${args.targetDepositUsdfc} USDFC`
        : args.targetRunwayDays !== undefined
          ? `Fund Filecoin Pay for ${args.targetRunwayDays}d runway`
          : args.path !== undefined
            ? `Fund Filecoin Pay for ${basename(args.path)}`
            : 'Setup & fund Filecoin Pay',
      kind: 'execute',
    }),
  })))
}

/**
 * Completion-watcher wiring (push, host-driven) — the dsh-arr
 * `dsh-tool-download` pattern: with `ctx.agents` present, wake each owning
 * session when its pin reaches a terminal state, and re-inject
 * recently-terminal results when a session is (re)created. Without the
 * seam or with `watcherPollMs: 0`, pull (status/list tools) carries the
 * work. No step depends on the model polling.
 * @param ctx - plugin context (sees `tools`, optionally `agents`/`llm`).
 * @param runtime - the Synapse runtime owning the pin store.
 * @returns a stop handle, or `undefined` when dormant.
 */
export function startPinWatcher(
  ctx: Context,
  runtime: SynapseRuntime,
  opts: { watcherPollMs: number },
): { stop(): void } | undefined {
  if (opts.watcherPollMs <= 0) {
    console.log('[synapse] completion watcher disabled (watcherPollMs=0); pull (status/list) carries all pins')
    return undefined
  }
  const get = (name: string): unknown => {
    try {
      const reflected = (ctx as unknown as { reflect?: { get?: (n: string) => unknown } }).reflect?.get?.(name)
      if (reflected !== undefined && reflected !== null) return reflected
      return (ctx as unknown as { get?: (n: string) => unknown }).get?.(name)
    } catch {
      return undefined
    }
  }
  const agents = get('agents') as { get: (id: string) => { followup?: (msg: unknown) => unknown } | undefined } | undefined
  if (agents === undefined || agents === null || typeof agents.get !== 'function') {
    console.log('[synapse] completion watcher off (no agents seam); pull (status/list) carries all pins')
    return undefined
  }
  const wake = async (sessionId: string, text: string): Promise<void> => {
    const agent = agents.get(sessionId) as { followup?: (msg: unknown) => unknown } | undefined
    if (agent === undefined || typeof agent.followup !== 'function') return
    // The wake is built through the llm seam's own constructor. Without
    // it there is nothing valid to send, so log loudly and skip — never
    // hand the agent a hand-rolled message that skips validation.
    let message: unknown
    const llm = get('llm') as { createUserMessage?: (input: { content: unknown; source: unknown }) => unknown } | undefined
    if (llm !== undefined && typeof llm.createUserMessage === 'function') {
      message = llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    } else {
      try {
        const mod = (await import('@deepseek-ai/dsh-llm')) as { createUserMessage?: (input: { content: unknown; source: unknown }) => unknown }
        if (typeof mod.createUserMessage !== 'function') throw new Error('dsh-llm has no createUserMessage')
        message = mod.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      } catch (error) {
        console.error(`[synapse] cannot wake session ${sessionId} (no llm seam): ${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
    await agent.followup(message)
  }
  let watcher: PendingPinWatcher | undefined
  let stopped = false
  // Import the watcher lazily so test mounts without agents never pay for it.
  void import('./pending.ts').then(({ PendingPinWatcher: Watcher }) => {
    if (stopped) return
    watcher = new Watcher({
      listAllPending: () => runtime.listAllPendingPins(),
      refresh: id => runtime.refreshPinById(id),
      recentTerminalForSession: (sessionId, windowMs, now) => runtime.recentTerminalPins(sessionId, windowMs, now),
    }, wake, { pollMs: opts.watcherPollMs })
    watcher.start()
    // Resume recovery: a (re)created session gets its pins that completed
    // while it was away — injected by the host, not polled.
    try {
      const on = (ctx as unknown as { on?: (name: string, fn: (...args: never[]) => unknown) => void }).on?.bind(ctx)
      if (typeof on === 'function') {
        on('agent/created', (payload: unknown) => {
          const id = (payload as { agent?: { id?: unknown } } | undefined)?.agent?.id
          if (id === undefined || id === null) return undefined
          return watcher?.wakeRecentTerminals(String(id))
        })
      }
    } catch (error) {
      console.warn(`[synapse] no agent/created seam; resume re-injection off: ${error instanceof Error ? error.message : String(error)}`)
    }
  }).catch((error: unknown) => {
    console.error(`[synapse] completion watcher failed to start: ${error instanceof Error ? error.message : String(error)}`)
  })
  return {
    stop(): void {
      stopped = true
      watcher?.stop()
    },
  }
}
