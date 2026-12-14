#!/usr/bin/env bash
# V1.1 — synthetic sample video for playback (phase V, D1: no licence, seeking is checkable).
# Run by the owner from the repo root (needs host ffmpeg: `brew install ffmpeg`).
#
#   bash scripts/media/make-sample.sh                 # 10 min, 1280x720 @ 30 fps
#   DURATION=60 bash scripts/media/make-sample.sh     # short file for a quick try
#
# Output: .cache/media/sample-720p.mp4 (gitignored); measured 2026-12-14: 63 MB for 10 min, ≈ 880 kbps
# (the test pattern is easy to encode, x264 stays far below the 2.5 Mbps target).
# Homebrew `ffmpeg` 9.1 has no libfreetype → no drawtext → `testsrc` fallback (whole seconds only);
# `brew install ffmpeg-full` would give the hh:mm:ss.mmm + frame overlay.
#
# Choices (each one is there for a later check):
# - the current time (hh:mm:ss.mmm) and the frame number are burnt into every frame → after a seek
#   the picture itself says where the player landed;
# - H.264 High + yuv420p + AAC in MP4 → plays natively in every browser (V1 has no transcoding yet);
# - `-movflags +faststart` moves the `moov` index to the front → the player can start after the
#   first Range request instead of fetching the end of the file first;
# - a keyframe every 2 s, no scene-cut keyframes (`-g 60 -keyint_min 60 -sc_threshold 0`) → seeks
#   land within 2 s, and the same GOP grid is reused for HLS segments in V3;
# - capped bitrate (`-maxrate 2.5M`) → an upper bound on bytes per second when Range responses are measured.
set -euo pipefail
export LC_ALL=C

DURATION="${DURATION:-600}"
OUT_DIR=".cache/media"
OUT="$OUT_DIR/sample-720p.mp4"
FONT="${FONT:-/System/Library/Fonts/Menlo.ttc}"

[[ -f scripts/media/make-sample.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in ffmpeg ffprobe; do
  command -v "$bin" >/dev/null || { echo "$bin not found (brew install ffmpeg)" >&2; exit 1; }
done
[[ "$DURATION" =~ ^[0-9]+$ && "$DURATION" -ge 10 ]] || { echo "DURATION must be an integer >= 10 (seconds)" >&2; exit 1; }

# drawtext needs ffmpeg built with libfreetype. Without it fall back to `testsrc`, which draws a
# seconds counter by itself (coarser: whole seconds, no frame number).
if ffmpeg -hide_banner -filters 2>/dev/null | grep -qE '^ *[.A-Z|]+ +drawtext ' && [[ -f "$FONT" ]]; then
  SOURCE="testsrc2=size=1280x720:rate=30:duration=$DURATION"
  OVERLAY="drawtext=fontfile=$FONT:text='%{pts\:hms}  frame %{n}':x=40:y=40:fontsize=48:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12"
else
  echo "note: drawtext or font '$FONT' unavailable — using testsrc (built-in seconds counter)" >&2
  SOURCE="testsrc=size=1280x720:rate=30:duration=$DURATION"
  OVERLAY="null"
fi

mkdir -p "$OUT_DIR"
ffmpeg -hide_banner -loglevel warning -stats -y \
  -f lavfi -i "$SOURCE" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=$DURATION" \
  -vf "$OVERLAY" \
  -c:v libx264 -preset veryfast -profile:v high -pix_fmt yuv420p \
  -b:v 2500k -maxrate 2500k -bufsize 5000k \
  -g 60 -keyint_min 60 -sc_threshold 0 \
  -c:a aac -b:a 128k \
  -movflags +faststart \
  -shortest \
  "$OUT"

echo
echo "written: $OUT ($(du -h "$OUT" | cut -f1))"
ffprobe -v error -show_entries format=duration,bit_rate:stream=codec_name,width,height,r_frame_rate \
  -of compact=p=0 "$OUT"
# faststart check: the first top-level boxes must be ftyp, then moov (before mdat).
first_boxes="$(ffprobe -v trace "$OUT" 2>&1 | grep -oE "type:'(ftyp|moov|mdat)'" | head -3 | tr '\n' ' ')"
echo "top-level boxes: $first_boxes"
[[ "$first_boxes" == "type:'ftyp' type:'moov' "* ]] || { echo "moov is not at the front (faststart failed)" >&2; exit 1; }
