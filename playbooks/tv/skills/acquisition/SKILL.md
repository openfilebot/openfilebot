---
name: acquisition
description: TV episode and season pack acquisition via prowlarr_search and download_file
---

# Series Acquisition

1. Use `prowlarr_search` (`5000` TV categories) using `<Series> S01` (season pack) or `<Series> S01E01` (single episode).
2. For search only, return matches and stop. For acquisition, pass the selected `ref` unchanged to `download_file` and wait for completion.
3. Verify episode file list and hand off to `skills/drip-packaging`.
