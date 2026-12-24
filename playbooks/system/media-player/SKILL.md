---
name: media-player
description: Show a sealed, pinned, cataloged release in the interactive Haven player card (Local/Remote, embedded unlock, Share link) and report its share URL.
---

# Media Player (Haven player card)

Use this skill after a media release is sealed, pinned, and cataloged, so the
user gets an interactive player card instead of a file path.

## Completion rule

After `arkiv_create_entity` succeeds for a sealed release:

1. Call `player_register_release` (haven-player MCP server) with:
   - `entityKey` — the Arkiv entity key (`0x…`) from `arkiv_create_entity`
   - `pieceCid` — from `synapse_pin`
   - `rootCid` — the `synapse_pin` root CID. Always pass it: for a
     larger-than-one-piece release it is the FBL root and `pieceCid` is
     the manifest piece, and the card derives every leaf URL from the
     registered manifest-piece URLs.
   - `keyRef` and `keySidecarPath` — from the `aol_seal` result. Pass them by
     reference only. Never read the sidecar file, never paste its contents,
     and never ask the user for a key.
   - `localPath` — the local plaintext file, `mime`, `title`
   - `remoteUrls` — the piece URLs in retrieval order (FilBeam first)
   - `chapters` when the release has them (music CHAP/CTOC, movies `.AI.json`)
2. Call `player_open` with the same `entityKey` and a `theme` (below).
3. Report the share URL in your reply:
   `https://haven.pinme.dev/watch?v=<entityKey>`. The URL carries no key;
   recipients open it with their own wallet through the token gate.

## Theme

Pick the theme from the title, genre, era, cover art, and tags:

- Films (Criterion): `layout: "cinema"`, `accent: "#e63946"`, dark `bg`.
- Albums (Harold): `layout: "album"`, accent from the cover art's dominant color.
- Episodes (Showrunner): `layout: "episode-list"`, one entry per chapter.
- `mood` is one of `noir | warm | neon | pastel | brutalist | cinema | natural`;
  `font` one of `serif | sans | mono | display`; colors are `#rrggbb` only.
  The server rejects anything else — do not send free-form CSS.

## Custody

- The card unlocks with the epoch KEK for v3 gates: one card opens every
  release in that epoch. Never publish a player card, and never open one in
  a room or shared thread — warn the user first if they ask for that.
- Never print a KEK or CEK (base64 or hex) in chat, logs, or tool calls.
  Keys move only by `keyRef` between tools on this machine.
- Do not delete the `.key.json` sidecar while the release may still be
  opened. Deleting the local media file is fine: the card switches to
  Remote on its own.
