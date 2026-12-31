---
name: chaptering
description: Save tracks, playlists or albums as one MP3 with artwork and ID3 chapters (ffmpeg + Mutagen)
---

# Chaptering

Quote paths and work in the writable workspace. Join decoded tracks in the selected order
with ffmpeg and encode once to a new MP3. Write CHAP and CTOC with python3-mutagen.

Read the shell result: a nonzero exit code means failure. Check stderr
and inspect any existing output before acting. A silent command may have
succeeded. Verify the file instead of repeating the command. Retry only after
correcting the cause or confirming a relevant change. Preserve originals;
if blocked, report the failed step and what remains unfinished.

## Rules

- Mutagen CHAP `element_id`s must start at **1**, not 0; ranges are
  contiguous and must cover the whole track/album duration.
- Pass `sub_frames` to `mutagen.id3.CHAP(...)` as a **list** of frame objects
  (e.g. `sub_frames=[TIT2(encoding=3, text=title)]`), never a dict. When
  reading back parsed `CHAP` frames, `chap.sub_frames` is a **dict** keyed by
  frame ID (use `chap.sub_frames['TIT2'].text[0]` or `chap.sub_frames.values()`).
- Embed front-cover artwork so players that ignore chapters still show art.
- Reopen the finished MP3 with Mutagen. Check the front cover, ordered
  chapter table, titles and boundaries against the selected tracks. Use
  ffprobe to confirm the audio duration and chapters are readable.
- For a local save, report the verified file and stop. Use
  `skills/release-gating` only for an explicitly authorized release.
