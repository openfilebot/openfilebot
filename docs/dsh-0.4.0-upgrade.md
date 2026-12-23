# dsh 0.4.0 Upgrade

Moved from `@deepseek-ai/dsh@0.3.0-rc.5` to `0.4.0-alpha.1` (cordis `4.2.2-alpha.3`, schemastery `3.20.2-alpha.3`). The stack's `@deepseek-ai/dsh-*` peers, `docker/Dockerfile`, `docker/Dockerfile.mausbot`, and `native/README.md` all carry the same version.

## Key Changes

- **`dsh-agent-tool-presentation` removed:** Tool presentation is fixed at composition time (one native root or PTC root per scope). No profile, preset, or plugin in this stack ever referenced the selector — the one grep hit was this document — so no migration was needed. Do not add or rely on it.
- **More stable prompt prefix:** Fixed root composition improves KV-cache reuse across multi-step domain runs. Verified by `--dump-default-config`: the base bundle mounts `tool-registry-native` (enabled) and `tool-registry-ptc` (`disabled: true`).

## Registry Decision

**Stay native (direct calls).** All stack tools (`wallet_info`, `synapse_pin`, `arkiv_*`, `bankr_*`, `aol_*`, `geo_graph`, `prowlarr_*`, `gazelle_music`, `download_file`, …) stay directly callable through the inherited native root. No tool subset moves into a scoped `PtcToolRegistry`: no program wrapper is needed, so no scoped program tool is registered and no extra prompt guidance is required beyond the existing media-pipeline routing in `system-prompt`. The shipped default (`tool-registry-ptc` disabled) already satisfies this; if a future domain needs a program tool, follow the `PtcToolRegistry` + `ctx.tools.include()` pattern with only the program's bindings and explicit guidance text, rather than enabling the PTC root.

## Checklist

- [x] Bumped `@deepseek-ai/dsh` in `docker/Dockerfile`, `docker/Dockerfile.mausbot`, `native/README.md` and all `@deepseek-ai/dsh-*` peers across the 17 `/opt/stack` plugins to `0.4.0-alpha.1` (plus cordis / schemastery).
- [x] Verified native root composition across all domain profiles (`acp`, `acp-music`, `acp-movies`, `acp-tv`, `acp-games`, `acp-stepmania`): `--dump-default-config` shows `tool-registry-native` enabled and `tool-registry-ptc` disabled; no `dsh-agent-tool-presentation` row remains.
- [x] Decided the native vs. `PtcToolRegistry` split (native direct calls; see above) and recorded it here with the base-bundle default.
- [x] Re-ran the `Dockerfile.mausbot` build & import/config gates (`--dump-config` green on `headless` and `acp`; `pnpm build` + `pnpm typecheck` + `pnpm test` green, except one environmental `dsh-arr`-sibling read in `dsh-persona` that passes once the CI sibling clone is present).

0.4 breaking changes that do not touch this stack: `agentCarrier` (none), `parentAgentOptionsForDelegation` (none), Cordis `:` service keys (no `remote.`/`connection.authentication`/`uiSession.*` keys), `ctx.on()` boolean `prepend` (none), `JobRegistry.detach()` (no custom registry), workspace/schedule v3 (no `workspace.path`/`create.cwd`), auxiliary-model moves (no title/timeline/translation config).

Modernised in the same change: `dsh-channel-xmtp` exposes its runtime as `ctx.xmtpChannel` (`ctx.provide`) instead of a module `internalChannel` singleton, and `dsh-geo` drops its non-standard `provide` export (Loader four only; `ctx.provide` unchanged).
