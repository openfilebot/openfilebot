import type { LiveFile, ProbeError } from './snapshot.ts'

export const DEFAULT_STALE_MS = 90_000

const FAILING_STATE = /down|fatal|stop|exit|backoff|fail|error/i

export interface HealthReport {
  ok: boolean
  httpStatus: 200 | 503
  stale: boolean
  ageMs: number | null
  ageText: string
  summary: string
  failing: string[]
  probeErrors: ProbeError[]
  status: LiveFile['status']
  domains: string[]
  xmtp?: LiveFile['xmtp']
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const days = Math.floor(totalSec / 86_400)
  const hours = Math.floor((totalSec % 86_400) / 3_600)
  const minutes = Math.floor((totalSec % 3_600) / 60)
  const seconds = totalSec % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

export function formatRelativeAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs)) return 'never'
  if (ageMs < 1_000) return 'just now'
  return `${formatDuration(ageMs)} ago`
}

export function evaluateHealth(live: LiveFile, now = Date.now(), maxStaleMs = DEFAULT_STALE_MS): HealthReport {
  const hasTs = typeof live.ts === 'number' && live.ts > 0
  const ageMs = hasTs ? Math.max(0, now - live.ts) : null
  const stale = !hasTs || (ageMs !== null && ageMs > maxStaleMs)
  const ageText = formatRelativeAge(ageMs)

  const statusRows = live.status ?? []
  const probeErrors = live.probeErrors ?? []
  const failing: string[] = []
  for (const row of statusRows) {
    if (FAILING_STATE.test(String(row.state ?? ''))) {
      failing.push(row.program)
    }
  }
  if (live.xmtp && FAILING_STATE.test(String(live.xmtp.status ?? ''))) {
    failing.push('xmtp')
  }

  const ok = !stale && failing.length === 0
  let summary: string
  if (!hasTs) {
    summary = 'Waiting for first live snapshot (no heartbeat recorded yet)'
  } else if (stale && failing.length > 0) {
    summary = `Stale (${ageText}, threshold ${formatDuration(maxStaleMs)}) · failing: ${failing.join(', ')}`
  } else if (stale) {
    summary = `Stale live snapshot (last heartbeat ${ageText}, threshold ${formatDuration(maxStaleMs)})`
  } else if (failing.length > 0) {
    summary = `Degraded · failing: ${failing.join(', ')} · updated ${ageText}`
  } else {
    const daemonPart = statusRows.length > 0
      ? `${statusRows.length} daemon${statusRows.length === 1 ? '' : 's'} running`
      : 'collector active'
    const warnPart = probeErrors.length > 0
      ? ` · ${probeErrors.length} probe warning${probeErrors.length === 1 ? '' : 's'}`
      : ''
    summary = `Healthy · ${daemonPart}${warnPart} · updated ${ageText}`
  }

  const report: HealthReport = {
    ok,
    httpStatus: ok ? 200 : 503,
    stale,
    ageMs,
    ageText,
    summary,
    failing,
    probeErrors,
    status: statusRows,
    domains: (live.fleet ?? []).map(f => f.domain),
  }
  if (live.xmtp) {
    report.xmtp = live.xmtp
  }
  return report
}
