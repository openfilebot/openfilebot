# dsh-geo

Geo open knowledge graph as a standalone DeepSeek Harness plugin powered by
[`@geoprotocol/geo-sdk`](https://www.npmjs.com/package/@geoprotocol/geo-sdk)
and the [Geo v1 Relay API & `geo-edit/v1` specification](https://www.geobrowser.io/docs/).

Provides both:
- **`ctx.geo`** — typed `GeoClient` seam (`createGeoClient` from `@geoprotocol/geo-sdk`) for sibling plugins.
- **`geo_graph`** — one progressive-disclosure model tool with untrusted-data envelopes, per-call credential hygiene, and owner-gated proposals.

| Safety / Architecture Rule | Built as |
| --- | --- |
| Official Geo v1 SDK (`@geoprotocol/geo-sdk`) | `createGeoClient` (`/v1/*` REST), `createEdit` (`geo-edit/v1`), `createX402PaymentHandler` (`/x402`), GeoQL & GQL builders |
| Anonymous public reads out of the box | Unconfigured `tokenRef` falls back to anonymous `/v1/*` reads (1–5 allotment units; 0 units on `304`) |
| Never reveal credentials / token never in argv or config | `tokenRef` validated as a `CredentialRef`, resolved per request via `ctx.credentials`, scrubbed from errors |
| Wallet-custodied x402 USDC top-ups (opt-in) | `wallet` + `x402MaxUsd > 0` signs EIP-3009 `TransferWithAuthorization` digests per call via `ctx.wallet.signDigest` |
| Graph output is untrusted data | Every rendered result carries the untrusted-data warning and clips to `maxChars` |
| Never write public spaces directly; owner approval on `propose` | `allowWrites: false` by default; edits target personal zero-copy branches (`geo-edit/v1`); `view:"propose"` requires `ownerApproved: true` |

## Tool: `geo_graph`

One progressive-disclosure tool (same shape as `dsh-arr`'s `gazelle_music`):
a compact default view, then drill down with `view`. Every result is clipped to
`maxChars` (default `2500`, ceiling `12000`) and ends with a `More:` hint naming
the next view.

- **Overview (default):** `geo_graph({})` — live Relay connection status, allotment credits in USD (when authenticated), public Space sample, wallet session-key address, and three easy bounties.
- **Discovery & Schema:** `view: "spaces"` (`query` with `includeSchema: true`, or `spaceId`), `"topics"` (`query` or `topicId` + `perspectiveId`), `"schema"` (`spaceId`, `topicId`, or canonical Geo Ontology, filtered by `type`).
- **Reads:** `view: "search"` (lexical/vector/hybrid over `GeoReadScope`), `"entities"` (`entities: [{ entityId, spaceId }]`, `entityIds` + `spaceId`/`spaceIds`, single `entityId`, or typed entity pagination), `"query"` (parameterized ISO GQL `lang: "gql"` or nested GeoQL `lang: "geoql"` dossiers), `"bounties"`, `"proposals"` (`proposalId`, `spaceId`, or inbox).
- **Authoring on a personal branch (`geo-edit/v1`):** `"branch"` -> `"edit"` -> `"validate"` -> `"preview"` -> `"propose"`. `propose` requires `ownerApproved: true` unless `requireOwnerApproval: false`.
- **Opportunistic single-entity contribution:** `view: "contribute"` (`spaceId`, `name`, `entityType`, `statements`, `sources`) searches the target space first and reuses any existing 32-hex `entityId`. Otherwise it resolves human type/property names against `geo.spaces.schema(spaceId)`, builds a `geo-edit/v1` payload via `createEdit()`, forks a personal branch, applies and diffs the edit, seals, and proposes up to `dailyProposalCap` per UTC day when `autoPropose: true` (or pauses at `awaiting_approval` when `autoPropose: false`). Tracker-specific fields (`torrent`, `infohash`, `uploader`, `snatch`, `passkey`, etc.) and non-HTTPS sources are refused.

## Install

```sh
dsh plugin --profile <name> add /path/to/openfilebot/dsh-geo
```

Public reads work immediately with zero credentials. To read private workspaces
or author branches/proposals, mint a scoped `geo_agt_...` token at
https://geobrowser.io/settings/agents and bind it to `GEO_AGENT_TOKEN` in your
credential provider.

## Docker (OpenMausBot image)

Public Geo discovery and traversal work out of the box across all domains. To
enable authenticated reads or contributions, drop one shared key in
`/data/keys/geo-agent-token` (`0600`, or set `GEO_AGENT_TOKEN_FILE`); on boot
the entrypoint writes it into each domain's `.credentials.yaml` as
`GEO_AGENT_TOKEN`. Contributions stay disabled unless `-e GEO_ALLOW_WRITES=true`.
