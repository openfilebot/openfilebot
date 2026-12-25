#!/usr/bin/env node
/**
 * haven-player: the one loopback HTTP process behind the media player card.
 *
 * It serves, on 127.0.0.1:PLAYER_PORT only:
 * - POST /mcp          MCP JSON-RPC (initialize, tools/list, tools/call,
 *                      resources/list, resources/read)
 * - GET/HEAD /media/:token   local plaintext with Range (206), 404 when the
 *                      file is gone or replaced
 * - GET/HEAD /art/:token     cover art, same token rules
 * - GET /healthz
 *
 * Golden architecture (see GOLDEN.md): one static view resource, one
 * app-only tool (`player_release`) that resolves the KEK from its 0600
 * sidecar by reference. The key never appears in HTML, in a tool argument,
 * or in a model-visible result.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const VIEW_URI = 'ui://haven-player/player.html'
export const APP_MIME = 'text/html;profile=mcp-app'
const ENTITY_KEY_RE = /^0x[0-9a-fA-F]{64}$/
const KEY_REF_RE = /^kref_[0-9a-f]{24}$/
const ROOT_CID_RE = /^b[a-z2-7]{30,120}$/
const COLOR_RE = /^#[0-9a-f]{6}$/i
const MOODS = new Set(['noir', 'warm', 'neon', 'pastel', 'brutalist', 'cinema', 'natural'])
const FONTS = new Set(['serif', 'sans', 'mono', 'display'])
const LAYOUTS = new Set(['cinema', 'album', 'episode-list'])
const BACKDROPS = new Set(['artwork-blur', 'gradient', 'solid'])
const ART_MIME = Object.freeze({
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
})
const TOKEN_TTL_MS = 2 * 60 * 60_000
const MAX_BODY_BYTES = 1024 * 1024

export function formatPlayerHelp() {
  return [
    'haven-player — loopback MCP Apps & media server for the Haven Player card (see GOLDEN.md)',
    '',
    'Usage:',
    '  node server.mjs [--help]',
    '',
    'Environment variables:',
    '  PLAYER_PORT         Loopback HTTP port on 127.0.0.1 (default: 18711)',
    '  PLAYER_RELEASE_DIR  Directory storing 0600 releases.json registry (default: ./releases)',
    '  HAVEN_DAPP_URL      Public Haven watch origin for share links (default: https://haven.pinme.dev)',
    '',
    'Endpoints (127.0.0.1 only):',
    '  POST /mcp               MCP JSON-RPC (tools/list, tools/call, resources/list, resources/read)',
    '  GET|HEAD /media/:token  Local plaintext stream with Range 206 (404 if file moved/changed)',
    '  GET|HEAD /art/:token    Release cover artwork with Range 206',
    '  GET /healthz            Health check JSON ({ ok, releases })',
    '',
    'Custody invariant: KEK bytes are resolved by keyRef from the 0600 sidecar only for the',
    'app-only player_release tool and never appear in HTML, tool arguments, or model-visible output.',
  ].join('\n')
}

export function inferArtworkMime(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase()
  return ART_MIME[ext] ?? 'application/octet-stream'
}

export function validateTheme(input) {
  if (input === undefined || input === null) return undefined
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('theme must be an object (optional keys: mood, accent, bg, fg, font, layout, backdrop, tagline)')
  const theme = {}
  if (input.mood !== undefined) {
    if (!MOODS.has(input.mood)) throw new Error(`theme.mood must be one of ${[...MOODS].join(', ')}`)
    theme.mood = input.mood
  }
  for (const key of ['accent', 'bg', 'fg']) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'string' || !COLOR_RE.test(input[key])) throw new Error(`theme.${key} must be #rrggbb (e.g. #e63946)`)
      theme[key] = input[key]
    }
  }
  if (input.font !== undefined) {
    if (!FONTS.has(input.font)) throw new Error(`theme.font must be one of ${[...FONTS].join(', ')}`)
    theme.font = input.font
  }
  if (input.layout !== undefined) {
    if (!LAYOUTS.has(input.layout)) throw new Error(`theme.layout must be one of ${[...LAYOUTS].join(', ')}`)
    theme.layout = input.layout
  }
  if (input.backdrop !== undefined) {
    if (!BACKDROPS.has(input.backdrop)) throw new Error(`theme.backdrop must be one of ${[...BACKDROPS].join(', ')}`)
    theme.backdrop = input.backdrop
  }
  if (input.tagline !== undefined) {
    if (typeof input.tagline !== 'string') throw new Error('theme.tagline must be a string (up to 120 chars)')
    theme.tagline = input.tagline.slice(0, 120)
  }
  return theme
}

export function validateChapters(input) {
  if (input === undefined) return undefined
  if (!Array.isArray(input) || input.length > 200) throw new Error('chapters must be an array of at most 200 entries')
  return input.map((ch, idx) => {
    if (!ch || typeof ch.title !== 'string' || !ch.title.trim() || typeof ch.startS !== 'number' || !Number.isFinite(ch.startS) || !(ch.startS >= 0)) {
      throw new Error(`chapters[${idx}] needs { title (non-empty string), startS (number >= 0) }`)
    }
    return { title: ch.title.slice(0, 120), startS: ch.startS }
  })
}

/** keyRef recomputation: the player's copy of `keyRefOfSidecar` (dsh-haven-aol/src/keyRef.ts). */
export function keyRefOfSidecar(sidecar) {
  const hash = createHash('sha256')
  hash.update(Buffer.from(sidecar.kekB64, 'base64'))
  hash.update(Buffer.from(sidecar.kidB64, 'base64'))
  return `kref_${hash.digest('hex').slice(0, 24)}`
}

async function fileIdentity(path) {
  try {
    const s = await stat(path, { bigint: true })
    if (!s.isFile()) return null
    return { dev: String(s.dev), ino: String(s.ino), size: Number(s.size), mtimeMs: Number(s.mtimeMs) }
  } catch { return null }
}

function sameIdentity(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
}

export function parseRange(header, size) {
  if (header === undefined) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!m) return 'invalid'
  let start; let end
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!suffix) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start > end || start >= size) return 'invalid'
  return { start, end }
}

export async function createPlayerServer(opts = {}) {
  const port = opts.port ?? Number(process.env.PLAYER_PORT ?? 18711)
  const releaseDir = opts.releaseDir ?? process.env.PLAYER_RELEASE_DIR ?? join(process.cwd(), 'releases')
  const dappUrl = (opts.dappUrl ?? process.env.HAVEN_DAPP_URL ?? 'https://haven.pinme.dev').replace(/\/$/, '')
  const viewDir = opts.viewDir ?? join(dirname(fileURLToPath(import.meta.url)), 'view')
  await mkdir(releaseDir, { recursive: true })
  const registryPath = join(releaseDir, 'releases.json')

  let registry = { version: 1, releases: {} }
  try { const parsed = JSON.parse(await readFile(registryPath, 'utf8')); if (parsed && parsed.version === 1 && parsed.releases) registry = parsed } catch { /* start empty */ }
  const saveRegistry = async () => {
    const tmp = join(releaseDir, `.releases.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`)
    await writeFile(tmp, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, registryPath)
    await chmod(registryPath, 0o600).catch(() => {})
  }

  const tokens = new Map()
  const mintToken = (entityKey, kind) => {
    const token = randomBytes(32).toString('base64url')
    tokens.set(token, { entityKey, kind, expiresAt: Date.now() + TOKEN_TTL_MS })
    return token
  }
  const tokenRelease = (token, kind) => {
    const entry = tokens.get(token)
    if (!entry || entry.kind !== kind || entry.expiresAt < Date.now()) return null
    return registry.releases[entry.entityKey] ?? null
  }

  const shareUrl = (entityKey) => `${dappUrl}/watch?v=${entityKey}`

  async function resolveRelease(entityKey) {
    const record = registry.releases[entityKey]
    if (!record) {
      throw new Error(`no release registered for ${entityKey} — call player_register_release first`)
    }
    let sidecarRaw
    try {
      sidecarRaw = await readFile(record.keySidecarPath, 'utf8')
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : 'READ_ERROR'
      throw new Error(`key sidecar could not be read (${code}) — verify keySidecarPath from aol_seal exists and is readable, then re-register`)
    }
    let sidecar
    try {
      sidecar = JSON.parse(sidecarRaw)
    } catch {
      throw new Error('key sidecar is not valid JSON — re-seal or restore the 0600 sidecar from aol_seal')
    }
    if (!sidecar || typeof sidecar.kekB64 !== 'string' || typeof sidecar.kidB64 !== 'string') {
      throw new Error('key sidecar is missing kekB64/kidB64 fields — verify keySidecarPath points to an aol_seal sidecar')
    }
    if (keyRefOfSidecar(sidecar) !== record.keyRef) {
      throw new Error('keyRef mismatch: the sidecar holds a different key than the release was registered with — re-run player_register_release with the matching keyRef and keySidecarPath')
    }
    return { record, sidecar }
  }

  const tools = [
    {
      name: 'player_open',
      title: 'Open media player',
      description: 'Open the interactive Haven Player card for an already-registered release. Pass only entityKey (plus optional title/theme override); returns the card surface and public share URL without ever exposing key bytes. Call player_register_release first if the release is not yet registered.',
      inputSchema: {
        type: 'object',
        properties: {
          entityKey: { type: 'string', description: 'Arkiv entity key (0x + 64 hex chars) previously registered with player_register_release.' },
          title: { type: 'string', description: 'Optional display title override (up to 200 chars).' },
          theme: { type: 'object', description: 'Optional theme override ({ mood, accent, bg, fg, font, layout, backdrop, tagline }).' },
        },
        required: ['entityKey'],
      },
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: VIEW_URI } },
    },
    {
      name: 'player_register_release',
      title: 'Register a release for the player',
      description: 'Register a sealed, pinned, cataloged release so player_open can play it locally or decrypt remotely. Pass entityKey, pieceCid, keyRef + keySidecarPath (from aol_seal), localPath, mime, title, and https remoteUrls (FilBeam first); include rootCid from synapse_pin for multi-piece FBL releases. Next: call player_open with entityKey.',
      inputSchema: {
        type: 'object',
        properties: {
          entityKey: { type: 'string', description: 'Arkiv entity key (0x + 64 hex chars).' },
          pieceCid: { type: 'string', description: 'CommP piece CID from synapse_pin (or manifest piece CID for FBL releases).' },
          rootCid: { type: 'string', description: 'Optional base32 root CID (b…) from synapse_pin; required for multi-piece FBL releases.' },
          keyRef: { type: 'string', description: 'Opaque key reference (kref_ + 24 hex chars) returned by aol_seal.' },
          keySidecarPath: { type: 'string', description: 'Absolute path to the 0600 key sidecar JSON written by aol_seal.' },
          localPath: { type: 'string', description: 'Local plaintext media file path for fast loopback playback.' },
          mime: { type: 'string', description: 'Media MIME type (e.g. audio/mpeg, video/mp4).' },
          title: { type: 'string', description: 'Human-readable release title (up to 200 chars).' },
          remoteUrls: { type: 'array', items: { type: 'string' }, description: 'Ordered https:// retrieval URLs (FilBeam first) for remote browser decryption.' },
          artworkPath: { type: 'string', description: 'Optional local cover artwork file path (WebP/PNG/JPEG).' },
          durationS: { type: 'number', description: 'Optional media duration in seconds.' },
          chapters: { type: 'array', description: 'Optional chapter markers ([{ title, startS }], max 200).' },
          theme: { type: 'object', description: 'Optional card theme ({ mood, accent, bg, fg, font, layout, backdrop, tagline }).' },
        },
        required: ['entityKey', 'pieceCid', 'keyRef', 'keySidecarPath', 'localPath', 'mime', 'title', 'remoteUrls'],
      },
      _meta: { ui: { visibility: ['model'] } },
    },
    {
      name: 'player_release',
      title: 'Release data for the player view',
      description: 'View-only (app visibility): returns the registered release metadata, a short-lived local loopback media token, and the KEK resolved by reference from the 0600 key sidecar.',
      inputSchema: {
        type: 'object',
        properties: {
          entityKey: { type: 'string', description: 'Arkiv entity key (0x + 64 hex chars).' },
        },
        required: ['entityKey'],
      },
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ['app'] } },
    },
  ]

  async function callTool(name, args = {}) {
    if (name === 'player_register_release') {
      if (!ENTITY_KEY_RE.test(args.entityKey ?? '')) {
        throw new Error('entityKey must be 0x + 64 hex chars (the 32-byte Arkiv entity key returned when cataloging the release)')
      }
      if (!KEY_REF_RE.test(args.keyRef ?? '')) {
        throw new Error('keyRef must be kref_ + 24 hex chars (returned by aol_seal alongside keySidecarPath)')
      }
      for (const key of ['pieceCid', 'keySidecarPath', 'localPath', 'mime', 'title']) {
        if (typeof args[key] !== 'string' || !args[key].trim()) {
          throw new Error(`${key} is required (must be a non-empty string)`)
        }
      }
      if (!Array.isArray(args.remoteUrls) || args.remoteUrls.length === 0) {
        throw new Error('remoteUrls must be a non-empty array of https:// URLs (e.g. FilBeam piece URL first)')
      }
      for (const url of args.remoteUrls) {
        let u
        try { u = new URL(url) } catch {
          throw new Error('remoteUrls must contain valid https:// URLs (found malformed URL entry)')
        }
        if (u.protocol !== 'https:') {
          throw new Error(`remoteUrls must use https:// (got ${u.protocol})`)
        }
      }
      if (args.rootCid !== undefined && (typeof args.rootCid !== 'string' || !ROOT_CID_RE.test(args.rootCid))) {
        throw new Error('rootCid must be a base32 (b…) CID string from synapse_pin')
      }
      if (args.durationS !== undefined && (typeof args.durationS !== 'number' || !Number.isFinite(args.durationS) || args.durationS < 0)) {
        throw new Error('durationS must be a non-negative finite number of seconds')
      }
      const record = {
        entityKey: args.entityKey,
        pieceCid: args.pieceCid,
        ...(args.rootCid ? { rootCid: args.rootCid } : {}),
        keyRef: args.keyRef,
        keySidecarPath: args.keySidecarPath,
        localPath: args.localPath,
        mime: args.mime,
        title: String(args.title).slice(0, 200),
        remoteUrls: args.remoteUrls,
        ...(args.artworkPath ? { artworkPath: args.artworkPath } : {}),
        ...(args.durationS !== undefined ? { durationS: args.durationS } : {}),
        ...(args.chapters !== undefined ? { chapters: validateChapters(args.chapters) } : {}),
        ...(args.theme !== undefined ? { theme: validateTheme(args.theme) } : {}),
        localIdentity: await fileIdentity(args.localPath),
        artIdentity: args.artworkPath ? await fileIdentity(args.artworkPath) : null,
        registeredAt: new Date().toISOString(),
      }
      registry.releases[args.entityKey] = record
      await saveRegistry()
      return { content: [{ type: 'text', text: `Registered "${record.title}" (${record.entityKey}) for the player. Next: call player_open with entityKey "${record.entityKey}".` }] }
    }
    if (name === 'player_open') {
      if (!ENTITY_KEY_RE.test(args.entityKey ?? '')) {
        throw new Error('entityKey must be 0x + 64 hex chars (the 32-byte Arkiv entity key)')
      }
      const record = registry.releases[args.entityKey]
      if (!record) {
        throw new Error(`no release registered for ${args.entityKey} — call player_register_release first`)
      }
      let dirty = false
      if (args.theme !== undefined) { record.theme = validateTheme(args.theme); dirty = true }
      if (typeof args.title === 'string' && args.title.trim()) { record.title = args.title.trim().slice(0, 200); dirty = true }
      if (dirty) await saveRegistry()
      // No key, no structuredContent: the view loads its release itself.
      return { content: [{ type: 'text', text: `Player opened for "${record.title}". Share: ${shareUrl(args.entityKey)}` }] }
    }
    if (name === 'player_release') {
      const { record, sidecar } = await resolveRelease(String(args.entityKey ?? ''))
      // Re-key the recorded identity so a file replaced since registration 404s.
      record.localIdentity = record.localIdentity ?? await fileIdentity(record.localPath)
      const localToken = mintToken(record.entityKey, 'media')
      const artToken = record.artworkPath ? mintToken(record.entityKey, 'art') : undefined
      const origin = `http://127.0.0.1:${boundPort}`
      return {
        content: [{ type: 'text', text: `Release ${record.title}` }],
        structuredContent: {
          entityKey: record.entityKey,
          title: record.title,
          mime: record.mime,
          pieceCid: record.pieceCid,
          ...(record.rootCid ? { rootCid: record.rootCid } : {}),
          kekB64: sidecar.kekB64,
          kidB64: sidecar.kidB64,
          localUrl: `${origin}/media/${localToken}`,
          ...(artToken ? { artUrl: `${origin}/art/${artToken}` } : {}),
          remoteUrls: record.remoteUrls,
          shareUrl: shareUrl(record.entityKey),
          ...(record.theme ? { theme: record.theme } : {}),
          ...(record.chapters ? { chapters: record.chapters } : {}),
          ...(record.durationS !== undefined ? { durationS: record.durationS } : {}),
        },
      }
    }
    throw new Error(`unknown tool "${name}" (available: player_register_release, player_open, player_release)`)
  }

  async function viewHtml() {
    const [html, bundle] = await Promise.all([
      readFile(join(viewDir, 'player.html'), 'utf8'),
      // The shared haven-aol/stream bundle, generated by
      // scripts/build-view.mjs. The card has no FEE/FBL code of its own.
      readFile(join(viewDir, 'haven-stream.iife.js'), 'utf8'),
    ])
    if (!html.includes('/*__STREAM_BUNDLE__*/')) throw new Error('player.html is missing the stream bundle placeholder')
    return html.replace('/*__STREAM_BUNDLE__*/', () => bundle)
  }

  function resourceCsp() {
    const origins = new Set([`http://127.0.0.1:${boundPort}`, 'https://*.filbeam.io', 'https://*.calibration.filbeam.io'])
    for (const record of Object.values(registry.releases)) for (const url of record.remoteUrls ?? []) {
      try { const u = new URL(url); if (u.protocol === 'https:') origins.add(u.origin) } catch { /* registered URLs were validated */ }
    }
    return { connectDomains: [...origins], resourceDomains: [...origins] }
  }

  async function handleMcp(req, res) {
    let body = ''
    for await (const chunk of req) { body += chunk; if (body.length > MAX_BODY_BYTES) { res.writeHead(413).end(); return } }
    let frame
    try { frame = JSON.parse(body) } catch { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); return }
    if (frame.id === undefined) { res.writeHead(202).end(); return }
    const answer = (result) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result })) }
    const refuse = (code, message) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code, message } })) }
    try {
      switch (frame.method) {
        case 'initialize': return answer({ protocolVersion: frame.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'haven-player', title: 'Haven Player', version: '1' } })
        case 'ping': return answer({})
        case 'tools/list': return answer({ tools })
        case 'tools/call': {
          try { return answer(await callTool(frame.params?.name, frame.params?.arguments ?? {})) } catch (e) { return answer({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }) }
        }
        case 'resources/list': return answer({ resources: [{ uri: VIEW_URI, name: 'Haven Player', mimeType: APP_MIME }] })
        case 'resources/read': {
          if (frame.params?.uri !== VIEW_URI) return refuse(-32002, 'resource not found')
          return answer({ contents: [{ uri: VIEW_URI, mimeType: APP_MIME, text: await viewHtml(), _meta: { ui: { csp: resourceCsp(), prefersBorder: true } } }] })
        }
        default: return refuse(-32601, `method not found: ${String(frame.method)}`)
      }
    } catch (e) { return refuse(-32603, e instanceof Error ? e.message : String(e)) }
  }

  async function serveFile(req, res, token, kind) {
    const record = tokenRelease(token, kind)
    if (!record) { res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found.'); return }
    const path = kind === 'media' ? record.localPath : record.artworkPath
    const recorded = kind === 'media' ? record.localIdentity : record.artIdentity
    const now = await fileIdentity(path)
    if (!now || !sameIdentity(recorded, now)) { res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found.'); return }
    const handle = await open(path, 'r')
    try {
      const size = now.size
      const headers = {
        'content-type': kind === 'media' ? record.mime : inferArtworkMime(path),
        'accept-ranges': 'bytes',
        'access-control-allow-origin': '*',
        'cross-origin-resource-policy': 'cross-origin',
        'cache-control': 'private, no-store',
      }
      const range = parseRange(req.headers.range, size)
      if (range === 'invalid') { res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end(); return }
      const start = range?.start ?? 0; const end = range?.end ?? size - 1
      res.writeHead(range ? 206 : 200, { ...headers, 'content-length': String(end - start + 1), ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) })
      if (req.method === 'HEAD' || size === 0) { res.end(); return }
      await new Promise((resolveStream, rejectStream) => {
        const s = handle.createReadStream({ start, end })
        s.on('error', rejectStream)
        s.on('end', resolveStream)
        s.pipe(res)
      })
    } finally { await handle.close().catch(() => {}) }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/mcp') return await handleMcp(req, res)
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ ok: true, releases: Object.keys(registry.releases).length }))
        return
      }
      const media = /^\/(media|art)\/([A-Za-z0-9_-]+)$/.exec(url.pathname)
      if (media && (req.method === 'GET' || req.method === 'HEAD')) return await serveFile(req, res, media[2], media[1])
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found.')
    } catch { if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }); res.end('Server error.') }
  })
  let boundPort = port
  await new Promise((resolveListen) => server.listen(port, '127.0.0.1', resolveListen))
  boundPort = server.address().port
  return { server, port: boundPort, registry, shareUrl, callTool }
}

const invokedAsMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedAsMain) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(formatPlayerHelp())
    process.exit(0)
  }
  const { port } = await createPlayerServer()
  console.log(`haven-player listening on http://127.0.0.1:${port}`)
}
