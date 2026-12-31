---
name: acquisition
description: Feature film acquisition via prowlarr_search and download_file
---

# Cinema Acquisition

1. Query `prowlarr_search` for `<Title> <Year>` (prefer well-seeded 1080p H.264/x264 or Web-DL releases).
2. For search only, return matches and stop. For acquisition, pass the selected `ref` unchanged to `download_file` and wait for completion.
3. Select the main feature file (ignore `Sample/` or `.nfo` clutter) and pass it to `skills/video-packaging`.
