---
name: chaptering
description: Save tracks, playlists or albums as one MP3 with artwork and ID3 chapters (ffmpeg + Mutagen)
---

# Chaptering

For a mix or playlist, choose a sequence that fits the brief, not the file listing.
Preserve album order for an intact album. Honor any explicit sequence the listener supplied.

Probe each selected audio stream with ffprobe (`codec_name,bit_rate`), not the container.
For lossless inputs default to MP3 VBR V2 (`-q:a 2`). If any input is lossy,
use the lowest known lossy bitrate as a ceiling for the whole mix, not a target.
Round down to a supported MP3 rate for `-b:a`. Verify the encoded audio stays
within the ceiling before delivery; never guess missing rates.

Quote paths in the writable workspace. For sequential playback, join decoded tracks in the selected order
with FFmpeg's `concat` filter. Map the joined audio stream and encode once to a new MP3
with `libmp3lame`. Multiple inputs alone do not join tracks; `amix` overlays them.
Use overlaps only when the intended mix calls for them. Write CHAP and CTOC with python3-mutagen.

Read the shell result: a nonzero exit code means failure. Check stderr
and inspect any existing output before acting. A silent command may have
succeeded. Verify the file instead of repeating the command. Retry only after
correcting the cause or confirming a relevant change. Preserve originals;
if blocked, report the failed step and what remains unfinished.

## Rules

- Start at zero. Round cumulative audio boundaries to milliseconds, not
  individual durations. Account for edits; exclude MP3 encoder padding.
  End each chapter where the next begins, the last at the audio end.
- Number CHAP IDs as strings from "1". List them in one top-level
  CTOC (`flags=3`) in playback order.
- Pass `sub_frames` to `mutagen.id3.CHAP(...)` as a **list** of frame objects
  (e.g. `sub_frames=[TIT2(encoding=3, text=title)]`), never a dict. When
  reading back parsed `CHAP` frames, `chap.sub_frames` is a **dict** keyed by
  frame ID (use `chap.sub_frames['TIT2'].text[0]` or `chap.sub_frames.values()`).
- Embed the supplied front cover without re-encoding it (APIC `type=3`,
  matching MIME type). If unavailable, report missing art, not a failed encode.
- Reopen the finished MP3 with Mutagen. Check the front cover, ordered
  chapter table, titles and boundaries against the selected tracks. Use
  ffprobe to check chapters and compare output duration with the sum of
  input durations adjusted for edits, overlaps and encoder padding.
  If they disagree, investigate before claiming delivery.
- For a local save, report the verified file and stop. Use
  `skills/release-gating` only for an explicitly authorized release.
