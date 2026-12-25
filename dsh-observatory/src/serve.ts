import { createServer, type Server } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_STALE_MS, evaluateHealth } from './health.ts'
import { buildSnapshot, EMPTY_LIVE } from './snapshot.ts'
import { ObservatoryStore } from './store.ts'
import { page } from './ui.ts'

export interface ObservatoryServerOptions {
  dir?: string
  maxStaleMs?: number
}

export function formatServeHelp(): string {
  return [
    'OpenFileBot Observatory — read-only, redacted fleet dashboard HTTP server',
    '',
    'Usage:',
    '  node lib/serve.js [--help]',
    '',
    'Environment variables:',
    '  OBSERVATORY_DIR        Directory containing live.json, events.jsonl, and domains/ (default: /data/observatory)',
    '  DASHBOARD_HOST         Bind address (default: 0.0.0.0)',
    '  DASHBOARD_PORT         HTTP listen port, 0..65535 (default: 8787)',
    `  OBSERVATORY_STALE_MS   Heartbeat staleness threshold in ms for /health (default: ${DEFAULT_STALE_MS})`,
    '',
    'Endpoints:',
    '  GET /           Read-only dashboard UI (HTML)',
    '  GET /snapshot   Redacted fleet snapshot JSON (?since=24h|7d|30d&domain=<slug>&token=<addr|cid>)',
    '  GET /health     Health summary JSON (200 healthy, 503 stale or degraded)',
  ].join('\n')
}

export function createObservatoryServer(options: ObservatoryServerOptions = {}): Server {
  const dir = options.dir ?? process.env['OBSERVATORY_DIR'] ?? '/data/observatory'
  const rawStale = options.maxStaleMs ?? Number(process.env['OBSERVATORY_STALE_MS'] ?? DEFAULT_STALE_MS)
  const staleLimit = Number.isFinite(rawStale) && rawStale > 0 ? rawStale : DEFAULT_STALE_MS
  const store = new ObservatoryStore(dir)

  return createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const headOnly = method === 'HEAD'
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('x-content-type-options', 'nosniff')

    if (method !== 'GET' && !headOnly) {
      res.statusCode = 405
      res.setHeader('allow', 'GET, HEAD')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: 'Method not allowed — Observatory is read-only (GET/HEAD only).' }))
      return
    }

    if (url.pathname === '/health') {
      const live = store.readFleetLive()
      const report = evaluateHealth(live, Date.now(), staleLimit)
      const { httpStatus, ...body } = report
      res.statusCode = httpStatus
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(headOnly ? undefined : JSON.stringify(body))
      return
    }

    if (url.pathname === '/snapshot') {
      const snap = buildSnapshot(store.readFleetLedger(), store.readFleetLive() ?? EMPTY_LIVE, {
        since: url.searchParams.get('since'),
        token: url.searchParams.get('token'),
        domain: url.searchParams.get('domain'),
      })
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(headOnly ? undefined : JSON.stringify(snap))
      return
    }

    if (url.pathname === '/favicon.ico') {
      res.statusCode = 204
      res.end()
      return
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-cache')
      res.end(headOnly ? undefined : page)
      return
    }

    res.statusCode = 404
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(headOnly ? undefined : JSON.stringify({
      error: `Not found: ${url.pathname}`,
      endpoints: ['/', '/snapshot', '/health'],
    }))
  })
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(formatServeHelp())
    process.exit(0)
  }
  const host = process.env['DASHBOARD_HOST'] ?? '0.0.0.0'
  const rawPort = process.env['DASHBOARD_PORT'] ?? '8787'
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`observatory: invalid DASHBOARD_PORT="${rawPort}" (expected integer 0..65535). Fix: set DASHBOARD_PORT=8787`)
    process.exit(2)
  }
  const server = createObservatoryServer()
  server.listen(port, host, () => {
    console.log(`dashboard listening on ${host}:${port} (endpoints: /, /snapshot, /health)`)
  })
}
