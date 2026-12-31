---
name: acquisition
description: StepMania & Etterna pack discovery via rhythm_search + download_file
---

# StepMania Pack Acquisition

1. Call `rhythm_search` with `source: "stepmania"`, `instrument: "dance"` and the requested query, meter, BPM or difficulty constraints.
2. If multiple releases match, compare them before choosing. Never substitute a metadata-only entry or a raw URL.
3. Pass the chosen `ref` unchanged to `download_file`. Wait for notification, then apply the simfile-verify checks.
