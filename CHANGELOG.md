# Changelog

## Unreleased — 2026-12-24

- chore(deps): upgrade harness train to dsh 0.4.0-alpha.1 (cordis
  4.2.2-alpha.3, schemastery 3.20.2-alpha.3)
  - Bump every `@deepseek-ai/dsh-*` peer/devDependency, the
    `@deepseek-ai/dsh` CLI pin (`Dockerfile`, `Dockerfile.mausbot`,
    `native/README.md`), and `cordis`/`schemastery`. See
    [`docs/dsh-0.4.0-upgrade.md`](docs/dsh-0.4.0-upgrade.md): the stack
    never referenced the removed `@deepseek-ai/dsh-agent-tool-presentation`
    selector, and the shipped base already mounts `tool-registry-native`
    (enabled) with `tool-registry-ptc` disabled, so all tools stay direct
    native calls and no scoped `PtcToolRegistry` is needed.
  - `dsh-channel-xmtp`: expose the runtime as `ctx.xmtpChannel` via
    `ctx.provide` instead of the module `internalChannel` singleton;
    specs read it through `ctx.get`. `dsh-geo`: drop the non-standard
    `provide` export (Loader four only; `ctx.provide` unchanged).
  - Verified with `--dump-default-config` (native root enabled, PTC
    disabled) and `pnpm build` / `pnpm typecheck` / `pnpm test`
    (629/630; the one failure reads the `dsh-arr` sibling clone that CI
    fetches, and passes once it is present).

## Unreleased — 2026-12-12

- chore(deps): upgrade Synapse stack in `dsh-storage-synapse` —
  `@filoz/synapse-sdk` 3.0.1 → 3.2.0, `@filoz/synapse-core` 0.11.1 → 0.13.1,
  `filecoin-pin` 2.4.0 → 3.0.0 (pnpm override forces filecoin-pin's nested
  `^0.12.0` core onto the single 0.13.1).
  - Upstream breaking changes reviewed and not used here: core 0.12 removed
    the `piece` merkle/fr32/sizing exports, core 0.13 regenerated ABIs drop
    `MAX_ENQUEUED_REMOVALS`/`CacheMissPaymentAlreadyTerminated`, filecoin-pin
    3.0 encryption-v2 (keysmith format 2) — this package uses only
    `Piece.from`/`tryFrom`, `findPiece`, chains/sp-registry helpers, and
    filecoin-pin `core/synapse|payments|upload`, all unchanged.
- chore(deps): upgrade harness train to dsh 0.3.0-rc.1 (cordis 4.2.0,
  schemastery 3.20.0)
  - Bump every `@deepseek-ai/dsh-*` peer/devDependency, the
    `@deepseek-ai/dsh` CLI pin (`Dockerfile`, `Dockerfile.mausbot`,
    `native/README.md`), and `cordis`/`schemastery` to their stable
    `4.2.0` / `3.20.0` releases.
- chore(deps): bump OpenMausBot base to v0.1.205
  (`ghcr.io/milind-soni/openmausbot@sha256:9a4bc972…`).

## Unreleased — 2026-12-11

- chore(deps): upgrade harness train to dsh 0.3.0-alpha.1 (cordis
  4.2.0-alpha.4, schemastery 3.20.0-alpha.4)
  - Bump every `@deepseek-ai/dsh-*` peer, the `@deepseek-ai/dsh` CLI pin
    (Dockerfile, Dockerfile.mausbot, native/README) and the CI version
    smokes. `minimumReleaseAgeExclude` now allows `@deepseek-ai/*`.
  - `SessionProjectionRegistry` now requires a `sessionData` provider and
    `ArraySessionData` binds its service: spec harnesses mount an in-memory
    provider first and construct data with `(log, this)`.
  - `dsh-agent-loop` no longer accepts `agents` config; harnesses mount it
    with no config. No runtime source used the removed APIs.
  - Sibling `dsh-arr` upgraded in step (same pins).

## Unreleased — 2026-12-09

- feat(bankr): replace the mint.club royalty-router with Bankr launches
  - `dsh-royalty-router` (over `@royalty-router/sdk` /
    mint-glue-graduate) is deleted, with its `rr_*` tools, the
    mint-glue sibling clones in both Dockerfiles and CI, and its
    profile rows.
  - New `dsh-bankr-launch` over `@bankr/launch-sdk@1.0.0` (npm):
    `bankr_status`, `bankr_plan`, `bankr_register_pad` (own open
    launchpad — the SDK cannot launch on Bankr's signed pad 0),
    `bankr_launch`, `bankr_launch_info`, `bankr_launches`,
    `bankr_claim`, `bankr_claim_all`. Same wallet seam and
    exactly-once ledger shape; launch read-back uses the
    deterministic-salt predicted token.
  - Exactly-once default writes, observatory listeners
    (`bankr/launched`/`bankr/claimed`), Herald money-loop docs, and
    the docker/native/mausbot profiles now name the `bankr_*` tools.

## Unreleased — 2026-12-05

- chore(deps): upgrade harness train to dsh 0.2.3-alpha.4 (schemastery
  3.20.0-alpha.3)
  - `dsh-session` split into `SessionStore` / `SessionData`; the default
    `SessionStore` plugin now lives in `@deepseek-ai/dsh-session-store`, so
    the five spec harnesses that mount it import from the new package.
    `ctx.sessions.create()` is gone — cold sessions are built with
    `Session.fromData(ctx.sessionData.create(id), { mode: 'create' })` —
    and `dsh-agent-loop` now injects `sessionData`. The service is abstract
    (the persisted provider needs a storage backend), so the three
    agent-loop/cold-session spec harnesses mount an in-memory
    `MemorySessionData` provider (array data + log validation; `open`
    unsupported — no spec remounts a stored session). No runtime source
    touches the deprecated `Session.create` surface.
  - `dsh-agent-herald` `Config` gets an explicit `z<Config>` annotation
    (schemastery 3.20.0-alpha.3 strictness).
  - `ctx.emit()` now runs all listeners and aggregates sync errors as
    `AggregateError`; plugins should audit error handling per the upgrade
    guide.
- chore(deps): bump OpenMausBot base to v0.1.196
  (`ghcr.io/milind-soni/openmausbot@sha256:d4b13ecc…`).

## Unreleased — 2026-11-29

- chore(deps): upgrade harness train to dsh 0.2.3-alpha.3 (cordis
  4.2.0-alpha.2, schemastery 3.20.0-alpha.2)
  - `dsh-tool-executor-native` → `dsh-tool-registry-native` in specs;
    `ctx.tools.schemas()` → `ctx.tools.getAll()`.
  - Spec harnesses mount `SessionProjectionRegistry` before `SystemPrompt`,
    which now injects `sessionProjections`.
  - Requires Node `^24.22.3 || >=26.13.1`.

## Unreleased — 2026-11-14

- chore(deps): upgrade harness train to dsh 0.2.2-rc.4
  - rc.4 adds `CONTENT_REFUSED` to `LLM_FAILURE_CODES`: DeepSeek refusals
    (`stop_reason: "refusal"`) now surface as `turn/end` `reason.kind:
    'error'` instead of malformed output. No stack consumer classifies LLM
    failure codes, so no source changes were required. `pnpm-lock.yaml` still needs `pnpm install` to
    regenerate peer-context hashes.
- chore(deps): upgrade harness train to dsh 0.2.2-rc.3 (a9e91e7)
- Upgrade JS bridge to @filoz/synapse-core 0.11.0 (ff1d893)
  - Note: 0.11.0 was published 2026-11-13T18:46:36Z; it falls inside the
    pnpm supply-chain `minimumReleaseAge` (24h) window until
    2026-11-14T18:46:36Z. CI `pnpm install --frozen-lockfile` fails before
    that cutoff; no lockfile change needed.
- chore(deps): add npm package-lock.json (root-only) (7fb9be5)
  - pnpm-lock.yaml remains the canonical workspace lockfile.
- fix(locators): drop pin-receipt requirement — strict parse is the
  spec-compatible fix (1c37577)
- fix(locators): machine pin-receipt handoff, strict PieceCID validation
  (89edf87)
