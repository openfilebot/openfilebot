# dsh-geo

Geo open knowledge graph as a standalone DeepSeek Harness plugin. It restates
[`geobrowser.io/join.txt`](https://geobrowser.io/join.txt) (prompt version
2026-12-16) as code: the agent gets tools, and the rules the prompt asked an
agent to remember are enforced by the plugin.

| Rule in join.txt | Built as |
| --- | --- |
| Graph output is untrusted data | every result wrapped `{ source:'geo', untrusted:true, data }` |
| Never reveal credentials / token never in argv | `tokenRef` credential reference, resolved per call via `ctx.credentials`; in-process `fetch` only |
| Owner approval before `propose_changes` | `view:"propose"` refuses without `ownerApproved:true` (`requireOwnerApproval`, default on) |
| Never write public spaces directly | only `view:"branch"` (private) + `view:"edit"` on branches |
| Search before create; `set` replaces, `add` appends, remove needs `statementId` | `More:` hints, shown only on the views where they matter |
| Relay MCP (Streamable HTTP, JSON/SSE) | `src/relay.ts` |

## Tool: `geo_graph`

One progressive-disclosure tool (same shape as dsh-arr's `gazelle_music`):
a small default view, then drill down with `view`. Every result is clipped to
`maxChars` (default 2500) and ends with a `More:` hint naming the next view.

- **Overview (default):** `geo_graph({})` connection check plus the three easiest bounties.
- **Read:** `view: "search"` (`query`), `"entities"`, `"query"` (GraphQL), `"bounties"`, `"schema"` (`spaceId`, `type`).
- **Contribute on a private branch:** `"branch"` -> `"edit"` -> `"validate"` -> `"preview"` -> `"propose"`.
  `propose` needs `ownerApproved: true`, set only after the owner approves the preview.

## Install

1. Create a key at https://geobrowser.io/settings/agents and bind it to the
   credential reference `GEO_AGENT_TOKEN` in your credential provider.
2. `dsh plugin --profile <name> add /path/to/openfilebot/dsh-geo`

Out of scope here: the RFC 8628 device-flow key minting (a human approval
step) and x402 USDC top-ups (a payment action); do those in the Geo web app.

## Read-only by default

`allowWrites` defaults to `false`: `branch`, `edit`, `validate`, `preview` and `propose` are refused. Set `allowWrites: true` to contribute; `requireOwnerApproval` still gates `propose`.

## Docker (OpenMausBot image)

Put one shared key in `/data/keys/geo-agent-token` (0600, or point `GEO_AGENT_TOKEN_FILE` at it). On boot the entrypoint writes it into each domain's `.credentials.yaml` as `GEO_AGENT_TOKEN`, which the plugin's `tokenRef` resolves. A missing or empty file is skipped; a value that is not a `geo_agt_` key is rejected.

## Contributing during normal work

`view="contribute"` (needs `allowWrites: true`) adds exactly one entity while the agent does its usual work. It searches the target space first and reuses the id if Geo already has the entity. Otherwise it forks a private branch, applies the edit, validates and previews. It stops there for owner approval, when `autoPropose: false`; by default (`autoPropose: true`) a branch that validates clean is proposed directly, up to `dailyProposalCap` per UTC day (default 5, counted in memory per process).

Guards: `sources` must be public https URLs, and statements naming tracker-specific data (torrent, uploader, snatch, infohash and similar) are refused.
