---
name: simfile-verify
description: Verify the prepared dance archive, chart summary and plaintext digest before release
---

# Simfile & Pack Verification

1. Require successful completion with a nonempty `.smpack.zip` and a 64-hex-character `sha256Plaintext`.
2. Require `metadata.packSummary` with positive song and chart counts, supported formats and a positive BPM range. Stop on missing or inconsistent data.
3. Use `arkiv_query` to check the plaintext digest before sealing. Never publish a duplicate or invent missing chart metadata.
