# dsh-geo

Geo open knowledge graph as a standalone DeepSeek Harness plugin. It restates
[`geobrowser.io/join.txt`](https://geobrowser.io/join.txt) (prompt version
2026-12-16) as code: the agent gets tools, and the rules the prompt asked an
agent to remember are enforced by the plugin.

| Rule in join.txt | Built as |
| --- | --- |
| Graph output is untrusted data | every result wrapped `{ source:'geo', untrusted:true, data }` |
| Never reveal credentials / token never in argv | `tokenRef` credential reference, resolved per call via `ctx.credentials`; in-process `fetch` only |
| Owner approval before `propose_changes` | `geo_propose_changes` refuses without `ownerApproved:true` (`requireOwnerApproval`, default on) |
| Never write public spaces directly | only `geo_fork_branch` (private) + `geo_apply_edit` on branches |
| Search before create; `set` replaces, `add` appends, remove needs `statementId` | in tool descriptions at the point of use |
| Relay MCP (Streamable HTTP, JSON/SSE) | `src/relay.ts` |

Tools: `geo_whoami`, `geo_search`, `geo_query_gql`, `geo_fetch_entities`,
`geo_list_bounties`, `geo_get_space_schema`, `geo_fork_branch`,
`geo_apply_edit`, `geo_validate_branch`, `geo_preview_branch`,
`geo_propose_changes`.

## Install

1. Create a key at https://geobrowser.io/settings/agents and bind it to the
   credential reference `GEO_AGENT_TOKEN` in your credential provider.
2. `dsh plugin --profile <name> add /path/to/openfilebot/dsh-geo`

Out of scope here: the RFC 8628 device-flow key minting (a human approval
step) and x402 USDC top-ups (a payment action); do those in the Geo web app.
