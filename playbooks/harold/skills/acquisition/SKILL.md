---
name: acquisition
description: Select an album release with prowlarr_search and acquire it with download_file
---

# Acquisition

1. Use `prowlarr_search` with type `music` and the requested artist and release.
2. Pick the best release automatically by **quality and swarm health**
   rather than raw API order: prefer lossless FLAC (CD Log+Cue or WEB) with
   healthy seeders (`seeders >= 1`) over low-seeder MP3s, and avoid transcoding
   lossy MP3→MP3 when a healthy lossless source is available.
   - **Playlist / single-track pulls**: when acquiring an album only to cut
     1–2 tracks for a playlist, strongly prefer **single-album releases**
     (typically 50–450 MB) with active seeders over multi-album discographies
     or box sets (1+ GB) and never pick a 0-seed swarm when a seeded release
     exists (a well-seeded V0/320 MP3 beats a 0-seed FLAC that never finishes).
   - Do not pause to ask the user which release to pick when they asked to
     acquire or release an album — only show a ranked table (with `ref` ID,
     format/source, size, and seeders) if the user explicitly asked to
     search/browse without downloading.
3. Pass the selected `ref` unchanged to `download_file` and wait for completion.
   On confirmed failure, try another seeded release of the same work that meets the user’s constraints. Do not resubmit pending jobs.
4. Verify the download: expected track count, FLAC integrity, artwork present.
5. For an authorized release, follow `skills/chaptering` and `skills/release-gating`.

Never commit indexer credentials, wallet keys, or download paths containing
secrets to this repo — they belong in the container's `/data` volume only.
