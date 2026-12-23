# dsh 0.4.0 Upgrade Considerations

Target: move from `@deepseek-ai/dsh@0.3.0-rc.4` (see `docker/Dockerfile.mausbot`) to `0.4.0` ASAP.

## Key Changes
- **`dsh-agent-tool-presentation` removed:** Tool presentation is now fixed at composition time (native root or PTC root, one per scope). Do not add or rely on `dsh-agent-tool-presentation`.
- **More stable prompt prefix:** Fixed root composition improves KV-cache reuse across multi-step domain runs.

## Required: `PtcToolRegistry`
- Use `PtcToolRegistry` + `ctx.tools.include()` to expose a scoped program tool alongside native tools where needed.
- Register only the specific bindings its programs should call (bindings stay isolated from the outer scope).
- Provide explicit guidance text for the program tool in the preset/prompt.

## Checklist
- [ ] Bump `@deepseek-ai/dsh` version in `docker/Dockerfile.mausbot` and align `@deepseek-ai/dsh-*` peer versions across `/opt/stack` plugins.
- [ ] Verify native root composition across all domain profiles (`acp`, `acp-music`, `acp-movies`, `acp-tv`, `acp-games`, `acp-stepmania`).
- [ ] Decide which tool subset moves into `PtcToolRegistry` vs. stays directly callable as native tools, and add guidance text.
- [ ] Re-run the `Dockerfile.mausbot` build & import/config gates (`--dump-config` and non-root `maus` import check).
