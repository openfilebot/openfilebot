# Haven Player — golden architecture (one path only)

This is the single architecture for the sprint in `sprint-media-player-gui.md`.
There is no fallback design. Every other option in the sprint was tested
against the OpenMausBot v0.1.215 source and rejected for a stated reason.

## Why this is the only path

1. **Card surface: MCP Apps, one static resource.**
   `recordMcpAppCall` (`OpenMausBot/server/chat-apps-mcp.ts`) reads the HTML
   from `definition._meta.ui.resourceUri`, where `definition` is the snapshot
   the `AppObserver` (`server/mcp-app-observer.ts`) stored in `listed()` when
   `tools/list` last flowed through the gate/proxy. The definition is fixed
   for the session; nothing re-lists between `player_register_release` and
   `player_open` in one turn. A per-release URI therefore cannot be picked
   up reliably, and the 10-minute resource cache is keyed by that static URI.
   Per-call HTML (sprint §5A) is rejected. Key-in-`structuredContent` (§5C)
   is rejected because the result is relayed to the model.

2. **Key delivery: one app-only tool.**
   The view boots from `ui/notifications/tool-input` (it receives the
   `player_open` arguments: `entityKey`, title, theme — never key bytes),
   then calls exactly one tool, `player_release`, declared
   `_meta.ui.visibility: ["app"]`. The host bridge (`chat-apps-mcp.ts`
   `answer()`) refuses model calls to app-only tools and the observer
   refuses them too (`APP_ONLY_REFUSAL`). The server resolves the KEK by
   reference from the 0600 sidecar and returns it in the `tools/call`
   answer, which goes only to the view. The key is never in HTML, never in
   a tool argument, never in a model-visible result.

3. **Transport: one loopback HTTP process.**
   `haven-player` is one Node process bound to `127.0.0.1:PLAYER_PORT`,
   serving MCP JSON-RPC at `POST /mcp` and media at `GET/HEAD
   /media/<token>` on the same port. It is seeded in OpenMausBot
   `config.json` as `{ "type": "http", "url": "http://127.0.0.1:<port>/mcp" }`.
   `loopbackServer()` is true for a loopback URL, so `filterAppDomains`
   keeps `http://127.0.0.1:<port>` in the card CSP. There is no stdio
   variant and no separate media server.

4. **Local playback: the same server's `/media/<token>`.**
   The token comes from `player_release`, never from the HTML. Every
   request re-stats the open handle (`dev/ino/size/mtime`); a gone or
   replaced file is 404, which is the Local→Remote switch the sprint asks
   for. Range (206) is served from the open handle.

5. **Remote playback: decrypt in the view.**
   The view fetches the registered remote URL, strips the single-block
   CARv1 prefix, unwraps the CEK with WebCrypto AES-KW, and decrypts the
   FEE STREAM chunks. All FEE/FBL logic is the shared `haven-aol/stream` module (`openSealed` over `httpPieceSource`), bundled into `view/haven-stream.iife.js` by `scripts/build-view.mjs`; the card has no decryption code of its own. This is the only remote path;
   it works on phone clients where loopback is unreachable.
   Larger-than-one-piece releases (Phase 3) take the same path with one
   dispatch on the registered `rootCid`: a dag-cbor root is an FBL
   release, so the registered URL addresses the manifest piece, the view
   parses its leaf piece index (`fblStoredSource`), derives each leaf URL
   by swapping the URL's final piece-CID segment (the shape both FilBeam
   and PDP piece URLs use), verifies every leaf by SHA-256 against its
   CID, reassembles the sealed bytes in order, and FEE-decrypts them.
   There is no second remote design and no trial fallback: the root
   CID's codec decides, and a corrupt leaf is a hard failure.

6. **Share: one URL, no key.**
   `https://haven.pinme.dev/watch?v=<entityKey>`. The view copies it with
   `navigator.clipboard.writeText` on the click gesture and shows the URL
   in a selectable field so the person can copy it themselves. No other
   share mechanism exists.

## Custody invariant

Grepping the transcript, tool arguments/results, and bot logs for the KEK
(base64 or hex) must return nothing. The only places the KEK exists are:
the 0600 sidecar, the haven-player process memory, the `player_release`
answer to the view, and the view's memory.
