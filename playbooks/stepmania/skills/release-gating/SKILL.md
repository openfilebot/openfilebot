---
name: release-gating
description: Sealing .smpack.zip releases under Haven AOL and cataloging haven.game.stepmania
---

# StepMania Release Gating

1. Only for an authorized, verified, nonduplicate release, seal `{pack}+{scope}+{mode}.smpack.zip` with `aol_seal` (`v3` Rhythm DataDAO epoch or `v4` tournament drip rungs; threshold > 0).
2. Pin sealed bytes with `synapse_pin` and record exact CommP `piece` CID.
3. Catalog with `arkiv_create_entity`: `grp: "haven.game.stepmania"`, `ct: "application/zip"`, `name`, and `payload.x` containing the verified `metadata.packSummary` plus `schema: "haven.stepmania.v1"` (at most 2048 UTF-8 bytes).
4. Trial-decrypt via `aol_decrypt` and verify byte count & SHA-256 match before announcing.
