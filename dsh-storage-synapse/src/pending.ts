/**
 * Durable pending-pin registry + host-wake watcher (the dsh-arr
 * `dsh-tool-download` pattern, adapted to pins):
 *
 * - Records persist in a JSON file (atomic tmp+rename, process-local write
 *   mutex), so a pin status poll after a restart still resolves — and an
 *   interrupted FBL store resumes from the leaf pieces checkpointed so far
 *   instead of re-uploading the leaves that already committed.
 * - Completion is host-driven where the agents seam is present: a watcher
 *   scans pending pins every 10s, probes each live (`findPiece` via
 *   `checkPin`), and wakes the owning session on terminal transitions —
 *   the model never polls in a loop. Records that completed while a
 *   session was away are re-injected on `agent/created` (6h window).
 * - Records are session-scoped: only the owning session may list or poll
 *   them; agentless records (no session) are visible to any caller.
 *
 * @module dsh-storage-synapse/pending
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { SynapseError } from './errors.ts'
import type { SynapseErrorCode } from './errors.ts'

/**
 * Pin lifecycle states. `pinned`/`failed` are terminal.
 * `pending_verification` = bytes committed (or commit outcome ambiguous)
 * but no provider has confirmed the piece live yet — parked for probing,
 * never blindly re-uploaded.
 */
export type PinState = 'storing' | 'pending_verification' | 'pinned' | 'failed'

/** Whether a state is terminal (`pinned`/`failed`). */
export function isTerminalPinState(state: PinState): boolean {
  return state === 'pinned' || state === 'failed'
}

/** One persisted pin record. */
export interface StoredPin {
  id: string
  /** Exactly-once content identity: `sha:<hex>` for path stores, `cid:<cid>` for cid pins. */
  contentKey: string
  state: PinState
  title: string
  createdAt: string
  updatedAt: string
  /** Root CID once stored (absent while an ambiguous store is unresolved). */
  cid?: string | undefined
  /** CommP piece CID carrying the root, once known. */
  pieceCid?: string | undefined
  /** SHA-256 hex of the stored content (path route). */
  sha256?: string | undefined
  /** Local source path (path route) — retained so an ambiguous store can be re-driven idempotently. */
  path?: string | undefined
  /** Owning session id; absent only on agentless submits (visible to any caller). */
  ownerSessionId?: string | undefined
  /** FBL progress checkpoint: leaf PieceCIDs committed so far, in order. */
  leafPieces?: string[] | undefined
  /** Total FBL leaves expected, when known. */
  leavesTotal?: number | undefined
  redundancy?: number | undefined
  error?: string | undefined
  code?: SynapseErrorCode | undefined
  permanent?: boolean | undefined
  /** Whether `synapse/pinned` has been emitted for this record (exactly-once audit). */
  emittedPinned?: boolean | undefined
}

/** One pending pin as returned to the model by `synapse_list_pins`. */
export interface PendingPin {
  id: string
  title: string
  state: 'storing' | 'pending_verification'
  cid?: string | undefined
  pieceCid?: string | undefined
  createdAt: string
  updatedAt: string
  ageMs: number
  error?: string | undefined
  code?: SynapseErrorCode | undefined
}

/** New opaque pin handle id (`pin_` + 12 hex). */
export function newPinId(): string {
  return `pin_${randomBytes(6).toString('hex')}`
}

/** Content key for a path store. */
export function shaContentKey(sha256Hex: string): string {
  return `sha:${sha256Hex}`
}

/** Content key for a cid pin. */
export function cidContentKey(cid: string): string {
  return `cid:${cid}`
}

const STORE_VERSION = 1

interface StoreFile {
  version: number
  records: Record<string, StoredPin>
}

/**
 * JSON-file pin record store with a process-local write mutex. With no
 * file path the store is memory-only (still fully functional in-process;
 * durability across restarts is the only thing lost).
 */
export class PinStore {
  private mutex: Promise<void> = Promise.resolve()
  private readonly memory: Record<string, StoredPin> = {}

  constructor(private readonly file?: string) {}

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(work)
    this.mutex = run.then(() => undefined, () => undefined)
    return run
  }

  private async load(): Promise<StoreFile> {
    if (!this.file) return { version: STORE_VERSION, records: this.memory }
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoreFile>
      if (parsed.version !== STORE_VERSION || typeof parsed.records !== 'object' || parsed.records === null) {
        return { version: STORE_VERSION, records: {} }
      }
      return { version: STORE_VERSION, records: parsed.records as Record<string, StoredPin> }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: STORE_VERSION, records: {} }
      throw new SynapseError(`dsh-storage-synapse: cannot read pin store: ${String(error)}`, { code: 'SYNAPSE_BACKEND_ERROR', permanent: false }, { cause: error })
    }
  }

  private async save(store: StoreFile): Promise<void> {
    if (!this.file) return
    await fs.mkdir(dirname(this.file), { recursive: true })
    const tmp = join(dirname(this.file), `.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`)
    await fs.writeFile(tmp, JSON.stringify(store))
    await fs.rename(tmp, this.file)
  }

  /** Insert or replace a record. */
  async put(record: StoredPin): Promise<void> {
    await this.withLock(async () => {
      const store = await this.load()
      store.records[record.id] = record
      await this.save(store)
    })
  }

  /** Fetch a record by handle id. */
  async get(id: string): Promise<StoredPin | undefined> {
    return (await this.load()).records[id]
  }

  /**
   * Fetch the live record for one content key: a non-terminal record when
   * one exists, else the newest pinned one. Failed records never match —
   * a resubmit after one starts fresh.
   */
  async findByContentKey(key: string): Promise<StoredPin | undefined> {
    let pinned: StoredPin | undefined
    for (const record of Object.values((await this.load()).records)) {
      if (record.contentKey !== key) continue
      if (record.state === 'pinned') {
        if (!pinned || record.updatedAt > pinned.updatedAt) pinned = record
        continue
      }
      if (record.state === 'failed') continue
      return record
    }
    return pinned
  }

  /** Fetch the newest record (any state) for one content key. */
  async findLatestByContentKey(key: string): Promise<StoredPin | undefined> {
    let latest: StoredPin | undefined
    for (const record of Object.values((await this.load()).records)) {
      if (record.contentKey !== key) continue
      if (!latest || record.updatedAt > latest.updatedAt) latest = record
    }
    return latest
  }

  /** Fetch a record by root CID (newest first match). */
  async findByCid(cid: string): Promise<StoredPin | undefined> {
    let found: StoredPin | undefined
    for (const record of Object.values((await this.load()).records)) {
      if (record.cid !== cid) continue
      if (!found || record.updatedAt > found.updatedAt) found = record
    }
    return found
  }

  /** Every record (diagnostics/watcher). */
  async all(): Promise<StoredPin[]> {
    return Object.values((await this.load()).records)
  }

  /**
   * Pending (non-terminal) records, newest-first by `createdAt`.
   * Session-scoped like dsh-arr: a defined session sees its own records
   * plus legacy/agentless records without an owner; `undefined`
   * (host-side caller, e.g. the watcher) sees all.
   */
  async pending(sessionId?: string): Promise<StoredPin[]> {
    const pending = Object.values((await this.load()).records).filter(record => {
      if (isTerminalPinState(record.state)) return false
      if (sessionId === undefined) return true
      if (record.ownerSessionId === undefined) return true
      return record.ownerSessionId === sessionId
    })
    pending.sort((a, b) => {
      const at = Date.parse(a.createdAt)
      const bt = Date.parse(b.createdAt)
      const ad = Number.isNaN(at) ? 0 : at
      const bd = Number.isNaN(bt) ? 0 : bt
      if (bd !== ad) return bd - ad
      return b.id.localeCompare(a.id)
    })
    return pending
  }

  /**
   * Terminal records for one session with `updatedAt` inside the window
   * (host-side resume recovery). Newest first. `sessionId === undefined`
   * lists all sessions.
   */
  async recentTerminal(sessionId: string | undefined, windowMs: number, now: number = Date.now()): Promise<StoredPin[]> {
    const cutoff = now - Math.max(0, windowMs)
    const terminal = Object.values((await this.load()).records).filter(record => {
      if (!isTerminalPinState(record.state)) return false
      if (sessionId !== undefined && record.ownerSessionId !== undefined && record.ownerSessionId !== sessionId) return false
      const updated = Date.parse(record.updatedAt)
      if (!Number.isFinite(updated) || updated < cutoff) return false
      return true
    })
    terminal.sort((a, b) => {
      const at = Date.parse(a.updatedAt)
      const bt = Date.parse(b.updatedAt)
      const ad = Number.isNaN(at) ? 0 : at
      const bd = Number.isNaN(bt) ? 0 : bt
      if (bd !== ad) return bd - ad
      return b.id.localeCompare(a.id)
    })
    return terminal
  }

  /** Whether a record's owner permits the caller session (agentless records: open). */
  static ownerPermits(record: StoredPin, sessionId?: string): boolean {
    if (sessionId === undefined) return true
    if (record.ownerSessionId === undefined) return true
    return record.ownerSessionId === sessionId
  }
}

/** Wake one owning session with a completion notice. */
export type WakeAgent = (sessionId: string, text: string) => void | Promise<void>

/** The watcher-facing slice of the pin service (probe-and-finalize per record). */
export interface PinWatcherService {
  listAllPending(): Promise<StoredPin[]>
  /** Probe one record live; finalize to `pinned` when verified. */
  refresh(id: string): Promise<StoredPin>
  recentTerminalForSession(sessionId: string, windowMs: number, now: number): Promise<StoredPin[]>
}

/** Default window for resume recovery (6h). */
export const RECENT_TERMINAL_WINDOW_MS = 6 * 60 * 60 * 1000

/** Options for {@link PendingPinWatcher}. */
export interface PendingPinWatcherOptions {
  /** Scan interval in ms. Defaults to 60_000. */
  pollMs?: number
  /** Resume window: how far back a re-created session still gets its completed pins (ms). Defaults to 6h. */
  recentWindowMs?: number
  /** Delivery-failure reset: dedup window for already-woken handles. Defaults to 24h. */
  dedupMs?: number
  /** Now (tests pin this; production uses `Date.now`). */
  now?: () => number
  /** Timer seam (tests inject a manual clock). */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/** Model-facing wake text for one terminal transition. */
export function pinWakeText(record: StoredPin): string {
  if (record.state === 'pinned') {
    return `Your background Synapse pin "${record.title}" (id ${record.id}) is now verified live${record.pieceCid ? ` (piece ${record.pieceCid})` : ''}${record.cid ? `, cid ${record.cid}` : ''}. Poll synapse_pin_status with id "${record.id}" for details.`
  }
  const why = record.error ?? 'pin failed'
  const codeTag = record.code !== undefined ? ` [${record.code}]` : ''
  const next = record.code === 'SYNAPSE_PAYMENT'
    ? 'Check synapse_payment_status and top up with synapse_fund before calling synapse_pin again.'
    : `Poll synapse_pin_status with id "${record.id}" for details, or re-submit with synapse_pin.`
  return `Your background Synapse pin "${record.title}" (id ${record.id}) failed${codeTag}: ${why}. ${next}`
}

/**
 * Polls all pending pins and wakes owners on terminal transitions.
 * Tick is single-flight: overlapping scans coalesce. Pull (status/list
 * tools) never depends on the watcher.
 */
export class PendingPinWatcher {
  private timer: unknown
  private ticking = false
  private stopped = false
  private readonly pollMs: number
  private readonly recentWindowMs: number
  private readonly dedupMs: number
  private readonly nowFn: () => number
  private readonly setTimerFn: (fn: () => void, ms: number) => unknown
  private readonly clearTimerFn: (handle: unknown) => void
  /** Handle ids already woken (value: wake time); pruned past dedupMs. */
  private readonly woken = new Map<string, number>()

  constructor(
    private readonly service: PinWatcherService,
    private readonly wake: WakeAgent,
    options: PendingPinWatcherOptions = {},
  ) {
    this.pollMs = options.pollMs ?? 60_000
    this.recentWindowMs = options.recentWindowMs ?? RECENT_TERMINAL_WINDOW_MS
    this.dedupMs = options.dedupMs ?? 24 * 60 * 60 * 1000
    this.nowFn = options.now ?? Date.now
    this.setTimerFn = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    this.clearTimerFn = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /** Start periodic scans. Idempotent. */
  start(): void {
    if (this.timer !== undefined) return
    const schedule = (): void => {
      this.timer = this.setTimerFn(() => {
        this.timer = undefined
        void this.tick().finally(() => {
          if (this.timer === undefined && this.stopped === false) schedule()
        })
      }, this.pollMs)
    }
    this.stopped = false
    schedule()
  }

  /** Stop periodic scans. */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      this.clearTimerFn(this.timer)
      this.timer = undefined
    }
  }

  /** One scan: refresh every pending record, wake owners on terminal transitions. */
  async tick(): Promise<string[]> {
    if (this.ticking) return []
    this.ticking = true
    const wokenNow: string[] = []
    try {
      const pending = await this.service.listAllPending().catch(() => [] as StoredPin[])
      for (const record of pending) {
        if (record.ownerSessionId === undefined) continue
        let fresh: StoredPin
        try {
          fresh = await this.service.refresh(record.id)
        } catch {
          continue
        }
        if (!isTerminalPinState(fresh.state)) continue
        if (this.woken.has(record.id)) continue
        this.woken.set(record.id, this.nowFn())
        await this.wake(record.ownerSessionId, pinWakeText(fresh))
        wokenNow.push(record.id)
      }
      const cutoff = this.nowFn() - this.dedupMs
      for (const [id, at] of this.woken) {
        if (at < cutoff) this.woken.delete(id)
      }
      return wokenNow
    } finally {
      this.ticking = false
    }
  }

  /**
   * Resume recovery: wake one session with every pin that reached a
   * terminal state while it was away (window-bounded, deduped). Called on
   * `agent/created` so a re-created session re-discovers its results
   * without the handles and without the model choosing to look.
   */
  async wakeRecentTerminals(sessionId: string): Promise<string[]> {
    const now = this.nowFn()
    const recent = await this.service.recentTerminalForSession(sessionId, this.recentWindowMs, now).catch(() => [] as StoredPin[])
    const wokenNow: string[] = []
    for (const record of recent) {
      if (this.woken.has(record.id)) continue
      let fresh: StoredPin
      try {
        fresh = await this.service.refresh(record.id)
      } catch {
        continue
      }
      if (!isTerminalPinState(fresh.state)) continue
      this.woken.set(record.id, now)
      await this.wake(sessionId, pinWakeText(fresh))
      wokenNow.push(record.id)
    }
    return wokenNow
  }

  /** Diagnostic view of the dedup set (tests). */
  wokenIds(): string[] {
    return [...this.woken.keys()]
  }
}
