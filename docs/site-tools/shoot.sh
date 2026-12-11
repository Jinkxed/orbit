#!/bin/sh
# Re-shoots every screenshot and video on Orbit's website (docs/site/media) from the app's fixture preview, in dark and
# light, plus the Themes gallery: run it from the repository root after the UI changes, then look at the site
# (python3 -m http.server --directory docs/site) and commit what changed. Needs the repo's dependencies (pnpm install),
# Google Chrome (Playwright drives the installed one) and ffmpeg with libsvtav1.
#
#   sh docs/site-tools/shoot.sh              shoot everything, then encode it into docs/site/media
#   sh docs/site-tools/shoot.sh --from DIR   encode an earlier shoot's raw frames (capture.mjs output) again
#
# Stills and gallery tiles are AVIF (CRF 26: small UI text stays as sharp as the PNG at under half its size), 1800 wide
# (2x for the site's widest frame) and 1000 for tiles; the board also stays a palette PNG, which the README shows. Each
# still and tile also has a full-size copy in media/full (the 2x shot as taken), which a click on the site opens.
# Videos are H.264, 1440 wide, with an AVIF poster as wide: the frame the loop settles on (its last), except the home
# page's hero, whose poster is its first frame. A shot that only differs in a spinner frame or a clock is not
# worth a new blob in the public history: commit the ones that changed for real.
set -e
repo=$(cd "$(dirname "$0")/../.." && pwd)
tools="$repo/docs/site-tools"
media="$repo/docs/site/media"
port=5199

if [ "$1" = "--from" ]; then
  raw="$2"
  [ -d "$raw" ] || { echo "shoot.sh: --from needs the folder of an earlier shoot" >&2; exit 1; }
else
  # Another server on the port would be shot instead of this checkout's UI.
  if curl -s -o /dev/null "http://localhost:$port/"; then echo "shoot.sh: port $port is in use; stop what serves it first" >&2; exit 1; fi
  raw=$(mktemp -d)
  node "$tools/serve.mjs" "$repo" "$port" &
  server=$!
  trap 'kill "$server" 2>/dev/null' EXIT
  export ORBIT_SITE_PORT="$port"
  # Waits on the server process, not a clock: ready once it answers, failed at once if it exits.
  until curl -sf "http://localhost:$port/" >/dev/null; do
    kill -0 "$server" 2>/dev/null || { echo "shoot.sh: the preview server exited before it was ready" >&2; exit 1; }
    sleep 1
  done
  node "$tools/capture.mjs" "$repo" "$raw" default dark
  node "$tools/capture.mjs" "$repo" "$raw" light light
  for t in slate github-dark dracula nord tokyo-night catppuccin-mocha catppuccin-latte solarized-light ayu-light atom-one-light; do
    node "$tools/capture.mjs" "$repo" "$raw/themes" "$t" "$t" board
  done
fi

publish() { # <out> <command...>: runs the command with a temporary file beside <out> as its last argument, then renames it
  # A failed step leaves the published file as it was; its chatter is kept in a log shown only when it fails. Unique per
  # call and beside the destination, so the rename is atomic and two shoots at once never share a file.
  out=$1
  shift
  tmp=$(mktemp "$out.XXXXXX")
  if "$@" "$tmp" 2>"$tmp.log" && [ -s "$tmp" ]; then
    chmod 644 "$tmp" # mktemp makes it owner-only; the published file is readable like any other
    mv "$tmp" "$out"
    rm -f "$tmp.log"
  else
    echo "shoot.sh: could not write $out:" >&2
    cat "$tmp.log" >&2
    rm -f "$tmp" "$tmp.log"
    exit 1
  fi
}
avif() { # <in> <out> <width> [crf]
  publish "$2" ffmpeg -loglevel error -y -i "$1" -vf "scale=$3:-1:flags=lanczos,format=yuv420p" -c:v libsvtav1 -crf "${4:-26}" -preset 4 -f avif
}
png() { # <in> <out> <width>: a palette PNG, for the README
  publish "$2" ffmpeg -loglevel error -y -i "$1" -vf "scale=$3:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=none" -f image2 -update 1 -c:v png
}
mkdir -p "$media/themes" "$media/full/themes"
# An earlier shoot missing a scene (one from before the scene existed) is refused before anything is encoded, so the
# media are never left half re-encoded.
missing=""
for n in board thread tasks agents sites sessions handoff appearance dot cost shift-brief drag-to-group composer hero shifts; do
  for m in dark light; do
    case $n in drag-to-group | composer | hero | shifts) f="$raw/$n-$m.mp4" ;; *) f="$raw/$n-$m.png" ;; esac
    [ -f "$f" ] || missing="$missing $(basename "$f")"
  done
done
[ -z "$missing" ] || { echo "shoot.sh: $raw lacks$missing; shoot again without --from" >&2; exit 1; }
# The cost crop is shown at its full resolution already, so it has no full-size copy.
for n in board thread tasks agents sites sessions handoff appearance dot; do
  for m in dark light; do
    avif "$raw/$n-$m.png" "$media/$n-$m.avif" 1800
    avif "$raw/$n-$m.png" "$media/full/$n-$m.avif" iw 28
  done
done
for m in dark light; do
  png "$raw/board-$m.png" "$media/board-$m.png" 1800
  avif "$raw/cost-$m.png" "$media/cost-$m.avif" 1060
  # The morning brief is a crop of the page's left column, shown at the width it was taken.
  avif "$raw/shift-brief-$m.png" "$media/shift-brief-$m.avif" iw
  cp "$media/shift-brief-$m.avif" "$media/full/shift-brief-$m.avif"
  for v in drag-to-group composer shifts; do
    publish "$media/$v-$m.mp4" cp "$raw/$v-$m.mp4"
    avif "$raw/$v-$m-poster.png" "$media/$v-$m-poster.avif" 1440 30
  done
  publish "$media/hero-$m.mp4" cp "$raw/hero-$m.mp4"
  avif "$raw/hero-$m-poster.png" "$media/hero-$m-poster.avif" 1440 30
done
avif "$raw/board-dark.png" "$media/themes/default.avif" 1000
avif "$raw/board-light.png" "$media/themes/light.avif" 1000
cp "$media/full/board-dark.avif" "$media/full/themes/default.avif"
cp "$media/full/board-light.avif" "$media/full/themes/light.avif"
for f in "$raw"/themes/board-*.png; do
  t=$(basename "$f" .png | sed 's/^board-//')
  avif "$f" "$media/themes/$t.avif" 1000
  avif "$f" "$media/full/themes/$t.avif" iw 28
done
echo "encoded into $media (raw shots kept in $raw for --from)"
