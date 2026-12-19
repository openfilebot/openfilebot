import { afterEach, describe, expect, it, vi } from 'vitest'
import { callRelayTool, internals, parseRpcBody, unwrapToolResult } from '../src/relay.ts'
import { approvalError, envelope, GEO_TOOLS } from '../src/tools.ts'

const opts = { url: 'https://relay.test/v1/mcp', timeoutMs: 1000, token: async () => 'geo_agt_secret' }
afterEach(() => vi.restoreAllMocks())

describe('relay', () => {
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

describe('tool table', () => {
  it('has unique names and well-formed required lists', () => {
    expect(new Set(GEO_TOOLS.map((t) => t.name)).size).toBe(GEO_TOOLS.length)
    for (const t of GEO_TOOLS) for (const r of t.required ?? []) expect(t.params).toHaveProperty(r)
  })
  it('gates proposals on owner approval', () => {
    const p = GEO_TOOLS.find((t) => t.name === 'geo_propose_changes')!
    expect(approvalError(p, {}, true)).toContain('owner approval required')
    expect(approvalError(p, { ownerApproved: true }, true)).toBeUndefined()
    expect(approvalError(p, {}, false)).toBeUndefined()
    expect(approvalError(GEO_TOOLS[0]!, {}, true)).toBeUndefined()
  })
  it('marks results untrusted', () => {
    expect(envelope({ a: 1 }).untrusted).toBe(true)
  })
})
