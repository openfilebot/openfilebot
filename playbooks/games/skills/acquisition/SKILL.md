---
name: acquisition
description: Video game ROM, mod, and archive acquisition via prowlarr_search and download_file
---

# Game Vault Acquisition

1. Use `prowlarr_search` (`1000` Console / `4000` PC) for the target title and platform.
2. For search only, return matches and stop. For acquisition, pass the selected `ref` unchanged to `download_file` and wait for completion.
3. Pass downloaded archives to `skills/archive-verify` before sealing.
