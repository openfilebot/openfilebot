import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createPlayerServer, formatPlayerHelp, inferArtworkMime, keyRefOfSidecar } from '../server.mjs'

const ENTITY = `0x${'ab'.repeat(32)}`
let ctx

async function rpc(frame) {
  const res = await fetch(`http://127.0.0.1:${ctx.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(frame) })
  return { status: res.status, body: await res.json() }
}
const call = (name, args) => rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })

before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'haven-player-'))
  const kek = randomBytes(32); const kid = randomBytes(16)
  const sidecar = {
    v: 1, kekB64: kek.toString('base64'), kidB64: kid.toString('base64'), gateVersion: 3, epoch: 7,
    keySha256: createHash('sha256').update(kek).digest('hex'), entityKey: null,
  }
  const sidecarPath = join(dir, 'song.enc.key.json')
  await writeFile(sidecarPath, JSON.stringify(sidecar), { mode: 0o600 })
  const localPath = join(dir, 'song.mp3')
  await writeFile(localPath, Buffer.alloc(1000, 7))
  const artPath = join(dir, 'cover.webp')
  await writeFile(artPath, Buffer.from('RIFF\x00\x00\x00\x00WEBP'))
  ctx = await createPlayerServer({ port: 0, releaseDir: dir })
  ctx = { ...ctx, port: ctx.server.address().port, dir, localPath, artPath, sidecar, sidecarPath }
  // createPlayerServer picked a real port via listen(0) only when port 0 passed through; normalize:
  if (!ctx.port) ctx.port = ctx.server.address().port
})

after(() => ctx.server.close())

test('tools/list advertises one static view, app-only release tool, and progressive-disclosure descriptions', async () => {
  const { body } = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  const byName = Object.fromEntries(body.result.tools.map((t) => [t.name, t]))
  assert.equal(byName.player_open._meta.ui.resourceUri, 'ui://haven-player/player.html')
  assert.deepEqual(byName.player_release._meta.ui.visibility, ['app'])
  assert.equal(byName.player_register_release._meta.ui.visibility[0], 'model')
  assert.ok(byName.player_open.inputSchema.properties.entityKey.description.includes('0x'))
  assert.ok(byName.player_register_release.inputSchema.properties.keySidecarPath.description.includes('aol_seal'))
  assert.ok(byName.player_register_release.description.includes('Next: call player_open'))
})

test('register → open carries no key; release resolves it by reference and serves artwork MIME', async () => {
  const { sidecar, sidecarPath, localPath, artPath } = ctx
  const reg = await call('player_register_release', {
    entityKey: ENTITY, pieceCid: 'bafykid', keyRef: keyRefOfSidecar(sidecar), keySidecarPath: sidecarPath,
    localPath, artworkPath: artPath, mime: 'audio/mpeg', title: 'Test Song', remoteUrls: ['https://sp.example.filbeam.io/piece'],
    theme: { mood: 'warm', accent: '#e63946', layout: 'album' }, chapters: [{ title: 'Intro', startS: 0 }],
  })
  assert.ok(!reg.body.result.isError, JSON.stringify(reg.body))
  const regText = JSON.stringify(reg.body)
  assert.ok(!regText.includes(sidecar.kekB64), 'registration result must not contain the KEK')
  assert.match(reg.body.result.content[0].text, /Next: call player_open/)

  const opened = await call('player_open', { entityKey: ENTITY })
  assert.ok(!JSON.stringify(opened.body).includes(sidecar.kekB64), 'player_open result must not contain the KEK')
  assert.ok(!('structuredContent' in opened.body.result), 'player_open must not return structuredContent')
  assert.match(opened.body.result.content[0].text, /haven\.pinme\.dev\/watch\?v=0x/)

  const release = await call('player_release', { entityKey: ENTITY })
  const data = release.body.result.structuredContent
  assert.equal(data.kekB64, sidecar.kekB64)
  assert.equal(data.shareUrl, `https://haven.pinme.dev/watch?v=${ENTITY}`)
  assert.match(data.localUrl, new RegExp(`^http://127\\.0\\.0\\.1:${ctx.port}/media/`))
  assert.match(data.artUrl, new RegExp(`^http://127\\.0\\.0\\.1:${ctx.port}/art/`))
  const artRes = await fetch(data.artUrl)
  assert.equal(artRes.status, 200)
  assert.equal(artRes.headers.get('content-type'), 'image/webp')
  ctx.localUrl = data.localUrl
})

test('media route serves Range 206 and full 200, HEAD works', async () => {
  const ranged = await fetch(ctx.localUrl, { headers: { range: 'bytes=100-199' } })
  assert.equal(ranged.status, 206)
  assert.equal(ranged.headers.get('content-range'), 'bytes 100-199/1000')
  assert.equal((await ranged.arrayBuffer()).byteLength, 100)
  const full = await fetch(ctx.localUrl)
  assert.equal(full.status, 200)
  assert.equal((await full.arrayBuffer()).byteLength, 1000)
  const head = await fetch(ctx.localUrl, { method: 'HEAD' })
  assert.equal(head.status, 200)
})

test('replacing the local file makes the media route 404 (drives Remote)', async () => {
  await writeFile(ctx.localPath, Buffer.alloc(500, 9))
  const res = await fetch(ctx.localUrl)
  assert.equal(res.status, 404)
})

test('resources/read serves the static shell with loopback CSP, UX/accessibility states, and no key', async () => {
  const { body } = await rpc({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'ui://haven-player/player.html' } })
  const item = body.result.contents[0]
  assert.equal(item.mimeType, 'text/html;profile=mcp-app')
  assert.ok(item.text.includes('player_release'))
  assert.ok(item.text.includes('HavenStream'), 'the inlined view must carry the shared haven-aol/stream bundle')
  assert.ok(item.text.includes('openSealed'))
  assert.ok(!item.text.includes('/*__STREAM_BUNDLE__*/'), 'no bundle placeholder may survive inlining')
  assert.ok(!item.text.includes('decryptRemotePiece'), 'the card must not carry its own FEE implementation')
  assert.ok(!item.text.includes(ctx.sidecar.kekB64), 'the HTML must not contain the KEK')
  assert.ok(item._meta.ui.csp.connectDomains.some((d) => d.startsWith('http://127.0.0.1')))
  assert.ok(item._meta.ui.csp.connectDomains.includes('https://*.filbeam.io'))
  // UX polish & accessibility controls
  assert.ok(item.text.includes('stateBadge'))
  assert.ok(item.text.includes('errorBox'))
  assert.ok(item.text.includes('btnRetry'))
  assert.ok(item.text.includes('mood-noir'))
  assert.ok(item.text.includes('aria-pressed'))
  assert.ok(item.text.includes('aria-current'))
  assert.ok(item.text.includes('prefers-reduced-motion'))
})

test('FBL release: rootCid registers and reaches the view with both CIDs', async () => {
  const { sidecar, sidecarPath, localPath } = ctx
  const rootCid = `bafyrei${'a'.repeat(48)}`
  const entity2 = `0x${'cd'.repeat(32)}`
  const reg = await call('player_register_release', {
    entityKey: entity2, pieceCid: 'bafkzcibmanifest', rootCid, keyRef: keyRefOfSidecar(sidecar), keySidecarPath: sidecarPath,
    localPath, mime: 'video/mp4', title: 'Big Film', remoteUrls: ['https://0xabc.filbeam.io/bafkzcibmanifest'],
  })
  assert.ok(!reg.body.result.isError, JSON.stringify(reg.body))
  const release = await call('player_release', { entityKey: entity2 })
  const data = release.body.result.structuredContent
  assert.equal(data.pieceCid, 'bafkzcibmanifest')
  assert.equal(data.rootCid, rootCid)

  const badRoot = await call('player_register_release', {
    entityKey: entity2, pieceCid: 'bafkzcibmanifest', rootCid: 'not-a-cid', keyRef: keyRefOfSidecar(sidecar), keySidecarPath: sidecarPath,
    localPath, mime: 'video/mp4', title: 'Big Film', remoteUrls: ['https://0xabc.filbeam.io/bafkzcibmanifest'],
  })
  assert.equal(badRoot.body.result.isError, true)
})

test('bad inputs and missing sidecar produce actionable errors without leaking secrets', async () => {
  const bad = await call('player_open', { entityKey: ENTITY, theme: { accent: 'red;evil' } })
  assert.equal(bad.body.result.isError, true)
  assert.match(bad.body.result.content[0].text, /#rrggbb/)

  const badFont = await call('player_open', { entityKey: ENTITY, theme: { font: 'comic-sans' } })
  assert.equal(badFont.body.result.isError, true)
  assert.match(badFont.body.result.content[0].text, /serif, sans, mono, display/)

  const badKey = await call('player_open', { entityKey: 'not-a-key' })
  assert.equal(badKey.body.result.isError, true)
  assert.match(badKey.body.result.content[0].text, /0x \+ 64 hex/)

  const badUrl = await call('player_register_release', {
    entityKey: `0x${'ef'.repeat(32)}`, pieceCid: 'bafy123', keyRef: keyRefOfSidecar(ctx.sidecar), keySidecarPath: ctx.sidecarPath,
    localPath: ctx.localPath, mime: 'audio/mpeg', title: 'Bad URL', remoteUrls: ['not a url'],
  })
  assert.equal(badUrl.body.result.isError, true)
  assert.match(badUrl.body.result.content[0].text, /valid https:\/\//)

  const missingSidecarEntity = `0x${'12'.repeat(32)}`
  await call('player_register_release', {
    entityKey: missingSidecarEntity, pieceCid: 'bafy123', keyRef: keyRefOfSidecar(ctx.sidecar), keySidecarPath: join(ctx.dir, 'missing.key.json'),
    localPath: ctx.localPath, mime: 'audio/mpeg', title: 'Missing Sidecar', remoteUrls: ['https://sp.example.filbeam.io/piece'],
  })
  const missingRel = await call('player_release', { entityKey: missingSidecarEntity })
  assert.equal(missingRel.body.result.isError, true)
  assert.match(missingRel.body.result.content[0].text, /key sidecar could not be read/)
  assert.ok(!missingRel.body.result.content[0].text.includes(ctx.sidecar.kekB64))
})

test('CLI --help and helper utilities work cleanly', () => {
  assert.equal(inferArtworkMime('/tmp/art.png'), 'image/png')
  assert.equal(inferArtworkMime('/tmp/art.unknown'), 'application/octet-stream')
  const help = formatPlayerHelp()
  assert.match(help, /PLAYER_PORT/)
  assert.match(help, /POST \/mcp/)
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url))
  const out = execFileSync(process.execPath, [serverPath, '--help'], { encoding: 'utf8' })
  assert.match(out, /haven-player/)
})

test('registry file is 0600 and contains no KEK', async () => {
  const path = join(ctx.dir, 'releases.json')
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  }
  assert.ok(!(await readFile(path, 'utf8')).includes(ctx.sidecar.kekB64))
})
