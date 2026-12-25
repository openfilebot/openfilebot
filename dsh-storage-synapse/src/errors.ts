/**
 * Classified Synapse failures (dsh-arr `DownloadError` shape, haven-cli
 * upload classification): every store error carries a machine code, a
 * `permanent` flag ("retrying the same call cannot help"), and — for
 * provider faults — `providerFault`, meaning the failure is the storage
 * provider's, not the caller's: retrying elsewhere is legitimate, while an
 * ambiguous transport failure is not (the bytes may have committed).
 *
 * @module dsh-storage-synapse/errors
 */

/** Stable failure codes. Messages never contain secrets. */
export type SynapseErrorCode =
  | 'SYNAPSE_NOT_CONFIGURED'
  | 'SYNAPSE_INVALID_REQUEST'
  | 'SYNAPSE_NOT_FOUND'
  | 'SYNAPSE_PROVIDER_SELECTION'
  | 'SYNAPSE_PROVIDER_STORE'
  | 'SYNAPSE_TRANSPORT_UNKNOWN'
  | 'SYNAPSE_PAYMENT'
  | 'SYNAPSE_BACKEND_ERROR'

/** The classification of one failure: code + retry semantics. */
export interface SynapseErrorClass {
  readonly code: SynapseErrorCode
  /** True when retrying the same call cannot help (needs new inputs or funds). */
  readonly permanent: boolean
  /** Suggested wait before retrying, when known. */
  readonly retryAfterMs?: number | undefined
  /** True when the storage provider failed after accepting the work — the provider takes the blame, not the caller. */
  readonly providerFault?: boolean | undefined
}

/** A classified Synapse failure. `message` matches the underlying error verbatim. */
export class SynapseError extends Error {
  readonly code: SynapseErrorCode
  readonly permanent: boolean
  readonly retryAfterMs: number | undefined
  readonly providerFault: boolean

  constructor(message: string, cls: SynapseErrorClass, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'SynapseError'
    this.code = cls.code
    this.permanent = cls.permanent
    this.retryAfterMs = cls.retryAfterMs
    this.providerFault = cls.providerFault ?? false
  }
}

const PROVIDER_STORE_MARKERS = [
  'failed to commit',
  'failed to add pieces',
  'failed to add piece',
  'failed to create data set',
  'failed to create dataset',
  'cleanupdepositrequired',
  'data is stored but not onchain',
  'addpieces',
]

const TRANSPORT_UNKNOWN_MARKERS = [
  'timeout',
  'timed out',
  'econnreset',
  'econnrefused',
  'fetch failed',
  'socket',
  'network error',
  'aborted',
]

/** Walk an error + nested cause chain into one searchable string. */
function collectErrorText(error: unknown, depth = 0): string {
  if (error === null || error === undefined || depth > 10) return ''
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const rec = error as { message?: unknown; cause?: unknown }
    const msg = typeof rec.message === 'string' ? rec.message : ''
    return `${msg}\n${collectErrorText(rec.cause, depth + 1)}`
  }
  return String(error)
}

/**
 * Classify a Synapse/store failure before anyone acts on it:
 * - provider selection failed before anything committed → retryable with
 *   different selection inputs;
 * - the provider accepted bytes but failed the on-chain commit → the
 *   provider is at fault (`providerFault`), retry elsewhere;
 * - transport died mid-flight → outcome unknown (`SYNAPSE_TRANSPORT_UNKNOWN`):
 *   the piece may have committed, so probe before any resubmit, never
 *   blindly re-drive;
 * - payment/lockup shortfalls → permanent until funded.
 */
export function classifySynapseError(error: unknown): SynapseErrorClass {
  const errCode = typeof error === 'object' && error !== null
    ? (error as NodeJS.ErrnoException).code
    : undefined
  const text = collectErrorText(error).toLowerCase()
  if (
    text.includes('ctx.wallet not mounted')
    || text.includes('ctx.wallet lacks signdigest')
    || text.includes('rpcurl required')
    || text.includes('lacks download()')
    || text.includes('not yet wired for filecoin backend')
  ) {
    return { code: 'SYNAPSE_NOT_CONFIGURED', permanent: true }
  }
  if (
    errCode === 'ENOENT'
    || text.includes('enoent:')
    || text.includes('no such file or directory')
    || text.includes('local file not found')
    || text.includes('unknown pin id')
  ) {
    return { code: 'SYNAPSE_NOT_FOUND', permanent: true }
  }
  if (
    text.includes('provide exactly one')
    || text.includes('provide at most one')
    || text.includes('specify either targetdepositusdfc or targetrunwaydays')
    || text.includes('setup cannot be combined with')
    || text.includes('must be a non-negative')
    || text.includes('expected a non-negative decimal usdfc')
    || text.includes('is a directory, not a file')
  ) {
    return { code: 'SYNAPSE_INVALID_REQUEST', permanent: true }
  }
  if (text.includes('no endorsed provider available')) {
    return { code: 'SYNAPSE_PROVIDER_SELECTION', permanent: false, retryAfterMs: 1_000 }
  }
  if (
    text.includes('insufficientlockupfunds')
    || text.includes('insufficient usdfc')
    || text.includes('insufficient lockup')
    || text.includes('insufficient fil for gas')
    || text.includes('autofund is disabled')
    || text.includes('exceeds configured cap')
  ) {
    return { code: 'SYNAPSE_PAYMENT', permanent: true }
  }
  if (PROVIDER_STORE_MARKERS.some(marker => text.includes(marker))) {
    return { code: 'SYNAPSE_PROVIDER_STORE', permanent: false, providerFault: true, retryAfterMs: 1_000 }
  }
  if (/\b5\d\d\b/.test(text) || TRANSPORT_UNKNOWN_MARKERS.some(marker => text.includes(marker))) {
    return { code: 'SYNAPSE_TRANSPORT_UNKNOWN', permanent: false, retryAfterMs: 5_000 }
  }
  return { code: 'SYNAPSE_BACKEND_ERROR', permanent: false, retryAfterMs: 1_000 }
}

/** Wrap any thrown value as a {@link SynapseError}, preserving its message verbatim. */
export function toSynapseError(error: unknown): SynapseError {
  if (error instanceof SynapseError) return error
  const message = error instanceof Error ? error.message : String(error ?? 'dsh-storage-synapse: unknown error')
  return new SynapseError(message, classifySynapseError(error), { cause: error })
}
