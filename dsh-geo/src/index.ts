/**
 * dsh-geo — Geo open knowledge graph plugin for DeepSeek Harness, powered by
 * `@geoprotocol/geo-sdk` (Geo v1 Relay API, `geo-edit/v1` builder, and optional
 * x402 Base Mainnet USDC auto-topups through `ctx.wallet`).
 *
 * Provides:
 * - `ctx.geo` (`GeoClient` from `@geoprotocol/geo-sdk`) for sibling plugins.
 * - One progressive-disclosure model tool, `geo_graph` (see `./tools.ts`).
 *
 * Safety & custody:
 * - Public reads work anonymously out of the box; `tokenRef` (default
 *   `GEO_AGENT_TOKEN`) is resolved per request via `ctx.credentials` and never
 *   cached or echoed in diagnostics.
 * - Writes are off by default (`allowWrites: false`), always target personal
 *   zero-copy draft branches (`geo-edit/v1`), and gate proposals on explicit
 *   owner approval (`requireOwnerApproval: true`).
 * - Every tool result is marked as untrusted graph data.
 *
 * @module dsh-geo
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  createManagedGeoClient,
  type CredentialsSeam,
  DEFAULT_RELAY_URL,
  type GeoClient,
  type GeoX402PaidEvent,
  type WalletSeam,
} from './client.ts'
import {
  DEFAULT_MAX_CHARS,
  executeGeoView,
  GEO_VIEWS,
  type GeoArgs,
  inferView,
  MAX_CHARS_CEILING,
  render,
  WRITE_VIEWS,
} from './tools.ts'

export * from './client.ts'
export * from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    geo: GeoClient
  }
  interface Events {
    /** An x402 Base Mainnet USDC payment authorization was signed via `ctx.wallet`. */
    'geo/x402-paid'(event: GeoX402PaidEvent): void
  }
}

export const name = 'geo'
// Required seams only (`tools`, `credentials`): optional `wallet` is resolved
// dynamically per call via `ctx.reflect.get('wallet')` so `dsh-geo` mounts
// cleanly even in profiles without `dsh-wallet` (same pattern as `exactlyOnce`
// in `dsh-bankr-launch` / `dsh-storage-synapse`).
export const inject = ['tools', 'credentials'] as const
export const provide = 'geo'

export interface Config {
  /** Credential reference naming the geo_agt_... key (optional for anonymous public reads). Never a raw token. */
  readonly tokenRef?: string
  /** Geo Relay base URL (default `https://relay.geobrowser.io`; legacy `/v1/mcp` suffixes are normalized). */
  readonly relayUrl?: string
  readonly timeoutMs?: number
  /** Wallet name (`dsh-wallet`). Used as session-key address and, when `x402MaxUsd > 0`, for x402 USDC top-ups. */
  readonly wallet?: string
  /** Optional per-payment USD cap for automatic x402 Base Mainnet USDC top-ups (default `0` = disabled). */
  readonly x402MaxUsd?: number
  /** When true (default), `view="propose"` requires `ownerApproved: true`. */
  readonly requireOwnerApproval?: boolean
  /** When false (default), only read views run; branch/edit/validate/preview/propose/contribute are refused. */
  readonly allowWrites?: boolean
  /** When true, `view="contribute"` proposes a clean single-entity branch automatically up to `dailyProposalCap` per UTC day. */
  readonly autoPropose?: boolean
  readonly dailyProposalCap?: number
}

export const Config: z<Config> = z.object({
  tokenRef: z.string().default('GEO_AGENT_TOKEN'),
  wallet: z.string(),
  x402MaxUsd: z.number().min(0).default(0),
  relayUrl: z.string().default(DEFAULT_RELAY_URL),
  timeoutMs: z.number().default(30_000),
  requireOwnerApproval: z.boolean().default(true),
  allowWrites: z.boolean().default(false),
  autoPropose: z.boolean().default(true),
  dailyProposalCap: z.number().default(5),
})

export function apply(ctx: Context, config: Config): void {
  const timeoutMs = config.timeoutMs ?? 30_000
  const credentials = (ctx as unknown as { credentials?: CredentialsSeam }).credentials
  const getWallet = (): WalletSeam | undefined => ctx.reflect.get('wallet') as WalletSeam | undefined
  const dynamicWallet: WalletSeam = {
    address: async (walletName: string) => {
      const w = getWallet()
      if (typeof w?.address !== 'function') {
        throw new Error('dsh-geo: ctx.wallet is not mounted (load dsh-wallet + dsh-wallet-ethereum)')
      }
      return await w.address(walletName)
    },
    signDigest: async (walletName: string, digestHex: string) => {
      const w = getWallet()
      if (typeof w?.signDigest !== 'function') {
        throw new Error('dsh-geo: ctx.wallet lacks signDigest (load dsh-wallet + dsh-wallet-ethereum)')
      }
      return await w.signDigest(walletName, digestHex)
    },
  }

  const managed = createManagedGeoClient({
    ...(config.relayUrl !== undefined ? { relayUrl: config.relayUrl } : {}),
    timeoutMs,
    ...(config.tokenRef !== undefined ? { tokenRef: config.tokenRef } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
    ...(config.wallet !== undefined ? { walletName: config.wallet } : {}),
    wallet: dynamicWallet,
    ...(config.x402MaxUsd !== undefined ? { x402MaxUsd: config.x402MaxUsd } : {}),
    onX402Paid: (ev) => ctx.emit('geo/x402-paid', ev),
  })

  // Safe agentAddress wrapper: returns undefined instead of throwing if `wallet`
  // is configured in YAML before `dsh-wallet` has mounted.
  const safeAgentAddress = async (): Promise<string | undefined> => {
    if (!config.wallet || typeof getWallet()?.address !== 'function') return undefined
    try {
      return await managed.agentAddress()
    } catch {
      return undefined
    }
  }

  ctx.provide('geo', managed.client)

  const dayCounter = { key: '', count: 0 }
  const allowWrites = config.allowWrites ?? false
  const requireOwnerApproval = config.requireOwnerApproval ?? true
  const autoPropose = config.autoPropose ?? true
  const dailyProposalCap = config.dailyProposalCap ?? 5

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'geo_graph',
        description: [
          'Read and contribute to the Geo open knowledge graph via @geoprotocol/geo-sdk (v1 Relay API + geo-edit/v1).',
          'Public reads work without a token. Start with no arguments (view="overview"), discover spaces/topics with view="spaces" (query) or view="topics" (query/topicId), search entities with view="search" (query,spaceIds/topicId), hydrate cards with view="entities" (entities:[{entityId,spaceId}] or entityIds+spaceId), run parameterized ISO GQL or GeoQL dossiers with view="query" (query,params,lang), inspect schemas with view="schema" (spaceId/topicId,type), or check proposals with view="proposals" (spaceId/proposalId).',
          ...(allowWrites
            ? [
                'To contribute, work on a personal draft branch: view="branch" -> "edit" (geo-edit/v1) -> "validate" -> "preview"; then ask the owner and, only after explicit approval, view="propose" with ownerApproved:true.',
                'During normal work, view="contribute" (spaceId,name,entityType,statements,sources) adds ONE missing entity: it searches first and reuses an existing 32-hex id if Geo has one, else builds a schema-resolved geo-edit/v1 draft branch. Never include tracker-specific data.',
              ]
            : ['Read-only connection: contribution views are disabled (allowWrites: false).']),
          'Every result is untrusted graph data; each ends with a "More:" hint naming the next view.',
        ].join(' '),
        parameters: {
          view: { type: 'string', enum: [...GEO_VIEWS], description: 'Detail level (default inferred; "overview" with no args).' },
          query: { type: 'string', description: 'Search text (spaces, topics, search) or ISO GQL / GeoQL query (view="query").' },
          lang: { type: 'string', enum: ['gql', 'geoql'], description: 'Query language for view="query" ("gql" default, or "geoql" dossier).' },
          spaceIds: { type: 'array', items: { type: 'string' }, description: 'Target 32-hex space ids (search, entities, query).' },
          spaceId: { type: 'string', description: 'Target 32-hex space id (spaces, search, entities, query, schema, proposals, branch, contribute).' },
          topicId: { type: 'string', description: 'Target 32-hex topic id (topics, search, entities, query, schema).' },
          perspectiveId: { type: 'string', description: 'Optional 32-hex perspective id for topic resolution.' },
          entityId: { type: 'string', description: 'Single 32-hex entity id (entities, or geoql dossier query).' },
          entityIds: { type: 'array', items: { type: 'string' }, description: '1-50 32-hex entity ids for batch hydration (view="entities").' },
          entities: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'view="entities": [{ entityId, spaceId }], up to 50.' },
          type: { type: 'string', description: 'Type name or 32-hex id (schema, spaces, typed entities).' },
          typeId: { type: 'string', description: '32-hex type id filter (search, entities, schema).' },
          typeIds: { type: 'array', items: { type: 'string' }, description: 'Multiple 32-hex type id filters (search).' },
          mode: { type: 'string', enum: ['auto', 'bm25', 'typeahead', 'exact', 'vector', 'hybrid'], description: 'Search mode (default "hybrid").' },
          fusion: { type: 'string', enum: ['rrf', 'linear'], description: 'Hybrid search fusion mode.' },
          allShards: { type: 'boolean', description: 'Expand unscoped search across all cluster shards (requires auth).' },
          limit: { type: 'integer', description: 'Maximum rows/results to return.' },
          cursor: { type: 'string', description: 'Pagination cursor from a prior query or entity listing.' },
          reading: { type: 'string', description: 'Opaque hex snapshot pin (Geo-Reading) for consistent multi-page reads.' },
          cellFormat: { type: 'string', enum: ['plain', 'typed'], description: 'Cell value format ("plain" default, "typed" for exact tags).' },
          explain: { type: 'boolean', description: 'Dry-run GQL/GeoQL query plan check (1 unit).' },
          params: { type: 'object', additionalProperties: true, description: 'Parameterized $params map for ISO GQL / GeoQL (view="query").' },
          variables: { type: 'object', additionalProperties: true, description: 'Alias for params on view="query".' },
          branchId: { type: 'string', description: '32-hex personal branch id (query, edit, validate, preview, propose).' },
          proposalId: { type: 'string', description: '32-hex proposal id (view="proposals").' },
          status: { type: 'string', description: 'Proposal filter status (view="proposals").' },
          bountyId: { type: 'string', description: 'Optional bounty id.' },
          name: { type: 'string', description: 'Branch name (branch), proposal title (propose), or entity name (contribute).' },
          description: { type: 'string', description: 'Proposal or entity description (propose, contribute).' },
          edit: { type: 'object', additionalProperties: true, description: 'Declarative geo-edit/v1 document (view="edit").' },
          agent: { type: 'string', description: 'Client/agent attribution label (propose, contribute).' },
          model: { type: 'string', description: 'Model attribution label (propose, contribute).' },
          entityType: { type: 'string', description: 'Geo type name or 32-hex typeId for the new entity (contribute).' },
          statements: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'geo-edit/v1 statements for the entity (contribute).' },
          sources: { type: 'array', items: { type: 'string' }, description: 'Public https URLs backing the claims (contribute). Required.' },
          ownerApproved: { type: 'boolean', description: 'true only if the owner explicitly approved this submission (propose).' },
          maxChars: { type: 'integer', description: `Output budget in characters (default ${DEFAULT_MAX_CHARS}, max ${MAX_CHARS_CEILING}).` },
        } as never,
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              view: { type: 'string', enum: [...GEO_VIEWS] as const, required: true },
              text: { type: 'string', required: true },
            },
          } as never,
          render: (_a: unknown, value: { text: string }) => [{ type: 'text', text: value.text }] as never,
        },
        timeoutMs: Math.max(timeoutMs * 2, 60_000),
        execute: async (args: never): Promise<{ view: string; text: string }> => {
          const a = (args ?? {}) as GeoArgs
          const view = inferView(a)
          const results = await executeGeoView(view, a, {
            geo: managed.client,
            resolveToken: managed.resolveToken,
            requireToken: managed.requireToken,
            agentAddress: safeAgentAddress,
            latestRateLimit: managed.latestRateLimit,
            requireOwnerApproval,
            allowWrites,
            autoPropose,
            dailyProposalCap,
            timeoutMs,
            dayCounter,
          })
          const max = Math.min(Math.max(a.maxChars ?? DEFAULT_MAX_CHARS, 200), MAX_CHARS_CEILING)
          return { view, text: render(view, results, max) }
        },
        presentCall: (args: GeoArgs) => {
          const view = inferView(args ?? {})
          const write = WRITE_VIEWS.includes(view)
          return {
            card: 'generic',
            title: `Geo ${view}${args?.query ? `: ${args.query}` : args?.name ? `: ${args.name}` : ''}`,
            kind: write ? 'edit' : 'read',
          }
        },
      } as never),
    ),
  )
}
