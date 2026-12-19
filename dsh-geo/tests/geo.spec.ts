import { afterEach, describe, expect, it, vi } from 'vitest'
import { callRelayTool, internals, parseRpcBody, unwrapToolResult } from '../src/relay.ts'
import { buildEdit, clip, easiestBounties, findExisting, hint, GEO_VIEWS, inferView, isReady, pick, plan, render, UNTRUSTED_NOTE } from '../src/tools.ts'

const opts = { url: 'https://relay.test/v1/mcp', timeoutMs: 1000, token: async () => 'geo_agt_secret' }
afterEach(() => vi.restoreAllMocks())

describe('relay', () => {
  it('refuses write views when allowWrites is false', () => {
    for (const v of ['branch', 'edit', 'validate', 'preview', 'propose'] as const) {
      expect(() => plan(v, { spaceId: 's', name: 'n', branchId: 'b', edit: {} }, true, false)).toThrow('read-only')
    }
    expect(plan('search', { query: 'q' }, true, false)).toHaveLength(1)
  })

  it('parses JSON and SSE bodies', () => {
    expect(parseRpcBody('{"a":1}', 'application/json')).toEqual({ a: 1 })
    expect(parseRpcBody('event: message\ndata: {"a":2}\n\n', 'text/event-stream')).toEqual({ a: 2 })
  })
  it('unwraps structured, JSON text, and plain text results', () => {
    expect(unwrapToolResult({ structuredContent: { x: 1 } })).toEqual({ x: 1 })
    expect(unwrapToolResult({ content: [{ type: 'text', text: '{"y":2}' }] })).toEqual({ y: 2 })
    expect(unwrapToolResult({ content: [{ type: 'text', text: 'hi' }] })).toBe('hi')
  })
  it('sends a bearer tools/call and returns the result', async () => {
    const spy = vi.spyOn(internals, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))
    expect(await callRelayTool(opts, 'whoami', {})).toEqual({ ok: true })
    const init = spy.mock.calls[0]![1] as RequestInit
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer geo_agt_secret')
    expect(JSON.parse(init.body as string).params).toEqual({ name: 'whoami', arguments: {} })
  })
  it('reports 401 and tool errors without leaking the token', async () => {
    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(new Response('no', { status: 401 }))
    const err = await callRelayTool(opts, 'whoami', {}).catch((e) => e)
    expect(err.status).toBe(401)
    expect(err.message).not.toContain('geo_agt_secret')
    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(new Response(
      JSON.stringify({ result: { isError: true, content: [{ type: 'text', text: 'bad' }] } }), { status: 200 }))
    await expect(callRelayTool(opts, 'search', {})).rejects.toThrow('failed')
  })
})

describe('progressive disclosure', () => {
  it('defaults to the small overview and infers views from arguments', () => {
    expect(inferView({})).toBe('overview')
    expect(inferView({ query: 'x' })).toBe('search')
    expect(inferView({ spaceId: 's', type: 'T' })).toBe('schema')
    expect(inferView({ branchId: 'b', edit: {} })).toBe('edit')
    expect(plan('overview', {}, true).map((c) => c.tool)).toEqual(['whoami', 'list_bounties'])
  })
  it('every view has a hint and plans or rejects missing args', () => {
    for (const v of GEO_VIEWS) expect(hint(v)).toMatch(/^More:/)
    expect(() => plan('search', {}, true)).toThrow('requires `query`')
    expect(() => plan('schema', { spaceId: 's' }, true)).toThrow('requires `type`')
    expect(plan('branch', { spaceId: 's', name: 'n' }, true)[0]!.args.visibility).toBe('private')
  })
  it('overview shows the harness wallet address, or says none is configured', () => {
    const bounties = [{ title: 't', difficulty: 'Easy', targetEntityCount: 1, points: 5 }]
    expect(render('overview', [{ ok: 1 }, bounties, { sessionKeyAddress: '0xabc' }], 2000)).toContain('0xabc')
    expect(render('overview', [{ ok: 1 }, bounties, { sessionKeyAddress: null }], 2000)).toContain('not configured')
  })
  it('gates proposals on owner approval', () => {
    expect(() => plan('propose', { branchId: 'b', name: 'n' }, true)).toThrow('owner approval required')
    const c = plan('propose', { branchId: 'b', name: 'n', ownerApproved: true }, true)[0]!
    expect(c.tool).toBe('propose_changes')
    expect(c.args).not.toHaveProperty('ownerApproved')
    expect(plan('propose', { branchId: 'b', name: 'n' }, false)).toHaveLength(1)
  })
  it('picks easy bounties by difficulty then size, skipping hard and full', () => {
    const picks = easiestBounties([
      { title: 'big', difficulty: 'Easy', targetEntityCount: 9, points: 1 },
      { title: 'small', difficulty: 'Easy', targetEntityCount: 1, points: 1 },
      { title: 'hard', difficulty: 'Hard', targetEntityCount: 1 },
      { title: 'full', difficulty: 'Easy', targetEntityCount: 1, submissionCount: 5, maxSubmissions: 5 },
      { title: 'med', difficulty: 'Medium', targetEntityCount: 2, points: 999 },
    ])
    expect(picks.map((b) => b.title)).toEqual(['small', 'big', 'med'])
  })
  it('clips to budget, and always marks output untrusted with a hint', () => {
    expect(clip('x'.repeat(50), 10)).toContain('40 more chars cut')
    const out = render('search', [{ hits: 'y'.repeat(5000) }], 300)
    expect(out.length).toBeLessThan(900)
    expect(out).toContain('More: view="entities"')
    expect(out).toContain(UNTRUSTED_NOTE)
  })

  it('contribute: needs public sources and refuses tracker data', () => {
    const base = { spaceId: 's', name: 'Aphex Twin', entityType: 'Musical Artist' }
    expect(() => plan('contribute', base, true)).toThrow('sources')
    expect(() => plan('contribute', { ...base, sources: ['http://x'] }, true)).toThrow('sources')
    expect(() => plan('contribute', { ...base, sources: ['https://musicbrainz.org/artist/1'], statements: [{ property: 'Torrent Group ID', value: '1' }] }, true)).toThrow('tracker-specific')
    const c = plan('contribute', { ...base, sources: ['https://musicbrainz.org/artist/1'], statements: [{ property: 'Genre', target: 'g' }] }, true)
    expect(c[0]!.tool).toBe('search')
    expect(() => plan('contribute', { ...base, sources: ['https://a.b'] }, true, false)).toThrow('read-only')
  })

  it('contribute helpers: reuse, ids, readiness, edit doc', () => {
    const id = 'a'.repeat(32)
    expect(findExisting({ results: [{ entityId: id, name: 'aphex twin' }] }, 'Aphex Twin')).toBe(id)
    expect(findExisting({ results: [{ entityId: id, name: 'Other' }] }, 'Aphex Twin')).toBeUndefined()
    expect(pick({ branch: { branchId: 'b1' } }, 'branchId')).toBe('b1')
    expect(isReady({ validation: { readyToPropose: true } })).toBe(true)
    expect(isReady({ readyToPropose: false })).toBe(false)
    const e = buildEdit({ name: 'X', entityType: 'Musical Artist', statements: [] }) as any
    expect(e.format).toBe('geo-graph-edit/v1')
    expect(e.entities.$item.types).toEqual(['Musical Artist'])
  })
})
