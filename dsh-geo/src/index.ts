/**
 * dsh-geo — Geo open knowledge graph tools over the Geo Relay MCP.
 *
 * Registers the rows of {@link GEO_TOOLS} through `ctx.tools`. The bearer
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
import { approvalError, envelope, GEO_TOOLS } from './tools.ts'

export * from './relay.ts'
export * from './tools.ts'

export const name = 'geo'
export const inject = ['tools', 'credentials'] as const

export interface Config {
  /** Credential reference naming the geo_agt_... key. Never the key itself. */
  readonly tokenRef: string
  readonly relayUrl?: string
  readonly timeoutMs?: number
  /** When true (default), geo_propose_changes needs ownerApproved:true. */
  readonly requireOwnerApproval?: boolean
}

export const Config: z<Config> = z.object({
  tokenRef: z.string().required(),
  relayUrl: z.string().default('https://relay.geobrowser.io/v1/mcp'),
  timeoutMs: z.number().default(30_000),
  requireOwnerApproval: z.boolean().default(true),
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
  const requireApproval = config.requireOwnerApproval ?? true

  for (const spec of GEO_TOOLS) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.params as never,
      output: {
        schema: { type: 'object', additionalProperties: true } as never,
        render: (_a: unknown, v: unknown) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] as never,
      },
      execute: async (args: never): Promise<unknown> => {
        const a = (args ?? {}) as Record<string, unknown>
        const refused = approvalError(spec, a, requireApproval)
        if (refused) throw new Error(refused)
        const { ownerApproved: _drop, ...forward } = a
        return envelope(await callRelayTool(relay, spec.relay, forward)) as unknown as Record<string, unknown>
      },
      presentCall: () => ({ card: 'generic', title: spec.name, kind: spec.kind }),
    })))
  }
}
