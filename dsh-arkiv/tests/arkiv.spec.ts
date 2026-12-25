/**
 * Output-contract proofs for dsh-arkiv tools.
 *
 * The registry validates every tool result against its declared output
 * schema (dsh-tools ≥0.1.7-rc.2, including 0.2.1-alpha.1, rejects mismatches as tool errors), so these
 * specs pin each schema against representative values using the registry's
 * own validator — no chain, no network.
 */

import { describe, expect, it, vi } from 'vitest'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import {
  apply,
  CREATE_RESULT_SCHEMA,
  QUERY_RESULT_SCHEMA,
  UPDATE_RESULT_SCHEMA,
  classifyArkivError,
  inject,
  normalizeHavenWhere,
  payloadPointer,
  renderArkivBatch,
  renderArkivCreate,
  renderArkivQuery,
  renderArkivUpdate,
  toJsonSafeRecord,
} from '../src/index.ts'

describe('arkiv output contracts', () => {
  it('arkiv_query accepts an entity list (array-rooted)', () => {
    expect(validateJsonSchemaValue(QUERY_RESULT_SCHEMA, [], 'value')).toEqual([])
    expect(validateJsonSchemaValue(QUERY_RESULT_SCHEMA, [{ key: '0x1', owner: '0x2' }], 'value')).toEqual([])
  })

  it('arkiv_query rejects a non-list', () => {
    expect(validateJsonSchemaValue(QUERY_RESULT_SCHEMA, { key: '0x1' }, 'value').length).toBeGreaterThan(0)
  })

  it('arkiv_create_entity accepts the projected {key, owner, txHash} shape', () => {
    expect(
      validateJsonSchemaValue(CREATE_RESULT_SCHEMA, { key: '0x1', owner: '0x2', txHash: '0x3' }, 'value'),
    ).toEqual([])
  })

  it('arkiv_query projects SDK records to lossless JSON (bigint/bytes boundary)', () => {
    // Live failure: raw hits carry bigint expiresAt + Uint8Array payload,
    // which the registry rejects as "not lossless JSON". The projection
    // keeps type-exact attributes, stringifies big expiries, and turns the
    // payload into a content pointer.
    const projected = toJsonSafeRecord({
      key: '0x1',
      owner: '0x2',
      payload: new TextEncoder().encode('{}'),
      contentType: 'application/json',
      attributes: { grp: 'haven.video.full', gate_type: 4n, gate_chain: 314159 },
      expiresAt: 1791072000n,
    })
    expect(validateJsonSchemaValue(QUERY_RESULT_SCHEMA, [projected], 'value')).toEqual([])
    expect(JSON.parse(JSON.stringify([projected]))).toEqual([projected])
    expect(projected).toMatchObject({
      key: '0x1',
      attributes: { grp: 'haven.video.full', gate_type: 4, gate_chain: 314159 },
      expiresAt: 1791072000,
      payloadBytes: 2,
    })
    expect(typeof (projected as Record<string, unknown>).payloadSha256).toBe('string')
    expect('payload' in projected).toBe(false)
  })

  it('arkiv_create_entity rejects undeclared keys (why execute projects the record)', () => {
    // The full ArkivEntityRecord carries payload bytes + attributes; the
    // strict schema forbids them, so execute must project before returning.
    const violations = validateJsonSchemaValue(
      CREATE_RESULT_SCHEMA,
      { key: '0x1', owner: '0x2', txHash: '0x3', payload: '...', contentType: 'application/json' },
      'value',
    )
    expect(violations.length).toBeGreaterThan(0)
  })

  it('injects credentials: signing reads ctx.credentials (privateKeyRef)', () => {
    // Live failure: without the declaration Cordis throws 'cannot get
    // property "credentials" without inject' on every signing path.
    expect([...inject]).toEqual(expect.arrayContaining(['wallet', 'tools', 'credentials']))
  })
})

describe('arkiv ops-log pointers', () => {
  const enc = (s: string) => new TextEncoder().encode(s)
  it('logs the piece pointer for gated payloads', () => {
    // Ops incident: a single-block re-pointing landed on-chain
    // with no journal trace. Write tools now log key + piece + txHash.
    expect(payloadPointer(enc(JSON.stringify({ piece: 'bafkzcibabc', gate: '{}' })))).toBe('piece=bafkzcibabc')
  })
  it('logs the fcid pointer for clear payloads', () => {
    expect(payloadPointer(enc(JSON.stringify({ fcid: 'bafkreibc', size: 3 })))).toBe('fcid=bafkreibc')
  })
  it('falls back to a pointer-less form, never bytes', () => {
    expect(payloadPointer(enc(JSON.stringify({ targets: ['a', 'b'] })))).toBe('targets=2')
    expect(payloadPointer(enc('not json'))).toBe('pointer=(none)')
    expect(payloadPointer(enc(JSON.stringify({ piece: 42 })))).toBe('pointer=(none)')
  })
})

describe('arkiv patch args', () => {
  it('whole-record rewrites ride attributes on set (patch ignores attributes)', async () => {
    // Live incident: updateEntity passed `attributes` to patchEntity,
    // which the SDK silently ignores — three green txs, stale attrs.
    const { patchArgsForUpdate } = await import('../src/arkiv.ts')
    const tagged = { grp: { tag: 'str' }, gate_type: { tag: 'i32' } }
    const args = patchArgsForUpdate({
      key: '0xabc' as `0x${string}`,
      payload: new TextEncoder().encode('{}'),
      contentType: 'application/json',
      attributes: tagged,
    })
    expect(args).toMatchObject({ entityKey: '0xabc', contentType: 'application/json' })
    expect(args.set).toBe(tagged)
    expect('attributes' in args).toBe(false)
  })
})

describe('arkiv UX: schemas, renderers, tool validation, and error classification', () => {
  it('UPDATE_RESULT_SCHEMA validates { txHash } and rejects undeclared keys', () => {
    expect(validateJsonSchemaValue(UPDATE_RESULT_SCHEMA, { txHash: '0xabc' }, 'value')).toEqual([])
    expect(validateJsonSchemaValue(UPDATE_RESULT_SCHEMA, { txHash: '0xabc', extra: 1 }, 'value').length).toBeGreaterThan(0)
  })

  it('renders create, replay, update, batch, and query outputs with actionable next steps', () => {
    const created = renderArkivCreate(
      { attributes: { grp: 'haven.video.full', title: 'Premiere' } },
      { key: '0x1111', owner: '0x2222', txHash: '0xaaaa' },
    )[0]!.text
    expect(created).toContain('0x1111: created (haven.video.full "Premiere") tx 0xaaaa')
    expect(created).toContain('arkiv_query')

    const replayed = renderArkivCreate(
      { attributes: { grp: 'haven.video.full' } },
      { key: '0x1111', owner: '0x2222', txHash: 'unknown:verified-by-query:0x1111' },
    )[0]!.text
    expect(replayed).toContain('already committed')
    expect(replayed).toContain('unknown:verified-by-query:0x1111')

    const updated = renderArkivUpdate(
      { key: '0x1111', attributes: { grp: 'haven.audio.full', title: 'Track 1' }, expiresIn: 7200 },
      { txHash: '0xbbbb' },
    )[0]!.text
    expect(updated).toContain('0x1111: updated (haven.audio.full "Track 1") tx 0xbbbb, expiry extended 7200s')
    expect(updated).toContain('arkiv_query')

    const batched = renderArkivBatch(
      { entities: [{ attributes: { grp: 'haven.video.drip.part' } }, { attributes: { grp: 'haven.video.drip.part' } }] },
      [{ key: '0x1', txHash: '0xtx' }, { key: '0x2', txHash: '0xtx' }],
    )[0]!.text
    expect(batched).toContain('Created 2 Arkiv entities (tx 0xtx)')
    expect(batched).toContain('0x1: created tx 0xtx (haven.video.drip.part)')
    expect(batched).toContain('arkiv_query')

    const emptyQuery = renderArkivQuery({ where: { grp: 'haven.video.full', gate_type: 3 } }, [])[0]!.text
    expect(emptyQuery).toContain('No Arkiv entities matched')
    expect(emptyQuery).toContain('type-exact')

    const hitQuery = renderArkivQuery(
      { where: { grp: 'haven.video.full' }, limit: 1 },
      [{ key: '0xabc', attributes: { grp: 'haven.video.full', title: 'Demo', gate_type: 3, gate_token: '0x01' }, payloadBytes: 64 }],
    )[0]!.text
    expect(hitQuery).toContain('Found 1 Arkiv entity')
    expect(hitQuery).toContain('reached limit=1')
    expect(hitQuery).toContain('[v3 gate 0x01]')
    expect(hitQuery).toContain('arkiv_update_entity')
  })

  it('classifies rate-limit, gas, nonce, network, and revert errors with recovery hints', () => {
    expect(classifyArkivError('createEntity', 'https://rpc.rabdi.test', new Error('HTTP 429 Too Many Requests')).message)
      .toContain('accessKeyRef')
    expect(classifyArkivError('createEntity', 'https://rpc.rabdi.test', new Error('insufficient funds for gas')).message)
      .toContain('signer wallet balance')
    expect(classifyArkivError('updateEntity', 'https://rpc.rabdi.test', new Error('nonce too low')).message)
      .toContain('arkiv_query')
    expect(classifyArkivError('createEntity', 'https://rpc.rabdi.test', new Error('fetch failed ECONNREFUSED')).message)
      .toContain('rpc.rabdi.test')
    expect(classifyArkivError('updateEntity', 'https://rpc.rabdi.test', new Error('execution reverted')).message)
      .toContain('reverted on-chain')
  })

  it('validates system query filters ($key, $owner, $expiresAt) before hitting SDK', () => {
    expect(() => normalizeHavenWhere({ $key: 'not-a-key' })).toThrow(/32-byte entity key/)
    expect(() => normalizeHavenWhere({ $owner: '0x123' })).toThrow(/0x address/)
    expect(() => normalizeHavenWhere({ $expiresAt: 'soon' })).toThrow(/non-negative integer/)
    const ownerFilter = normalizeHavenWhere({ $owner: `0x${'AB'.repeat(20)}` }).$owner as { type: string; value: string }
    expect(ownerFilter.type).toBe('addr')
    expect(ownerFilter.value.toLowerCase()).toBe(`0x${'ab'.repeat(20)}`)
  })

  it('registers progressive-disclosure tools and validates update/query/file-read inputs cleanly', async () => {
    const tools = new Map<string, any>()
    let runtime: any
    const ctx: any = {
      provide: (_k: string, v: unknown) => { runtime = v },
      effect: (fn: () => void) => { fn() },
      emit: vi.fn(),
      reflect: { get: () => undefined },
      tools: { register: (t: any) => { tools.set(t.name, t); return () => {} } },
    }
    apply(ctx, { wallet: 'agent', privateKeyRef: 'ARKIV_KEY', rpcUrl: 'https://rpc.rabdi.test', chainId: 8453 })

    expect([...tools.keys()].sort()).toEqual([
      'arkiv_create_entities',
      'arkiv_create_entity',
      'arkiv_query',
      'arkiv_update_entity',
    ])
    for (const tool of tools.values()) {
      expect(tool.description).toMatch(/Next:|Returns/)
    }

    // Reject malformed key, missing path/payload, invalid limit, and missing file before touching backend.
    const updateTool = tools.get('arkiv_update_entity')
    await expect(updateTool.execute({ key: 'bad-key', payload: '{}', contentType: 'application/json', attributes: {} }))
      .rejects.toThrow(/valid 0x entity key/)
    await expect(updateTool.execute({ key: '0x1234', contentType: 'application/json', attributes: {} }))
      .rejects.toThrow(/exactly one of path or payload/)

    const createTool = tools.get('arkiv_create_entity')
    await expect(createTool.execute({ path: '/nonexistent/arkiv-payload-missing.json', contentType: 'application/json', attributes: {} }))
      .rejects.toThrow(/cannot read payload file.*ENOENT/i)

    const queryTool = tools.get('arkiv_query')
    await expect(queryTool.execute({ limit: 0 })).rejects.toThrow(/positive integer/)
    await expect(queryTool.execute({ limit: -5 })).rejects.toThrow(/positive integer/)
    expect(runtime).toBeDefined()
  })
})
