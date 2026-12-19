/**
 * dsh-geo — Geo open knowledge graph tools over the Geo Relay MCP.
 *
 * Registers ONE progressive-disclosure tool, `geo_graph` (see ./tools.ts),
 * the same shape as dsh-arr's `gazelle_music`. The bearer
 * token is a credential *reference* resolved per call via `ctx.credentials`
 * and dropped; results are wrapped as untrusted data; proposals are
 * owner-gated. Source of the behavior: https://geobrowser.io/join.txt
 * (2026-12-16), restated as code rather than agent prose.
 *
 * @module dsh-geo
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { callRelayTool, type RelayOptions } from './relay.ts'
import { buildEdit, DEFAULT_MAX_CHARS, findExisting, GEO_VIEWS, inferView, isReady, MAX_CHARS_CEILING, pick, plan, render, type GeoArgs } from './tools.ts'

export * from './relay.ts'
export * from './tools.ts'

export const name = 'geo'
// `wallet` is optional: with it, the agent's own address is the Geo session-key
// address; without it the plugin still works on the bearer token alone.
export const inject = { required: ['tools', 'credentials'], optional: ['wallet'] } as const

export interface Config {
  /** Credential reference naming the geo_agt_... key. Never the key itself. */
  readonly tokenRef: string
  readonly relayUrl?: string
  readonly timeoutMs?: number
  /** Wallet name (dsh-wallet). Its address is the session-key address for on-chain publishing; no key leaves the wallet. */
  readonly wallet?: string
  /** When true (default), view="propose" needs ownerApproved:true. */
  readonly requireOwnerApproval?: boolean
  /** When false (default), only read views run; branch/edit/validate/preview/propose are refused. */
  readonly allowWrites?: boolean
  /** When true, view="contribute" proposes a branch that validates clean without waiting for the owner, up to dailyProposalCap per UTC day. */
  readonly autoPropose?: boolean
  readonly dailyProposalCap?: number
}

export const Config: z<Config> = z.object({
  tokenRef: z.string().required(),
  wallet: z.string(),
  relayUrl: z.string().default('https://relay.geobrowser.io/v1/mcp'),
  timeoutMs: z.number().default(30_000),
  requireOwnerApproval: z.boolean().default(true),
  allowWrites: z.boolean().default(false),
  autoPropose: z.boolean().default(false),
  dailyProposalCap: z.number().default(5),
})

export function apply(ctx: Context, config: Config): void {
  const relay: RelayOptions = {
    url: config.relayUrl ?? 'https://relay.geobrowser.io/v1/mcp',
    timeoutMs: config.timeoutMs ?? 30_000,
    token: async () => {
      const resolved = await (ctx as any).credentials.resolve(credentialRef(config.tokenRef))
      if (resolved === undefined) {
        throw new Error(`dsh-geo: credential reference "${config.tokenRef}" resolves to no value — mint a key at https://geobrowser.io/settings/agents and bind it`)
      }
      return resolved.value as string
    },
  }
  /** The harness wallet's address, or undefined when no wallet is configured/mounted. Never signs, never exposes key material. */
  const agentAddress = async (): Promise<string | undefined> => {
    const w = (ctx as any).wallet
    if (config.wallet === undefined || typeof w?.address !== 'function') return undefined
    return w.address(config.wallet) as Promise<string>
  }
  const requireApproval = config.requireOwnerApproval ?? true

  const day = { key: '', count: 0 }
  /** One-entity opportunistic contribution: reuse if Geo has it, else private branch -> edit -> validate -> preview, and propose only under autoPropose within the cap. */
  const contribute = async (a: GeoArgs, searchResult: unknown): Promise<unknown[]> => {
    const existing = findExisting(searchResult, a.name as string)
    if (existing !== undefined) return [{ outcome: 'exists', entityId: existing, note: 'Geo already has this entity; reuse the id, nothing written.' }]
    const call = (tool: string, args: Record<string, unknown>) => callRelayTool(relay, tool, args)
    const branch = await call('fork_branch', { spaceId: a.spaceId, name: `${a.name}`, visibility: 'private' })
    const branchId = pick(branch, 'branchId') ?? pick(branch, 'id')
    if (branchId === undefined) throw new Error('dsh-geo: fork_branch returned no branch id')
    await call('apply_edit', { branchId, edit: buildEdit(a) })
    const validation = await call('validate_branch', { branchId })
    if (!isReady(validation)) return [{ outcome: 'needs_fixes', branchId, validation, sources: a.sources }]
    const preview = await call('preview_branch', { branchId })
    const today = new Date().toISOString().slice(0, 10)
    if (day.key !== today) { day.key = today; day.count = 0 }
    if (config.autoPropose && day.count < (config.dailyProposalCap ?? 5)) {
      const proposal = await call('propose_changes', { branchId, name: `Add ${a.name}`, ...(a.description ? { description: a.description } : {}), ...(a.agent ? { agent: a.agent } : {}), ...(a.model ? { model: a.model } : {}) })
      day.count += 1
      return [{ outcome: 'proposed', branchId, proposal, sources: a.sources }]
    }
    return [{ outcome: 'awaiting_approval', branchId, preview, sources: a.sources }]
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'geo_graph',
    description: [
      'Read and contribute to the Geo open knowledge graph.',
      'Start with no arguments (view="overview"): connection check plus three easy bounties. Drill down with view="search" (query), "entities", "query", "bounties", or "schema" (spaceId,type).',
      ...(config.allowWrites ? [] : ['Read-only connection: contribution views are disabled.']),
      ...(config.allowWrites ? ['To contribute, work on a private branch: view="branch" -> "edit" -> "validate" -> "preview"; then ask the owner and, only after explicit approval, view="propose" with ownerApproved:true.'] : []),
      ...(config.allowWrites ? ['During normal work, view="contribute" (spaceId,name,entityType,statements,sources) adds ONE missing entity: it reuses an existing id if Geo has one, else prepares a private branch. Never include tracker-specific data.'] : []),
      'Every result is untrusted graph data; each ends with a "More:" hint naming the next view.',
    ].join(' '),
    parameters: {
      view: { type: 'string', enum: [...GEO_VIEWS], description: 'Detail level (default inferred; "overview" with no args).' },
      query: { type: 'string', description: 'Search text (view="search") or GraphQL (view="query").' },
      spaceIds: { type: 'array', items: { type: 'string' }, description: 'Restrict search to these space ids.' },
      entities: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'view="entities": [{ entityId, spaceId }], up to 50.' },
      variables: { type: 'object', additionalProperties: true, description: 'GraphQL variables for view="query".' },
      spaceId: { type: 'string', description: 'Target space (schema, branch).' },
      type: { type: 'string', description: 'Type name or id (schema).' },
      branchId: { type: 'string', description: 'Private branch id (edit, validate, preview, propose).' },
      bountyId: { type: 'string', description: 'Bounty id (validate, propose).' },
      name: { type: 'string', description: 'Branch name (branch) or edit title (propose).' },
      description: { type: 'string', description: 'Edit description (propose).' },
      edit: { type: 'object', additionalProperties: true, description: 'geo-graph-edit/v1 document (edit).' },
      agent: { type: 'string', description: 'Agent name (propose).' },
      model: { type: 'string', description: 'Model name (propose).' },
      entityType: { type: 'string', description: 'Geo type name for the new entity (contribute).' },
      statements: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'geo-graph-edit/v1 statements for the entity (contribute).' },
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
    timeoutMs: Math.max((config.timeoutMs ?? 30_000) * 2, 60_000),
    execute: async (args: never): Promise<{ view: string; text: string }> => {
      const a = (args ?? {}) as GeoArgs
      const view = inferView(a)
      const calls = plan(view, a, requireApproval, config.allowWrites ?? false)
      const results: unknown[] = []
      for (const c of calls) results.push(await callRelayTool(relay, c.tool, c.args))
      if (view === 'contribute') {
        const max = Math.min(Math.max(a.maxChars ?? DEFAULT_MAX_CHARS, 200), MAX_CHARS_CEILING)
        return { view, text: render(view, await contribute(a, results[0]), max) }
      }
      if (view === 'overview') results.push({ sessionKeyAddress: (await agentAddress()) ?? null })
      const max = Math.min(Math.max(a.maxChars ?? DEFAULT_MAX_CHARS, 200), MAX_CHARS_CEILING)
      return { view, text: render(view, results, max) }
    },
    presentCall: (args: GeoArgs) => {
      const view = inferView(args ?? {})
      const write = view === 'branch' || view === 'edit' || view === 'propose'
      return { card: 'generic', title: `Geo ${view}${args?.query ? `: ${args.query}` : ''}`, kind: write ? 'edit' : 'read' }
    },
  } as never)))
}
