import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as geoPlugin from '../src/index.ts'
import {
  buildEdit,
  checkViewArgs,
  clip,
  createManagedGeoClient,
  easiestBounties,
  executeGeoView,
  filterSchema,
  findExisting,
  GEO_VIEWS,
  type GeoSpaceSchema,
  hint,
  inferView,
  internals,
  isReady,
  normalizeEdit,
  normalizeRelayUrl,
  pick,
  render,
  UNTRUSTED_NOTE,
  validateTokenRef,
} from '../src/index.ts'

const SPACE_ID = '0008d0569b9346078749c325fbe8103b'
const TOPIC_ID = '8cb0a2b4adbf4627aa080cec5112099a'
const ENTITY_ID = '9cecb6d1dfa9478796b994412070de00'
const BRANCH_ID = '11111111222243338444555555555555'
const PROPOSAL_ID = 'aaaaaaaa222243338444bbbbbbbbbbbb'
const ARTIST_TYPE_ID = 'e059a29e6f6b437bbc15c7983d078c0d'
const GENRE_PROP_ID = '59211016cb3b438ea8ba6daf7c015de7'
const YEAR_PROP_ID = 'cac25b85644240b29b499b4d189d7d75'
const GENRE_TARGET_ID = 'f09fbab2535e40d281e02e43bcaad6ff'

const SAMPLE_SCHEMA: GeoSpaceSchema = {
  spaceId: SPACE_ID,
  types: [
    {
      id: ARTIST_TYPE_ID,
      name: 'Musical Artist',
      aliases: ['Artist'],
      properties: [
        { id: GENRE_PROP_ID, name: 'Genre' },
        { id: YEAR_PROP_ID, name: 'Formed Year' },
      ],
    },
  ],
  properties: [
    { id: GENRE_PROP_ID, name: 'Genre', valueType: 'reference', targetTypes: [] },
    { id: YEAR_PROP_ID, name: 'Formed Year', valueType: 'integer', targetTypes: [] },
  ],
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

afterEach(() => vi.restoreAllMocks())

describe('@geoprotocol/geo-sdk client & credential hygiene', () => {
  it('normalizes relay URLs including legacy /v1/mcp suffixes', () => {
    expect(normalizeRelayUrl()).toBe('https://relay.geobrowser.io')
    expect(normalizeRelayUrl('https://relay.geobrowser.io/v1/mcp')).toBe('https://relay.geobrowser.io')
    expect(normalizeRelayUrl('https://relay.geobrowser.io/v1/')).toBe('https://relay.geobrowser.io')
    expect(normalizeRelayUrl('https://custom.relay.example/subpath/v1/mcp/')).toBe(
      'https://custom.relay.example/subpath',
    )
  })

  it('rejects raw geo_agt_ secrets pasted into tokenRef without echoing them', () => {
    expect(validateTokenRef(undefined)).toBeUndefined()
    expect(validateTokenRef('GEO_AGENT_TOKEN')).toBe('GEO_AGENT_TOKEN')
    const secret = 'geo_agt_super_secret_token_value_123456'
    let caught: Error | undefined
    try {
      validateTokenRef(secret)
    } catch (err) {
      caught = err as Error
    }
    expect(caught).toBeDefined()
    expect(caught!.message).toContain('not a credential reference')
    expect(caught!.message).not.toContain(secret)
  })

  it('supports anonymous public reads when tokenRef is unconfigured, and per-call bearer auth when bound', async () => {
    let currentSecret: string | undefined
    const managed = createManagedGeoClient({
      relayUrl: 'https://relay.test/v1/mcp',
      tokenRef: 'GEO_AGENT_TOKEN',
      credentials: {
        resolve: async () => (currentSecret ? { value: currentSecret } : undefined),
      },
    })
    expect(managed.relayUrl).toBe('https://relay.test')

    const spy = vi.spyOn(internals, 'fetch').mockImplementation(async () =>
      jsonResponse(
        { scope: 'public', spaces: [{ id: SPACE_ID, name: 'Companies' }], totalCached: 1 },
        200,
        { 'geo-query-cost': '1', 'geo-credits-remaining': '999' },
      ),
    )

    // 1. Anonymous call: no Authorization header, public read succeeds!
    const anon = await managed.client.spaces.listPublic({ limit: 1 })
    expect(anon.spaces[0]?.id).toBe(SPACE_ID)
    const anonHeaders = (spy.mock.calls[0]![1]?.headers ?? {}) as Record<string, string>
    expect(anonHeaders.Authorization).toBeUndefined()
    expect(managed.latestRateLimit()?.queryCost).toBe(1)

    // 2. Rotated/bound credential reaches the very next operation without restart.
    currentSecret = 'geo_agt_live_secret_99'
    await managed.client.spaces.listPublic({ limit: 1 })
    const authHeaders = (spy.mock.calls[1]![1]?.headers ?? {}) as Record<string, string>
    expect(authHeaders.Authorization).toBe('Bearer geo_agt_live_secret_99')
  })

  it('reports 401 and GQL query refusals clearly without leaking bearer secrets', async () => {
    const secret = 'geo_agt_top_secret_token'
    const managed = createManagedGeoClient({
      relayUrl: 'https://relay.test',
      tokenRef: 'GEO_AGENT_TOKEN',
      credentials: { resolve: async () => ({ value: secret }) },
    })
    const deps = {
      geo: managed.client,
      resolveToken: managed.resolveToken,
      requireToken: managed.requireToken,
      agentAddress: managed.agentAddress,
      requireOwnerApproval: true,
      allowWrites: false,
      autoPropose: true,
      dailyProposalCap: 5,
      timeoutMs: 1_000,
      dayCounter: { key: '', count: 0 },
    }

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'unauthorized', message: `bad token ${secret}` }, 401),
    )
    let err401: Error | undefined
    try {
      await executeGeoView('search', { query: 'test' }, deps)
    } catch (e) {
      err401 = e as Error
    }
    expect(err401).toBeDefined()
    expect(err401!.message).toContain('401')
    expect(err401!.message).not.toContain(secret)

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        {
          error: 'query_refused',
          category: 'DefiniteRefusal',
          code: 'MalformedRequest',
          codeNumber: 80,
          span: { start: 9, end: 17, excerpt: 'Organizn' },
          hint: 'Unknown type identifier',
          didYouMean: ['Organization', 'Organism'],
        },
        422,
      ),
    )
    let err422: Error | undefined
    try {
      await executeGeoView(
        'query',
        { query: 'MATCH (n:Organizn) RETURN n LIMIT 1', spaceId: SPACE_ID },
        deps,
      )
    } catch (e) {
      err422 = e as Error
    }
    expect(err422).toBeDefined()
    expect(err422!.message).toContain('DefiniteRefusal')
    expect(err422!.message).toContain('Organization')
    expect(err422!.message).not.toContain(secret)
  })

  it('signs x402 Base Mainnet USDC EIP-3009 challenges through ctx.wallet.signDigest within x402MaxUsd', async () => {
    const { privateKeyToAccount } = await import('viem/accounts')
    // Use viem's secp256k1 raw hash signing via account.sign({ hash }) to simulate dsh-wallet's signDigest.
    const pk = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
    const account = privateKeyToAccount(pk)

    const paidEvents: unknown[] = []
    const managed = createManagedGeoClient({
      relayUrl: 'https://relay.test',
      walletName: 'agent',
      wallet: {
        address: async () => account.address,
        signDigest: async (_name, digestHex) => ({
          address: account.address,
          signature: await account.sign({ hash: digestHex as `0x${string}` }),
        }),
      },
      x402MaxUsd: 2, // $2 cap
      onX402Paid: (ev) => paidEvents.push(ev),
    })

    const spy = vi.spyOn(internals, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'payment_required',
            x402Version: 2,
            accepts: [
              {
                scheme: 'exact',
                network: 'eip155:8453',
                maxAmountRequired: '1000000', // $1.00 USDC (6 decimals)
                asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
                payTo: '0x1111111111111111111111111111111111111111',
                resource: '/v1/search',
              },
            ],
          },
          402,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ query: 'geo', spaceId: null, results: [{ id: ENTITY_ID, spaceId: SPACE_ID, score: 1, snippet: null }] }),
      )

    const hits = await managed.client.search({ query: 'geo' })
    expect(hits.results).toHaveLength(1)
    expect(spy).toHaveBeenCalledTimes(2)
    const retryHeaders = (spy.mock.calls[1]![1]?.headers ?? {}) as Record<string, string>
    expect(retryHeaders['PAYMENT-SIGNATURE']).toBeTruthy()
    expect(paidEvents).toHaveLength(1)
  })
})

describe('progressive disclosure & declarative geo-edit/v1 authoring', () => {
  it('refuses write views when allowWrites is false and allows all read views', () => {
    for (const v of ['branch', 'edit', 'validate', 'preview', 'propose', 'contribute'] as const) {
      expect(() =>
        checkViewArgs(
          v,
          { spaceId: SPACE_ID, name: 'n', branchId: BRANCH_ID, edit: {}, entityType: 'T', sources: ['https://a.b'] },
          true,
          false,
        ),
      ).toThrow('read-only')
    }
    for (const v of ['overview', 'spaces', 'topics', 'bounties', 'schema'] as const) {
      expect(() => checkViewArgs(v, {}, true, false)).not.toThrow()
    }
    expect(() => checkViewArgs('search', { query: 'q' }, true, false)).not.toThrow()
  })

  it('defaults to overview and infers views from arguments (including GQL queries, topics, proposals)', () => {
    expect(inferView({})).toBe('overview')
    expect(inferView({ query: 'aphex twin' })).toBe('search')
    expect(inferView({ query: 'MATCH (n:Company) RETURN n LIMIT 5' })).toBe('query')
    expect(inferView({ topicId: TOPIC_ID })).toBe('topics')
    expect(inferView({ proposalId: PROPOSAL_ID })).toBe('proposals')
    expect(inferView({ spaceId: SPACE_ID, type: 'Musical Artist' })).toBe('schema')
    expect(inferView({ branchId: BRANCH_ID, edit: {} })).toBe('edit')
    expect(inferView({ entityIds: [ENTITY_ID], spaceId: SPACE_ID })).toBe('entities')
  })

  it('every view has a More: hint and clips untrusted output cleanly', () => {
    for (const v of GEO_VIEWS) expect(hint(v)).toMatch(/^More:/)
    expect(() => checkViewArgs('search', {}, true)).toThrow('requires `query`')
    expect(clip('x'.repeat(50), 10)).toContain('40 more chars cut')
    const out = render('search', [{ hits: 'y'.repeat(5000) }], 300)
    expect(out.length).toBeLessThan(950)
    expect(out).toContain('More: view="entities"')
    expect(out).toContain(UNTRUSTED_NOTE)
  })

  it('overview renders live allotment credits in USD, wallet address, and easy bounties', () => {
    const bounties = [
      { title: 'big', difficulty: 'Easy', targetEntityCount: 9, points: 1 },
      { title: 'small', difficulty: 'Easy', targetEntityCount: 1, points: 1 },
      { title: 'hard', difficulty: 'Hard', targetEntityCount: 1 },
      { title: 'full', difficulty: 'Easy', targetEntityCount: 1, submissionCount: 5, maxSubmissions: 5 },
      { title: 'med', difficulty: 'Medium', targetEntityCount: 2, points: 999 },
    ]
    expect(easiestBounties(bounties).map((b) => b.title)).toEqual(['small', 'big', 'med'])
    const text = render(
      'overview',
      [
        { relayUrl: 'https://relay.geobrowser.io', billing: { freeRemaining: 250_000, creditsRemaining: 0, unitsPerUsd: 100_000 } },
        bounties,
        { sessionKeyAddress: '0xabc' },
      ],
      2500,
    )
    expect(text).toContain('0xabc')
    expect(text).toContain('$2.50')
    expect(text).toContain('1. small')
    expect(render('overview', [{ ok: 1 }, [], { sessionKeyAddress: null }], 2000)).toContain('not configured')
  })

  it('gates proposals on owner approval', () => {
    expect(() => checkViewArgs('propose', { branchId: BRANCH_ID, name: 'Add X' }, true)).toThrow(
      'owner approval required',
    )
    expect(() =>
      checkViewArgs('propose', { branchId: BRANCH_ID, name: 'Add X', ownerApproved: true }, true),
    ).not.toThrow()
    expect(() => checkViewArgs('propose', { branchId: BRANCH_ID, name: 'Add X' }, false)).not.toThrow()
  })

  it('builds canonical geo-edit/v1 payloads via createEdit(), resolving schema names and upgrading legacy ops', () => {
    const edit = buildEdit(
      {
        name: 'Aphex Twin',
        description: 'Electronic musician.',
        entityType: 'Musical Artist',
        statements: [
          { property: 'Genre', op: 'add', target: GENRE_TARGET_ID },
          { property: 'Formed Year', value: 1985 },
          { property: 'sys.ValidFrom', value: '1985-01-01', valueType: 'date' },
        ],
      },
      SAMPLE_SCHEMA,
    )
    expect(edit.format).toBe('geo-edit/v1')
    const item = edit.entities.$item!
    expect(item.types).toEqual([ARTIST_TYPE_ID])
    expect(item.name).toBe('Aphex Twin')
    expect(item.statements).toEqual([
      { property: GENRE_PROP_ID, op: 'put', target: GENRE_TARGET_ID },
      { property: YEAR_PROP_ID, value: 1985, valueType: 'integer' },
      { property: 'sys.ValidFrom', value: '1985-01-01', valueType: 'date' },
    ])

    // Legacy geo-graph-edit/v1 upgrade: remove + statementId -> op:'deactivate', url -> text
    const stmtId = 'dddddddd222243338444eeeeeeeeeeee'
    const upgraded = normalizeEdit(
      {
        format: 'geo-graph-edit/v1',
        entities: {
          [ENTITY_ID]: {
            statements: [
              { property: GENRE_PROP_ID, remove: true, statementId: stmtId },
              { property: YEAR_PROP_ID, value: 'https://example.org', valueType: 'url' },
            ],
          },
        },
      },
      SAMPLE_SCHEMA,
    )
    expect(upgraded.format).toBe('geo-edit/v1')
    expect(upgraded.entities[ENTITY_ID]?.statements).toEqual([
      { property: GENRE_PROP_ID, op: 'deactivate', statementId: stmtId },
      { property: YEAR_PROP_ID, value: 'https://example.org', valueType: 'text' },
    ])
  })

  it('contribute: enforces public https sources, blocks tracker properties, reuses existing entities, and runs branch->edit->diff->propose via GeoClient', async () => {
    const base = { spaceId: SPACE_ID, name: 'Aphex Twin', entityType: 'Musical Artist' }
    expect(() => checkViewArgs('contribute', base, true)).toThrow('sources')
    expect(() => checkViewArgs('contribute', { ...base, sources: ['http://insecure.example'] }, true)).toThrow('sources')
    expect(() =>
      checkViewArgs(
        'contribute',
        {
          ...base,
          sources: ['https://musicbrainz.org/artist/1'],
          statements: [{ property: 'Torrent Group ID', value: '1' }],
        },
        true,
      ),
    ).toThrow('tracker-specific')

    expect(findExisting({ results: [{ id: ENTITY_ID, name: 'aphex twin' }] }, 'Aphex Twin')).toBe(ENTITY_ID)
    expect(pick({ branch: { branchId: BRANCH_ID } }, 'branchId')).toBe(BRANCH_ID)
    expect(isReady({ diff: { changes: [{ entityId: ENTITY_ID }] } })).toBe(true)
    expect(isReady({ readyToPropose: false })).toBe(false)

    // Full end-to-end contribute run over GeoClient HTTP routes
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    vi.spyOn(internals, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.endsWith('/v1/search')) return jsonResponse({ query: 'Aphex Twin', spaceId: SPACE_ID, results: [] })
      if (url.endsWith(`/v1/spaces/${SPACE_ID}/schema`)) return jsonResponse(SAMPLE_SCHEMA)
      if (url.endsWith(`/v1/spaces/${SPACE_ID}/branches`)) {
        return jsonResponse({ id: BRANCH_ID, spaceId: SPACE_ID, name: 'Aphex Twin', visibility: 'personal', headVersionSeq: 0 })
      }
      if (url.endsWith(`/v1/branches/${BRANCH_ID}/edits`)) {
        return jsonResponse({ headSeq: 1, statementCount: 2 })
      }
      if (url.includes(`/v1/branches/${BRANCH_ID}/diff`)) {
        return jsonResponse({ changes: [{ entityId: ENTITY_ID, op: 'create' }] })
      }
      if (url.endsWith(`/v1/branches/${BRANCH_ID}/save`)) {
        return jsonResponse({ versionSeq: 1 })
      }
      if (url.endsWith(`/v1/branches/${BRANCH_ID}/proposals`)) {
        return jsonResponse({ id: PROPOSAL_ID, branchId: BRANCH_ID, title: 'Add Aphex Twin', status: 'open' })
      }
      return jsonResponse({})
    })

    const managed = createManagedGeoClient({
      relayUrl: 'https://relay.test',
      tokenRef: 'GEO_AGENT_TOKEN',
      credentials: { resolve: async () => ({ value: 'geo_agt_valid' }) },
    })

    const out = await executeGeoView(
      'contribute',
      {
        ...base,
        sources: ['https://musicbrainz.org/artist/f22942a1-6f70-4f48-866e-238cb2308fbd'],
        statements: [{ property: 'Genre', op: 'put', target: GENRE_TARGET_ID }],
      },
      {
        geo: managed.client,
        resolveToken: managed.resolveToken,
        requireToken: managed.requireToken,
        agentAddress: managed.agentAddress,
        requireOwnerApproval: true,
        allowWrites: true,
        autoPropose: true,
        dailyProposalCap: 5,
        timeoutMs: 5_000,
        dayCounter: { key: '', count: 0 },
      },
    )

    expect(out[0]).toMatchObject({
      outcome: 'proposed',
      branchId: BRANCH_ID,
      proposal: { id: PROPOSAL_ID, status: 'open' },
    })
    const editCall = calls.find((c) => c.url.endsWith(`/v1/branches/${BRANCH_ID}/edits`))
    expect((editCall?.body as { edit: { format: string } })?.edit.format).toBe('geo-edit/v1')
  })

  it('mounts on Cordis, provides ctx.geo (GeoClient), and executes geo_graph through ToolRuntime', async () => {
    const { ToolCallId } = await import('@deepseek-ai/dsh-llm')
    const { checkSessionLog } = await import('@deepseek-ai/dsh-session')
    const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data')
    const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
    const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    const NativeToolRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
    const { default: ToolRuntime } = await import('@deepseek-ai/dsh-tools')
    const { MemoryCredentials } = await import('../../dsh-wallet/tests/helpers/memory-credentials.ts')

    class HarnessSessionData extends SessionDataService {
      protected override async createData(header: never, options: { seed: never; inheritedEventCount: never }) {
        return new ArraySessionData(
          checkSessionLog((header as { id: never }).id, header, options.seed, options.inheritedEventCount, 'snapshot'),
          this,
        )
      }
      override async open(): Promise<never> {
        throw new Error('memory session data: open unsupported')
      }
    }

    const ctx = new Context()
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(HarnessSessionData)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(geoPlugin, { relayUrl: 'https://relay.test', allowWrites: false })

    expect(ctx.geo).toBeDefined()
    expect(ctx.geo.relayUrl).toBe('https://relay.test')

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        scope: 'public',
        spaces: [{ id: SPACE_ID, name: 'Companies' }],
        totalCached: 1,
      }),
    )

    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: ToolCallId('call-geo-1'),
          name: 'geo_graph',
          arguments: JSON.stringify({ view: 'spaces' }),
        },
      ],
      signal: new AbortController().signal,
    })
    const res = batch.results[0]!.result as unknown as {
      value?: { view: string; text: string }
      content?: Array<{ type: string; text?: string }>
    }
    const text = res.value?.text ?? res.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(res)
    expect(text).toContain('Companies')
    expect(text).toContain(UNTRUSTED_NOTE)
    // Read-only mount (allowWrites: false) must not bait the model into disabled write views.
    expect(text).not.toContain('view="branch"')
    expect(text).toContain('view="proposals"')
  })

  it('validates 32-hex IDs and positive limits early with actionable discovery hints', () => {
    expect(() => checkViewArgs('search', { query: 'test', spaceId: 'Music' }, true, true))
      .toThrow(/32-hex Geo ID.*view="spaces"/)
    expect(() => checkViewArgs('topics', { topicId: 'not-hex' }, true, true))
      .toThrow(/view="topics"/)
    expect(() => checkViewArgs('validate', { branchId: 'draft-1' }, true, true))
      .toThrow(/view="branch"/)
    expect(() => checkViewArgs('search', { query: 'test', limit: 0 }, true, true))
      .toThrow(/positive integer/)
  })

  it('renders clear empty-result guidance, schema fallback samples, status banners, and read-only hints', () => {
    const emptySearch = render('search', [{ query: 'obscure-band', results: [] }], 2000, { allowWrites: false })
    expect(emptySearch).toContain('No Geo entities matched "obscure-band"')
    expect(emptySearch).not.toContain('view="contribute"')

    const emptyBounties = render('bounties', [{ bounties: [] }], 2000, { allowWrites: false })
    expect(emptyBounties).toContain('No open Easy/Medium Geo bounties available')
    expect(emptyBounties).not.toContain('view="branch"')

    const readyPreview = render('preview', [{ branch: { id: BRANCH_ID }, diff: {}, readyToPropose: true }], 2000)
    expect(readyPreview).toContain(`Branch ${BRANCH_ID}: READY TO PROPOSE.`)

    const notReady = render('validate', [{ branch: { id: BRANCH_ID }, diff: { errors: ['missing name'] }, readyToPropose: false }], 2000)
    expect(notReady).toContain(`Branch ${BRANCH_ID}: NOT ready to propose`)

    const contribProposed = render('contribute', [{ outcome: 'proposed', branchId: BRANCH_ID, proposal: { id: PROPOSAL_ID } }], 2000)
    expect(contribProposed).toContain(`proposal ${PROPOSAL_ID}`)

    const schemaMiss = filterSchema(SAMPLE_SCHEMA, 'Nonexistent Type') as Record<string, unknown>
    expect(schemaMiss.note).toContain('No type matched "Nonexistent Type"')
    expect(schemaMiss.availableTypesSample).toEqual([{ id: ARTIST_TYPE_ID, name: 'Musical Artist' }])

    // Read-only hints never advertise view="branch".
    for (const v of ['spaces', 'entities', 'query', 'bounties', 'schema'] as const) {
      expect(hint(v, false)).not.toContain('view="branch"')
    }
  })

  it('classifies 402, 403, 404, and 429 relay failures with actionable recovery steps and secret scrubbing', async () => {
    const secret = 'geo_agt_sensitive_key_999'
    const managed = createManagedGeoClient({
      relayUrl: 'https://relay.test',
      tokenRef: 'GEO_AGENT_TOKEN',
      credentials: { resolve: async () => ({ value: secret }) },
    })
    const deps = {
      geo: managed.client,
      resolveToken: managed.resolveToken,
      requireToken: managed.requireToken,
      agentAddress: managed.agentAddress,
      requireOwnerApproval: true,
      allowWrites: true,
      autoPropose: true,
      dailyProposalCap: 5,
      timeoutMs: 1_000,
      dayCounter: { key: '', count: 0 },
    }

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'payment_required', message: `allotment empty for ${secret}` }, 402),
    )
    await expect(executeGeoView('search', { query: 'x' }, deps))
      .rejects.toThrow(/402 Payment Required.*x402MaxUsd/)

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'forbidden', message: `denied ${secret}` }, 403),
    )
    await expect(executeGeoView('search', { query: 'x' }, deps))
      .rejects.toThrow(/403 Forbidden.*tokenRef/)

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'not_found', message: 'space missing' }, 404),
    )
    await expect(executeGeoView('spaces', { spaceId: SPACE_ID }, deps))
      .rejects.toThrow(/404.*never guess hex IDs/)

    vi.spyOn(internals, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'rate_limited', message: `too fast ${secret}` }, 429, { 'retry-after': '12' }),
    )
    let err429: Error | undefined
    try {
      await executeGeoView('search', { query: 'x' }, deps)
    } catch (e) {
      err429 = e as Error
    }
    expect(err429?.message).toContain('429')
    expect(err429?.message).toContain('retry after 12s')
    expect(err429?.message).not.toContain(secret)
  })
})
