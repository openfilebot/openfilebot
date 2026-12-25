import { describe, expect, it } from 'vitest'
import { evaluateHealth, formatDuration, formatRelativeAge } from '../src/health.ts'
import { EMPTY_LIVE } from '../src/snapshot.ts'

describe('observatory /health evaluation', () => {
  it('returns 200 when live state is fresh and all monitored daemons are running', () => {
    const now = 1_700_000_000_000
    const report = evaluateHealth(
      {
        ...EMPTY_LIVE,
        ts: now - 5_000,
        status: [
          { program: 'prowlarr', state: 'RUNNING' },
          { program: 'qbittorrent', state: 'RUNNING' },
        ],
        xmtp: null,
      },
      now,
    )
    expect(report.ok).toBe(true)
    expect(report.httpStatus).toBe(200)
    expect(report.stale).toBe(false)
    expect(report.failing).toEqual([])
    expect(report.ageText).toBe('5s ago')
    expect(report.summary).toContain('Healthy')
    expect(report.summary).toContain('2 daemons running')
    expect('xmtp' in report).toBe(false)
  })

  it('returns 503 when live state is missing or stale', () => {
    const now = 1_700_000_000_000
    const missing = evaluateHealth({ ...EMPTY_LIVE, ts: 0 }, now)
    expect(missing.ok).toBe(false)
    expect(missing.httpStatus).toBe(503)
    expect(missing.stale).toBe(true)
    expect(missing.ageText).toBe('never')
    expect(missing.summary).toContain('Waiting for first live snapshot')

    const stale = evaluateHealth({ ...EMPTY_LIVE, ts: now - 120_000 }, now, 90_000)
    expect(stale.ok).toBe(false)
    expect(stale.httpStatus).toBe(503)
    expect(stale.stale).toBe(true)
    expect(stale.ageText).toBe('2m ago')
    expect(stale.summary).toContain('Stale live snapshot')
    expect(stale.summary).toContain('1m 30s')
  })

  it('returns 503 with failing component names when a daemon is DOWN', () => {
    const now = 1_700_000_000_000
    const report = evaluateHealth(
      {
        ...EMPTY_LIVE,
        ts: now - 1_000,
        status: [
          { program: 'prowlarr', state: 'DOWN' },
          { program: 'qbittorrent', state: 'RUNNING' },
        ],
      },
      now,
    )
    expect(report.ok).toBe(false)
    expect(report.httpStatus).toBe(503)
    expect(report.failing).toEqual(['prowlarr'])
    expect(report.summary).toContain('Degraded')
    expect(report.summary).toContain('prowlarr')
  })

  it('does not treat absent XMTP as failing, but flags explicit XMTP error state', () => {
    const now = 1_700_000_000_000
    const okAbsent = evaluateHealth({ ...EMPTY_LIVE, ts: now - 1_000, xmtp: null }, now)
    expect(okAbsent.ok).toBe(true)
    expect(okAbsent.failing).toEqual([])

    const badXmtp = evaluateHealth({ ...EMPTY_LIVE, ts: now - 1_000, xmtp: { status: 'error', reason: 'timeout' } }, now)
    expect(badXmtp.ok).toBe(false)
    expect(badXmtp.httpStatus).toBe(503)
    expect(badXmtp.failing).toEqual(['xmtp'])
  })

  it('formats durations, relative ages, and probe warning summaries clearly', () => {
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(90_000)).toBe('1m 30s')
    expect(formatDuration(3_660_000)).toBe('1h 1m')
    expect(formatDuration(90_000_000)).toBe('1d 1h')
    expect(formatRelativeAge(null)).toBe('never')
    expect(formatRelativeAge(500)).toBe('just now')
    expect(formatRelativeAge(12_000)).toBe('12s ago')

    const now = 1_700_000_000_000
    const withWarn = evaluateHealth(
      {
        ...EMPTY_LIVE,
        ts: now - 3_000,
        status: [{ program: 'prowlarr', state: 'RUNNING' }],
        probeErrors: [{ source: 'supervisorctl', message: 'ENOENT' }],
      },
      now,
    )
    expect(withWarn.ok).toBe(true)
    expect(withWarn.summary).toContain('1 probe warning')
  })
})
