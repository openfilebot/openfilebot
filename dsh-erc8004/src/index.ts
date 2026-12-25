/**
 * ERC-8004 Identity Registry for DSH — ctx.erc8004 + erc8004_* tools.
 *
 * Two-plane port of the Filecoin Pin + ERC-8004 tutorial (docs.filecoin.io):
 * - Filecoin Pin: agent card JSON → IPFS CID (PDP proofs) via ctx.synapse (dsh-storage-synapse, USDFC)
 * - ERC-8004: register(string tokenURI) on Ethereum Sepolia 0x8004A818BFB912233c491871b3d84c89A494BD9e via wallet-gated signing
 *
 * Isolated bundle, coupled at seams:
 * - Injects wallet (signer identity) + tools + optional treasury/synapse/credentials — never stores a raw key.
 * - Filecoin: delegated entirely to ctx.synapse (its own per-operation gated credential) — no privateKey in this package.
 * - Ethereum Sepolia: viem publicClient + custom toAccount delegating signTransaction/signMessage to ctx.wallet (OWS vault), treasury authorize/recordExpense.
 *
 * @module dsh-erc8004
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
// Type-only: the read-back hook contract (runtime access to the guard stays
// optional via `ctx.reflect.get`, so this plugin mounts cleanly unguarded).
import type { CheckContext, CheckDecision } from 'dsh-exactly-once'
import {
  buildDefaultCard,
  classifyErc8004Error,
  Erc8004Backend,
  ERC8004_ABI,
  parseAgentIdInput,
  type AgentCard,
} from './erc8004.ts'
import type { Erc8004CardStoredEvent, Erc8004RegisteredEvent } from './types.ts'

export { classifyErc8004Error, parseAgentIdInput } from './erc8004.ts'
export type { AgentCard } from './erc8004.ts'
export type { Erc8004CardStoredEvent, Erc8004RegisteredEvent } from './types.ts'

export const name = 'erc8004'
export const inject = ['wallet', 'tools'] as const

/** Test seam: bounds the register receipt wait (production: two minutes). */
export const internals = { receiptTimeoutMs: 120_000 }

/** One registration attempt, from first broadcast to mined. */
interface AttemptRecord {
  readonly tokenUri: string
  readonly cid: string
  txHash: `0x${string}` | undefined
  agentId: string | undefined
  pieceCid: string | undefined
  state: 'broadcast' | 'mined' | 'reverted'
}

/** Attempt key for one deterministic card build (filename shades the tokenUri). */
function cardKeyFor(card: AgentCard, filename: string): string {
  return `card:${createHash('sha256').update(`${filename}\n${JSON.stringify(card)}`).digest('hex')}`
}

/** Root CID out of an `ipfs://<cid>/...` tokenUri (same derivation as the tool). */
function cidFromTokenUri(tokenUri: string): string {
  return tokenUri.replace('ipfs://', '').split('/')[0] ?? ''
}

/** Whether an RPC failure means "unknown transaction" rather than node trouble. */
function isNotFoundMessage(error: unknown): boolean {
  return /not.?found|unknown transaction|does not exist|no transaction|not available/i.test(errorMessage(error))
}

/** Best-effort message out of an arbitrary thrown value. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return String(error)
}

/** Race one promise against a deadline (viem-version-proof receipt bound). */
async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout()), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Normalize the provider-dependent `signTransaction` seam result into the
 * complete signed transaction viem expects callers to broadcast.
 *
 * The `raw` adapter returns a full signed tx, while OWS returns a bare
 * 65-byte RSV (`0x` + 130 hex chars, or 130 prefix-less hex chars).
 */
async function assembleSignedTransaction(
  transaction: unknown,
  signature: string,
): Promise<`0x${string}`> {
  if (typeof signature !== 'string') {
    throw new Error('dsh-erc8004: wallet seam returned a non-hex signature')
  }
  const hex = signature.startsWith('0x') ? signature.slice(2) : signature
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length === 0) {
    throw new Error('dsh-erc8004: wallet seam returned a non-hex signature')
  }
  if (hex.length !== 130) return `0x${hex}` as `0x${string}`
  const { serializeTransaction } = await import('viem')
  const v = parseInt(hex.slice(128, 130), 16)
  if (!Number.isInteger(v) || v > 28) {
    throw new Error('dsh-erc8004: wallet seam returned a malformed RSV signature')
  }
  return serializeTransaction(transaction as never, {
    r: `0x${hex.slice(0, 64)}`,
    s: `0x${hex.slice(64, 128)}`,
    yParity: v >= 27 ? v - 27 : v,
  } as never) as `0x${string}`
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

/** Parse the ERC-721 tokenId out of a registration receipt's Transfer log. */
function parseAgentId(receipt: { logs?: Array<{ topics?: unknown[] }> } | null | undefined): string {
  try {
    const log = receipt?.logs?.find(entry => (entry.topics?.[0] as string | undefined)?.toLowerCase() === TRANSFER_TOPIC)
    const topic = log?.topics?.[3] as string | undefined
    if (topic !== undefined) return BigInt(topic).toString(10)
  } catch {}
  return '0'
}

export interface Config {
  wallet: string
  baseRpcUrl: string
  identityRegistry: string
  chainId: number
  agentName?: string | undefined
  agentDescription?: string | undefined
  mcpEndpoint?: string | undefined
  image?: string | undefined
}

export const Config: z<Config> = z.object({
  wallet: z.string().required(),
  baseRpcUrl: z.string().default('https://ethereum-sepolia-rpc.publicnode.com'),
  identityRegistry: z.string().default('0x8004A818BFB912233c491871b3d84c89A494BD9e'),
  chainId: z.number().default(11155111),
  agentName: z.string().default('DeepSeek Harness Agent'),
  image: z.string().default('https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png'),
  agentDescription: z.string().default('Autonomous agent on DeepSeek Harness (dsh-channel-xmtp + dsh-wallet + dsh-erc8004). Provides XMTP messaging, wallet tools, Filecoin Pin storage, and ERC-8004 verifiable identity.'),
  mcpEndpoint: z.string().default('https://api.githubcopilot.com/mcp/'),
})

export class Erc8004Runtime {
  private backend: Erc8004Backend | null = null
  /** Registration attempts by `uri:<tokenUri>` and `card:<sha256>` keys. */
  private readonly attempts = new Map<string, AttemptRecord>()
  /** In-flight receipt waits by txHash: concurrent registers attach, never re-send. */
  private readonly receipts = new Map<string, Promise<any>>()
  /** Disposer for the lazily registered exactly-once hook (none while unguarded). */
  private hookDisposer: (() => void) | undefined
  private readonly _baseRpcUrl: string
  private readonly _identityRegistry: `0x${string}`
  private readonly _chainId: number
  private readonly _agentName: string | undefined
  private readonly _agentDescription: string | undefined
  private readonly _mcpEndpoint: string | undefined
  private readonly _image: string | undefined

  constructor(
    private readonly ctx: Context,
    private readonly wallet: string,
    opts: {
      baseRpcUrl: string
      identityRegistry: `0x${string}`
      chainId: number
      agentName?: string | undefined
      agentDescription?: string | undefined
      mcpEndpoint?: string | undefined
      image?: string | undefined
    },
  ) {
    if (!opts.baseRpcUrl) throw new Error('dsh-erc8004: baseRpcUrl required')
    this._baseRpcUrl = opts.baseRpcUrl
    this._identityRegistry = opts.identityRegistry
    this._chainId = opts.chainId
    this._agentName = opts.agentName
    this._agentDescription = opts.agentDescription
    this._mcpEndpoint = opts.mcpEndpoint
    this._image = opts.image
  }

  private async ensureBackend(): Promise<Erc8004Backend> {
    if (this.backend) return this.backend
    this.backend = new Erc8004Backend({
      baseRpcUrl: this._baseRpcUrl,
      identityRegistry: this._identityRegistry,
      chainId: this._chainId,
    })
    return this.backend
  }

  /** Build a spec-compliant agent card for the given owner address. */
  buildCard(
    ownerAddress: string,
    overrides?: Partial<AgentCard> & { mcpEndpoint?: string | undefined; filename?: string | undefined },
  ): AgentCard {
    const { mcpEndpoint, filename: _filename, ...cardOverrides } = overrides ?? {}
    const effectiveMcp = mcpEndpoint !== undefined ? mcpEndpoint : this._mcpEndpoint
    const base = buildDefaultCard({
      ownerAddress,
      ...(this._agentName !== undefined ? { name: this._agentName } : {}),
      ...(this._agentDescription !== undefined ? { description: this._agentDescription } : {}),
      ...(this._image !== undefined ? { image: this._image } : {}),
      ...(effectiveMcp !== undefined ? { mcpEndpoint: effectiveMcp } : {}),
      chainId: this._chainId,
    })
    if (!overrides) return base
    return { ...base, ...cardOverrides, endpoints: (cardOverrides.endpoints as any) ?? base.endpoints }
  }

  /** Store card JSON on Filecoin via ctx.synapse and return CID + ipfs:// tokenURI. Emits erc8004/card-stored. */
  async storeCard(card: AgentCard, filename = 'agent-card.json'): Promise<{ cid: string; tokenUri: string; pieceCid?: string | undefined }> {
    const synapse = this.ctx.reflect.get('synapse') as
      | { store?: (data: Uint8Array) => Promise<{ cid: string; pieceCid?: string | undefined }> }
      | undefined
    if (!synapse?.store) {
      throw new Error(
        'dsh-erc8004: ctx.synapse not mounted — install dsh-storage-synapse for Filecoin Pin (PDP proofs), or pass an existing ipfs:// tokenUri to erc8004_register. Card built but not pinned.',
      )
    }
    const data = new TextEncoder().encode(JSON.stringify(card, null, 2))
    const { cid, pieceCid } = await synapse.store(data)
    const tokenUri = `ipfs://${cid}/${filename}`
    this.ctx.emit('erc8004/card-stored', { cid, tokenUri } satisfies Erc8004CardStoredEvent)
    return { cid, tokenUri, pieceCid }
  }

  /** Register tokenURI on the ERC-8004 Identity Registry via wallet-gated signing. Emits erc8004/registered. */
  async register(tokenUri: string): Promise<{ agentId: string; txHash: `0x${string}`; tokenUri: string }> {
    this.hook()
    for (;;) {
      // Plan and broadcast atomically in the wallet lane: concurrent
      // registers for one tokenUri converge on one record, and the
      // fetch-nonce → sign → send sequence never interleaves with another
      // sender on this wallet. The receipt wait stays outside the lane so
      // one slow chain never stalls the wallet.
      const action = await this.withWalletLock(() => this.planAndBroadcast(tokenUri))
      if (action.settled !== undefined) return action.settled
      const record = action.record
      if (record.txHash !== undefined && this.receipts.has(record.txHash)) {
        // A wait is already in flight for this broadcast (ours or a
        // concurrent register's): attach to it instead of re-sending.
        return await this.awaitSettle(record)
      }
      if (!action.fresh) {
        // A stale broadcast (an earlier wait ended without settling):
        // settle it against chain state first. Dropped/reverted loops back
        // to a fresh broadcast; pending throws instead of double-sending.
        const resolved = await this.resolveAttempt(record)
        if (resolved !== undefined) return resolved
        continue
      }
      return await this.awaitSettle(record)
    }
  }

  /** Run one task in this runtime's wallet lane (direct where the seam predates `withLock`). */
  private async withWalletLock<T>(task: () => Promise<T>): Promise<T> {
    const seam: any = (this.ctx as any).wallet
    if (seam !== null && seam !== undefined && typeof seam.withLock === 'function') {
      return await seam.withLock(this.wallet, task)
    }
    return await task()
  }

  /** Ledger plan plus, when needed, the broadcast itself. Runs inside the wallet lane. */
  private async planAndBroadcast(tokenUri: string): Promise<
    | { settled: { agentId: string; txHash: `0x${string}`; tokenUri: string } }
    | { settled: undefined; record: AttemptRecord; fresh: boolean }
  > {
    const prior = this.attempts.get(`uri:${tokenUri}`)
    if (prior !== undefined && prior.state === 'mined' && prior.agentId !== undefined && prior.txHash !== undefined) {
      return { settled: { agentId: prior.agentId, txHash: prior.txHash, tokenUri: prior.tokenUri } }
    }
    if (prior !== undefined && prior.state === 'broadcast' && prior.txHash !== undefined) {
      return { settled: undefined, record: prior, fresh: false }
    }
    // No prior, reverted, or provably dropped (txHash cleared): broadcast.
    // The prior object is reused so card-path metadata (pieceCid) survives.
    const record = await this.broadcastRegister(tokenUri, prior)
    return { settled: undefined, record, fresh: true }
  }

  /**
   * Register the `erc8004_register` read-back hook once the guard is
   * present. Lazy (called from every write path) so registration never
   * depends on plugin mount order; a no-op while unguarded, idempotent
   * once registered.
   */
  hook(): void {
    if (this.hookDisposer !== undefined) return
    const guard = this.ctx.reflect.get('exactlyOnce') as
      | { registerCheck?: (name: string, fn: (check: CheckContext) => Promise<CheckDecision>) => () => void }
      | undefined
    if (guard === null || guard === undefined || typeof guard.registerCheck !== 'function') return
    this.hookDisposer = guard.registerCheck('erc8004_register', check => this.checkRegister(check.args))
  }

  /** Retire the read-back hook (plugin disposal). */
  unhook(): void {
    try {
      this.hookDisposer?.()
    } catch {}
    this.hookDisposer = undefined
  }

  /**
   * Read-back hook for `erc8004_register` repeats after ambiguous
   * outcomes. A direct `tokenUri` retry resolves by attempt record; a
   * build-path retry rebuilds the deterministic card (pure plus one
   * address read — no storage spend) and resolves by card hash.
   * @param input - the retried tool arguments.
   * @returns replay when the registration is known-mined, proceed when it
   *   provably never committed, unknown otherwise.
   */
  async checkRegister(input: unknown): Promise<CheckDecision> {
    this.hook()
    const args = (input ?? {}) as {
      tokenUri?: unknown; name?: unknown; description?: unknown; mcpEndpoint?: unknown; image?: unknown; filename?: unknown
    }
    if (typeof args.tokenUri === 'string' && args.tokenUri !== '') {
      return await this.checkTokenUri(args.tokenUri)
    }
    try {
      const walletSeam: any = (this.ctx as any).wallet
      const owner: string = await walletSeam.address(this.wallet)
      const overrides: Record<string, unknown> = {}
      if (typeof args.name === 'string') overrides['name'] = args.name
      if (typeof args.description === 'string') overrides['description'] = args.description
      if (typeof args.mcpEndpoint === 'string') overrides['mcpEndpoint'] = args.mcpEndpoint
      if (typeof args.image === 'string') overrides['image'] = args.image
      const card = this.buildCard(owner, overrides as never)
      const filename = typeof args.filename === 'string' ? args.filename : 'agent-card.json'
      const record = this.attempts.get(cardKeyFor(card, filename))
      if (record === undefined) return { kind: 'unknown' }
      return await this.checkRecord(record)
    } catch {
      return { kind: 'unknown' }
    }
  }

  /** Resolve one direct-`tokenUri` attempt to a hook verdict. */
  private async checkTokenUri(tokenUri: string): Promise<CheckDecision> {
    const record = this.attempts.get(`uri:${tokenUri}`)
    if (record === undefined) return { kind: 'unknown' }
    return await this.checkRecord(record)
  }

  /** Resolve one attempt record to a hook verdict. */
  private async checkRecord(record: AttemptRecord): Promise<CheckDecision> {
    if (record.state === 'mined' && record.agentId !== undefined && record.txHash !== undefined) {
      return {
        kind: 'replay',
        value: {
          agentId: record.agentId,
          tokenUri: record.tokenUri,
          txHash: record.txHash,
          cid: record.cid,
          ...(record.pieceCid !== undefined ? { pieceCid: record.pieceCid } : {}),
        },
      }
    }
    if (record.state === 'reverted' || record.txHash === undefined) return { kind: 'proceed' }
    try {
      const resolved = await this.resolveAttempt(record)
      if (resolved === undefined) return { kind: 'proceed' }
      return {
        kind: 'replay',
        value: {
          agentId: resolved.agentId,
          tokenUri: resolved.tokenUri,
          txHash: resolved.txHash,
          cid: record.cid,
          ...(record.pieceCid !== undefined ? { pieceCid: record.pieceCid } : {}),
        },
      }
    } catch {
      return { kind: 'unknown' }
    }
  }

  /**
   * Settle one prior attempt against chain state.
   * @param record - the recorded broadcast.
   * @returns the mined registration, or `undefined` when the broadcast is
   *   provably gone (dropped or reverted) and re-sending is safe. Throws
   *   when the chain cannot answer (pending or RPC failure): re-sending
   *   then would risk a duplicate.
   */
  private async resolveAttempt(record: AttemptRecord): Promise<{ agentId: string; txHash: `0x${string}`; tokenUri: string } | undefined> {
    if (record.state === 'mined' && record.agentId !== undefined && record.txHash !== undefined) {
      return { agentId: record.agentId, txHash: record.txHash, tokenUri: record.tokenUri }
    }
    if (record.state === 'reverted' || record.txHash === undefined) return undefined
    const be = await this.ensureBackend()
    const publicClient: any = await be.getPublicClient()
    let receipt: any = null
    try {
      receipt = await publicClient.getTransactionReceipt({ hash: record.txHash })
    } catch (error: unknown) {
      if (!isNotFoundMessage(error)) {
        throw new Error(`dsh-erc8004: cannot verify prior broadcast ${record.txHash} (${errorMessage(error)}) — retry later instead of re-sending`)
      }
      receipt = null
    }
    if (receipt === null || receipt === undefined) {
      // No receipt: dropped, or still mempool-pending? A pending tx must
      // never be re-sent under a fresh nonce.
      let pending: unknown = null
      try {
        pending = await publicClient.getTransaction({ hash: record.txHash })
      } catch {
        pending = null
      }
      if (pending !== null && pending !== undefined) {
        throw new Error(`dsh-erc8004: prior broadcast ${record.txHash} is still pending — wait for it instead of re-sending`)
      }
      // Provably nothing in flight: clear the hash so the next plan
      // re-broadcasts instead of resolving this record again.
      record.txHash = undefined
      return undefined
    }
    if (receipt.status !== 'success') {
      record.state = 'reverted'
      return undefined
    }
    const agentId = record.agentId ?? parseAgentId(receipt)
    record.agentId = agentId
    record.state = 'mined'
    return { agentId, txHash: record.txHash, tokenUri: record.tokenUri }
  }

  /**
   * Fetch-nonce → sign → send for one registration, recorded before
   * returning. Runs inside the wallet lane; the receipt wait in
   * {@link awaitSettle} runs outside it.
   */
  private async broadcastRegister(tokenUri: string, prior: AttemptRecord | undefined): Promise<AttemptRecord> {
    const walletSeam: any = (this.ctx as any).wallet
    const treasury: any = (() => {
      try { return (this.ctx as any).get?.('treasury') } catch {}
      try { return (this.ctx as any).treasury } catch { return undefined }
    })()
    if (!walletSeam?.address || typeof walletSeam.signTransaction !== 'function') {
      throw new Error('dsh-erc8004: ctx.wallet not mounted or missing signTransaction')
    }
    const owner: string = await walletSeam.address(this.wallet)

    // Treasury pre-check (if mounted) — authorize estimated gas cost, fail fast on DEPLETED
    const ESTIMATED_GAS_COST_USDC = 2_000 // ~$0.002 per register; treasury is µUSD, so 2000
    if (treasury?.authorize) {
      try {
        const decision = treasury.authorize('storage', ESTIMATED_GAS_COST_USDC)
        if (decision && decision.authorized === false) {
          throw new Error(`treasury blocked register: ${decision.reason ?? decision.code ?? 'insufficient funds'} — inspect treasury status/budget before retrying`)
        }
      } catch (e) {
        if ((e as Error).message.includes('treasury blocked')) throw e
        // Non-fatal: treasury read should not block registration if it throws for other reasons
      }
    }

    const be = await this.ensureBackend()
    const publicClient: any = await be.getPublicClient()
    const { encodeFunctionData, serializeTransaction } = await import('viem')

    const data = encodeFunctionData({
      abi: ERC8004_ABI,
      functionName: 'register',
      args: [tokenUri],
    })

    // Prepare EIP-1559 transaction request (nonce, gas, fee caps) via publicClient
    let hash: `0x${string}`
    try {
      const nonce = await publicClient.getTransactionCount({ address: owner as `0x${string}` })
      const gas = await publicClient.estimateGas({ account: owner as `0x${string}`, to: this._identityRegistry, data }).catch(() => 200_000n)
      const MIN_PRIORITY_FEE = 100_000_000n // 0.1 gwei floor so post-merge blocks include promptly
      let maxFeePerGas: bigint | undefined
      let maxPriorityFeePerGas: bigint | undefined
      if (typeof publicClient.estimateFeesPerGas === 'function') {
        try {
          const fees = await publicClient.estimateFeesPerGas()
          if (typeof fees?.maxFeePerGas === 'bigint') {
            const tip = typeof fees.maxPriorityFeePerGas === 'bigint' && fees.maxPriorityFeePerGas > MIN_PRIORITY_FEE
              ? fees.maxPriorityFeePerGas
              : MIN_PRIORITY_FEE
            maxPriorityFeePerGas = tip
            maxFeePerGas = fees.maxFeePerGas > tip ? fees.maxFeePerGas : fees.maxFeePerGas + tip
          }
        } catch {}
      }
      if (maxFeePerGas === undefined || maxPriorityFeePerGas === undefined) {
        try {
          const base = await publicClient.getGasPrice()
          const tip = typeof publicClient.estimateMaxPriorityFeePerGas === 'function'
            ? await publicClient.estimateMaxPriorityFeePerGas().catch(() => MIN_PRIORITY_FEE)
            : MIN_PRIORITY_FEE
          maxPriorityFeePerGas = tip > MIN_PRIORITY_FEE ? tip : MIN_PRIORITY_FEE
          maxFeePerGas = base * 2n + maxPriorityFeePerGas
        } catch {
          maxPriorityFeePerGas = MIN_PRIORITY_FEE
          maxFeePerGas = 2_000_000_000n // 2 gwei conservative fallback when RPC fee queries fail
        }
      }

      const tx = {
        to: this._identityRegistry as `0x${string}`,
        data,
        nonce,
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
        chainId: this._chainId,
        type: 'eip1559' as const,
      }

      const serializedUnsigned = serializeTransaction(tx as any)
      const { signature } = await walletSeam.signTransaction(this.wallet, serializedUnsigned)
      const signedRaw = await assembleSignedTransaction(tx, signature as string)
      // wallet returns signed transaction hex (or OWS RSV assembled above) — send via publicClient
      hash = await publicClient.sendRawTransaction({ serializedTransaction: signedRaw })
    } catch (error) {
      throw classifyErc8004Error(
        'register',
        { chainId: this._chainId, identityRegistry: this._identityRegistry, owner },
        error,
      )
    }

    const key = `uri:${tokenUri}`
    let record = prior ?? this.attempts.get(key)
    if (record === undefined) {
      record = { tokenUri, cid: cidFromTokenUri(tokenUri), txHash: undefined, agentId: undefined, pieceCid: undefined, state: 'broadcast' }
      this.attempts.set(key, record)
    }
    record.txHash = hash
    record.agentId = undefined
    record.state = 'broadcast'
    return record
  }

  /**
   * Wait for one broadcast's receipt (bounded), then settle the record,
   * record the treasury expense, and emit `erc8004/registered`. Runs
   * outside the wallet lane; concurrent settlers for one hash share a
   * single wait. A timeout throws but leaves the broadcast — and the
   * still-pending wait — as read-back evidence for the retry.
   */
  private async awaitSettle(record: AttemptRecord): Promise<{ agentId: string; txHash: `0x${string}`; tokenUri: string }> {
    const hash = record.txHash
    if (hash === undefined) throw new Error('dsh-erc8004: cannot settle a broadcast without a txHash')
    const treasury: any = (() => {
      try { return (this.ctx as any).get?.('treasury') } catch {}
      try { return (this.ctx as any).treasury } catch { return undefined }
    })()
    const be = await this.ensureBackend()
    const publicClient: any = await be.getPublicClient()
    const existing = this.receipts.get(hash)
    const wait: Promise<any> = existing ?? publicClient.waitForTransactionReceipt({ hash })
    if (existing === undefined) {
      this.receipts.set(hash, wait)
      const release = (): void => { if (this.receipts.get(hash) === wait) this.receipts.delete(hash) }
      wait.then(release, release)
    }
    let receipt: any
    try {
      receipt = await withTimeout(
        wait,
        internals.receiptTimeoutMs,
        () => new Error(`dsh-erc8004: no receipt for ${hash} after ${internals.receiptTimeoutMs}ms — the registration may have committed; retry and the attempt ledger resolves it before any re-send`),
      )
    } catch (error: unknown) {
      // Our budget ran out, not the chain's: unregister so the retry
      // settles this broadcast against chain state (resolveAttempt) instead
      // of attaching to a wait that may never resolve (dropped tx). The
      // wait itself keeps polling; a late receipt still settles whoever
      // holds it, and the record keeps the hash either way.
      if (this.receipts.get(hash) === wait) this.receipts.delete(hash)
      throw error
    }
    if (receipt === null || receipt === undefined || receipt.status !== 'success') {
      record.state = 'reverted'
      throw new Error(`dsh-erc8004: registration transaction ${hash} reverted on-chain (no effect committed)`)
    }
    const agentId = record.agentId ?? parseAgentId(receipt)
    record.agentId = agentId
    record.state = 'mined'

    // Treasury post-commit: record expense if mounted (best-effort)
    const ESTIMATED_GAS_COST_USDC = 2_000 // ~$0.002 per register; treasury is µUSD, so 2000
    if (treasury?.recordExpense || treasury?.addExpense) {
      try {
        const recordExpense = treasury.recordExpense ?? treasury.addExpense
        await recordExpense.call(treasury, { category: 'storage', amountUsd: ESTIMATED_GAS_COST_USDC / 1_000_000, description: `erc8004 register ${record.tokenUri}` })
      } catch {}
    } else if (treasury?.emit) {
      // Fallback: at least emit for policy visibility
      try { treasury.emit?.('expense', { category: 'storage', amount: ESTIMATED_GAS_COST_USDC }) } catch {}
    }

    const walletSeam: any = (this.ctx as any).wallet
    const owner: string = await walletSeam.address(this.wallet)
    this.ctx.emit('erc8004/registered', { agentId, tokenUri: record.tokenUri, txHash: hash, owner } satisfies Erc8004RegisteredEvent)
    return { agentId, txHash: hash, tokenUri: record.tokenUri }
  }

  /** Full flow: build card → store on Filecoin (via synapse) → register on Ethereum Sepolia (via wallet). */
  async registerAgent(overrides?: Partial<AgentCard> & { mcpEndpoint?: string | undefined; filename?: string | undefined }): Promise<{ card: AgentCard; cid: string; tokenUri: string; agentId: string; txHash: `0x${string}`; pieceCid?: string | undefined }> {
    this.hook()
    const walletSeam: any = (this.ctx as any).wallet
    if (!walletSeam?.address) throw new Error('dsh-erc8004: ctx.wallet not mounted')
    const owner = await walletSeam.address(this.wallet)
    const card = this.buildCard(owner, overrides)
    const filename = overrides?.filename ?? 'agent-card.json'
    // Resume: the same card rebuilds byte-identically, so a prior attempt
    // settles here with no re-pin and no re-send when already mined.
    const cardKey = cardKeyFor(card, filename)
    const prior = this.attempts.get(cardKey)
    if (prior !== undefined) {
      const resumed = await this.resolveAttempt(prior)
      if (resumed !== undefined) {
        return {
          card,
          cid: prior.cid,
          tokenUri: prior.tokenUri,
          agentId: resumed.agentId,
          txHash: resumed.txHash,
          ...(prior.pieceCid !== undefined ? { pieceCid: prior.pieceCid } : {}),
        }
      }
      // Dropped or reverted: the card is already pinned, so re-register
      // the same tokenUri without storing again. register() re-plans in
      // the wallet lane (never nested: this path holds no lock).
      const resent = await this.register(prior.tokenUri)
      return {
        card,
        cid: prior.cid,
        tokenUri: prior.tokenUri,
        agentId: resent.agentId,
        txHash: resent.txHash,
        ...(prior.pieceCid !== undefined ? { pieceCid: prior.pieceCid } : {}),
      }
    }
    const { cid, tokenUri, pieceCid } = await this.storeCard(card, filename)
    let record = this.attempts.get(`uri:${tokenUri}`)
    if (record === undefined) {
      record = { tokenUri, cid, txHash: undefined, agentId: undefined, pieceCid, state: 'broadcast' }
      this.attempts.set(`uri:${tokenUri}`, record)
    } else if (pieceCid !== undefined) {
      record.pieceCid = pieceCid
    }
    this.attempts.set(cardKey, record)
    const { agentId, txHash } = await this.register(tokenUri)
    return { card, cid, tokenUri, agentId, txHash, pieceCid }
  }

  async tokenURI(agentId: string | bigint): Promise<string> {
    const be = await this.ensureBackend()
    return be.tokenURI(agentId)
  }

  async ownerOf(agentId: string | bigint): Promise<string> {
    const be = await this.ensureBackend()
    return be.ownerOf(agentId)
  }

  get config() {
    return {
      wallet: this.wallet,
      baseRpcUrl: this._baseRpcUrl,
      identityRegistry: this._identityRegistry,
      chainId: this._chainId,
    }
  }
}

const REGISTER_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    agentId: { type: 'string', required: true, description: 'ERC-721 tokenId (decimal string)' },
    tokenUri: { type: 'string', required: true, description: 'ipfs://<cid>/agent-card.json' },
    txHash: { type: 'string', required: true, description: 'Ethereum Sepolia registration tx hash' },
    cid: { type: 'string', required: true },
    pieceCid: { type: 'string', description: 'Filecoin piece CID when available' },
  },
} as const

const CARD_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    type: { type: 'string', required: true },
    name: { type: 'string', required: true },
    description: { type: 'string', required: true },
    image: { type: 'string' },
    endpoints: { type: 'array' },
    registrations: { type: 'array' },
    supportedTrust: { type: 'array' },
  },
} as const

/** Validate a caller-supplied `tokenUri` before spending gas on-chain. */
function validateTokenUri(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new Error('dsh-erc8004: tokenUri cannot be empty — pass "ipfs://<cid>/agent-card.json" or omit tokenUri to build and pin a card automatically')
  }
  if (!/^(ipfs|https?|ar|data):/i.test(trimmed)) {
    throw new Error(
      `dsh-erc8004: tokenUri must include a URI scheme such as "ipfs://<cid>/agent-card.json" or "https://..." (got ${JSON.stringify(raw)} — prefix a bare CID with "ipfs://")`,
    )
  }
  return trimmed
}

export function apply(ctx: Context, config: Config): void {
  const runtime = new Erc8004Runtime(ctx, config.wallet, {
    baseRpcUrl: config.baseRpcUrl,
    identityRegistry: config.identityRegistry as `0x${string}`,
    chainId: config.chainId,
    ...(config.agentName !== undefined ? { agentName: config.agentName } : {}),
    ...(config.agentDescription !== undefined ? { agentDescription: config.agentDescription } : {}),
    ...(config.mcpEndpoint !== undefined ? { mcpEndpoint: config.mcpEndpoint } : {}),
    ...(config.image !== undefined ? { image: config.image } : {}),
  } as any)
  ctx.provide('erc8004', runtime)

  // The read-back hook registers lazily from the runtime's write paths
  // (mount-order-proof: no dependence on when the guard mounts); this
  // effect only retires the hook when the plugin goes down.
  ctx.effect(() => () => runtime.unhook())

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'erc8004_build_card',
        description:
          'Preview an ERC-8004 registration-v1 agent card JSON for the configured agent wallet without pinning or spending gas. '
          + 'Pass optional name, description, mcpEndpoint, or image overrides (defaults come from config and live wallet address eip155:<chainId>:<address>). '
          + 'Returns the spec-compliant AgentCard JSON. '
          + 'Next: call erc8004_register with the same overrides to pin to Filecoin and mint the on-chain identity NFT.',
        parameters: {
          name: { type: 'string', description: 'Optional agent display name override (defaults to config agentName).' },
          description: { type: 'string', description: 'Optional agent description override.' },
          mcpEndpoint: { type: 'string', description: 'Optional MCP endpoint URL override.' },
          image: { type: 'string', description: 'Optional avatar/logo URL override.' },
        },
        output: {
          schema: CARD_SCHEMA as any,
          render: (_a: unknown, v: unknown) => {
            const card = v as AgentCard
            const walletEp = card.endpoints?.find(e => e.name === 'agentWallet')?.endpoint ?? `chain ${config.chainId}`
            return [
              { type: 'text', text: JSON.stringify(v, null, 2) },
              {
                type: 'text',
                text: `Preview only (not pinned or registered on-chain): "${card.name}" (${walletEp}). Next: call erc8004_register to pin to Filecoin and mint on registry ${config.identityRegistry}.`,
              },
            ]
          },
        },
        async execute(args: { name?: string | undefined; description?: string | undefined; mcpEndpoint?: string | undefined; image?: string | undefined }): Promise<any> {
          const walletSeam: any = (ctx as any).wallet
          if (typeof walletSeam?.address !== 'function') {
            throw new Error('dsh-erc8004: ctx.wallet is not mounted — load dsh-wallet before building an agent card')
          }
          if (args.mcpEndpoint !== undefined && args.mcpEndpoint.trim() === '') {
            throw new Error('dsh-erc8004: mcpEndpoint must be a non-empty URL when provided')
          }
          if (args.image !== undefined && args.image.trim() === '') {
            throw new Error('dsh-erc8004: image must be a non-empty URL when provided')
          }
          const owner = await walletSeam.address(config.wallet)
          return runtime.buildCard(owner, {
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.image !== undefined ? { image: args.image } : {}),
            ...(args.mcpEndpoint !== undefined ? { mcpEndpoint: args.mcpEndpoint.trim() } : {}),
          })
        },
        presentCall: () => ({ card: 'generic', title: 'Build ERC-8004 agent card', kind: 'read' }),
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'erc8004_register',
        description:
          'Register the agent on the ERC-8004 Identity Registry: builds the agent card, pins it to Filecoin (via ctx.synapse), and mints the on-chain identity NFT on chain ' + `${config.chainId}. `
          + 'Pass optional card overrides (name, description, mcpEndpoint, image, filename), OR pass an existing tokenUri (ipfs://<cid>/agent-card.json) to skip build+pin and register directly. '
          + 'Returns { agentId, tokenUri, txHash, cid, pieceCid? }; safe to retry after timeouts (the attempt ledger resolves prior broadcasts before re-sending). '
          + 'Next: verify registration on-chain with erc8004_token_uri or erc8004_owner_of; if gas/funds fail, check get_balances / wallet_info.',
        parameters: {
          tokenUri: { type: 'string', description: 'Optional existing URI (e.g. "ipfs://<cid>/agent-card.json") to register directly without building or pinning.' },
          name: { type: 'string', description: 'Optional agent display name override when building a new card.' },
          description: { type: 'string', description: 'Optional agent description override when building a new card.' },
          mcpEndpoint: { type: 'string', description: 'Optional MCP endpoint URL override when building a new card.' },
          image: { type: 'string', description: 'Optional avatar/logo URL override when building a new card.' },
          filename: { type: 'string', description: 'Optional card filename appended to ipfs://<cid>/ (default "agent-card.json").' },
        },
        output: {
          schema: REGISTER_RESULT_SCHEMA,
          render: (_a: unknown, v: unknown) => {
            const res = v as { agentId: string; tokenUri: string; txHash: string; cid: string; pieceCid?: string }
            const piece = res.pieceCid ? `, piece ${res.pieceCid}` : ''
            return [{
              type: 'text',
              text: `Agent ${res.agentId} registered on chain ${config.chainId} (${config.identityRegistry}): ${res.tokenUri} tx ${res.txHash} (CID ${res.cid}${piece})\nNext: verify on-chain with erc8004_token_uri or erc8004_owner_of (agentId "${res.agentId}").`,
            }]
          },
        },
        async execute(args: { tokenUri?: string | undefined; name?: string | undefined; description?: string | undefined; mcpEndpoint?: string | undefined; image?: string | undefined; filename?: string | undefined }): Promise<any> {
          if (args.tokenUri !== undefined) {
            const tokenUri = validateTokenUri(args.tokenUri)
            const { agentId, txHash } = await runtime.register(tokenUri)
            const cid = tokenUri.replace('ipfs://', '').split('/')[0] ?? ''
            return { agentId, tokenUri, txHash, cid }
          }
          const overrides: Record<string, unknown> = {}
          if (args.name !== undefined) overrides['name'] = args.name
          if (args.description !== undefined) overrides['description'] = args.description
          if (args.mcpEndpoint !== undefined) overrides['mcpEndpoint'] = args.mcpEndpoint
          if (args.image !== undefined) overrides['image'] = args.image
          if (args.filename !== undefined) overrides['filename'] = args.filename
          const res = await runtime.registerAgent(overrides as never)
          return { agentId: res.agentId, tokenUri: res.tokenUri, txHash: res.txHash, cid: res.cid, ...(res.pieceCid !== undefined ? { pieceCid: res.pieceCid } : {}) }
        },
        presentCall: args => ({ card: 'generic', title: args.tokenUri ? `Register ERC-8004 ${args.tokenUri}` : 'Register ERC-8004 agent (Filecoin Pin + Ethereum Sepolia)', kind: 'execute' }),
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'erc8004_token_uri',
        description:
          'Read the on-chain tokenURI for an ERC-8004 agentId (read-only, no gas). '
          + 'Pass agentId as a non-negative decimal string (e.g. "398", from erc8004_register — no "#" prefix). '
          + 'Returns the registered agent card URI (e.g. ipfs://<cid>/agent-card.json). '
          + 'Next: confirm ownership with erc8004_owner_of.',
        parameters: {
          agentId: { type: 'string', required: true, description: 'Non-negative decimal ERC-8004 tokenId string (e.g. "398", without "#").' },
        },
        output: {
          schema: { type: 'string' },
          render(a: unknown, v: string) {
            const id = (a as { agentId?: string } | undefined)?.agentId ?? '?'
            return [
              { type: 'text', text: v },
              { type: 'text', text: `ERC-8004 agent #${id} tokenURI on chain ${config.chainId}. Next: check owning wallet with erc8004_owner_of({ agentId: "${id}" }).` },
            ] as never
          },
        },
        async execute(args: { agentId: string }): Promise<string> {
          const parsed = parseAgentIdInput(args.agentId)
          return runtime.tokenURI(parsed.toString())
        },
        presentCall: args => ({ card: 'generic', title: `ERC-8004 tokenURI #${args.agentId}`, kind: 'read' }),
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'erc8004_owner_of',
        description:
          'Read the owning 0x wallet address for an ERC-8004 agentId on-chain (read-only, no gas). '
          + 'Pass agentId as a non-negative decimal string (e.g. "398", without "#"). '
          + 'Returns the 0x owner address. '
          + 'Next: inspect the registered card URI with erc8004_token_uri or compare against wallet_info.',
        parameters: {
          agentId: { type: 'string', required: true, description: 'Non-negative decimal ERC-8004 tokenId string (e.g. "398", without "#").' },
        },
        output: {
          schema: { type: 'string' },
          render(a: unknown, v: string) {
            const id = (a as { agentId?: string } | undefined)?.agentId ?? '?'
            return [
              { type: 'text', text: v },
              { type: 'text', text: `ERC-8004 agent #${id} owner on chain ${config.chainId} (${config.identityRegistry}). Next: read card URI with erc8004_token_uri({ agentId: "${id}" }).` },
            ] as never
          },
        },
        async execute(args: { agentId: string }): Promise<string> {
          const parsed = parseAgentIdInput(args.agentId)
          return runtime.ownerOf(parsed.toString())
        },
        presentCall: args => ({ card: 'generic', title: `ERC-8004 ownerOf #${args.agentId}`, kind: 'read' }),
      }),
    ),
  )
}
