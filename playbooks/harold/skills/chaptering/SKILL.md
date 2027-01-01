---
name: chaptering
description: FLAC-to-MP3 conversion with embedded artwork and ID3 chapters (ffmpeg + mutagen)
---

# Chaptering

For a mix or playlist, choose a sequence that fits the brief, not the file listing.
Preserve album order for an intact album. Honor any explicit sequence the listener supplied.

The image ships `ffmpeg` and `python3-mutagen`. Pipeline:

1. Decode FLAC → WAV/PCM with ffmpeg (quote all paths).
2. Encode chaptered MP3 with ffmpeg, embedding album artwork.
3. ffmpeg cannot write ID3 CHAP/CTOC frames into MP3 — write the chapter
   table with python3-mutagen afterwards.

## Rules

- Mutagen CHAP `element_id`s must start at **1**, not 0; ranges are
  contiguous and must cover the whole track/album duration.
- Pass `sub_frames` to `mutagen.id3.CHAP(...)` as a **list** of frame objects
  (e.g. `sub_frames=[TIT2(encoding=3, text=title)]`), never a dict. When
  reading back parsed `CHAP` frames, `chap.sub_frames` is a **dict** keyed by
  frame ID (use `chap.sub_frames['TIT2'].text[0]` or `chap.sub_frames.values()`).
- Embed front-cover artwork so players that ignore chapters still show art.
- Verify the result: re-read tags with mutagen and confirm every chapter
  title/time survived. For a local save, report the verified path and stop.
  Use `skills/release-gating` only for an explicitly authorized release.
