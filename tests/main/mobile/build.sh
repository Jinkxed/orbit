#!/bin/bash
# Use a throwaway, checksum-verified copy of the pinned upstream package.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
sources="$root/native/ios/App"
stage_only=false
if [ "${1:-}" = --stage-only ]; then
  stage_only=true
  shift
fi
out="${1:?Pass an absolute temporary build directory}"
case "$out" in /*) ;; *) echo "Build directory must be absolute" >&2; exit 1 ;; esac
app="$out/iPhone"
tc="$out/tc"
if [ -e "$app" ] || [ -L "$app" ] || [ -e "$tc" ] || [ -L "$tc" ]; then
  echo "iPhone project or Tailcat build already exists. Use a fresh build directory." >&2
  exit 1
fi
mkdir -p "$out"
cd "$out"
export GOTOOLCHAIN="${GOTOOLCHAIN:-go1.27.5}"
src="$(go mod download -json github.com/tailscale/tailcat@v0.8.0 | node -e '
const m = JSON.parse(require("fs").readFileSync(0, "utf8"))
if (!m.Dir || m.Sum !== "h1:GQbVaowfKqUFGteXbZuuDYRFB4SINAw1IJgrmoQj5/Y=") throw Error("Cannot verify Tailcat")
console.log(m.Dir)')"
# Build the iOS archive from a fresh copy so earlier outputs cannot enter the project.
cp -R "$src" "$tc"
chmod -R u+w "$tc"
chmod +x "$tc/swift/script/clangwrap-ios.sh"
cd "$tc"
export CGO_ENABLED=1
make -s -C swift ios
node "$here/themes.mjs" "$out/BuiltIns.swift"
bash "$here/stage.sh" "$app" "$tc" "$out/BuiltIns.swift"
if "$stage_only"; then
  exit 0
fi

tags="$(cat build-tags.txt)"
CGO_CFLAGS=-mmacosx-version-min=14.0 CGO_LDFLAGS=-mmacosx-version-min=14.0 MACOSX_DEPLOYMENT_TARGET=14.0 go build -buildmode=c-archive -tags "$tags" -ldflags "-s -w" -o "$out/mac.a" ./cmd/libtailcat
mkdir -p "$out/transport"
cp "$here/transport_test.go" "$root/native/mobile/gateway.go" "$out/transport/"
go test -c -tags ts_omit_portmapper,ts_omit_captiveportal -o "$out/gateway" "$out"/transport/*.go
xcrun swiftc -target arm64-apple-macos14 -swift-version 6 -parse-as-library "$sources/Alerts.swift" "$here/SmartAlertsTests.swift" -o "$out/smart-alert-tests"
"$out/smart-alert-tests"
common=("$sources/Theme.swift" "$out/BuiltIns.swift" -swift-version 6 -parse-as-library -I "$app/include" swift/Sources/TailcatKit/*.swift "$sources/Phone.swift" -framework CoreFoundation -framework Security -lresolv)
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" "$out/mac.a" "$here/fixtures/Driver.swift" -o "$out/phone"
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" "$sources/AttachmentComposer.swift" \
  "$sources/MobileDictation.swift" "$here/MobileDictationTests.swift" "$out/mac.a" -o "$out/dictation-tests"
"$out/dictation-tests"
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" "$sources/MobilePlayback.swift" \
  "$here/MobilePlaybackTests.swift" "$out/mac.a" -o "$out/playback-tests"
"$out/playback-tests"
xcrun swiftc -target arm64-apple-macos14 -swift-version 6 -parse-as-library \
  "$sources/TranscriptLayout.swift" "$here/TranscriptTests.swift" -o "$out/transcript-tests"
"$out/transcript-tests"
common+=("$sources/MobilePlayback.swift" "$sources/Conversation.swift" "$sources/AttachmentComposer.swift" "$sources/Transcript.swift")
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" -D COMPANION "$sources/Device.swift" "$here/fixtures/Demo.swift" "$out/mac.a" -o "$out/companion"
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" -D COMPANION "$sources/Device.swift" "$sources/MobileViews.swift" "$here/ReceiptTests.swift" "$out/mac.a" -o "$out/receipt-tests"
"$out/receipt-tests"
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" -D COMPANION "$sources/Device.swift" "$here/ControlsTests.swift" "$out/mac.a" -o "$out/control-tests"
"$out/control-tests"
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" -D COMPANION -D EXPLORE_TESTS "$sources/Device.swift" "$sources/ExploreRead.swift" "$here/ExploreReadTests.swift" "$out/mac.a" -o "$out/explore-tests"
"$out/explore-tests"
xcrun swiftc -target arm64-apple-macos14 "${common[@]}" "$sources/Device.swift" "$out/mac.a" -o "$out/device"
xcrun swiftc -target arm64-apple-macos14 -swift-version 6 -parse-as-library -D PAIRING_TESTS \
  "$root/native/mobile/Pairing.swift" "$here/PairingTests.swift" -o "$out/pairing-tests"
"$out/pairing-tests"
install -m 644 "$root/build/AppIcon.icon/Assets/Vortex.svg" "$out/Vortex.svg"
xcrun swiftc -target arm64-apple-macos14 -swift-version 6 -parse-as-library "$root/native/mobile/Pairing.swift" -o "$out/pairing"
xcodebuild -project "$app/OrbitMobile.xcodeproj" -scheme OrbitMobile -configuration Release -destination 'generic/platform=iOS' \
  -derivedDataPath "$out/DerivedData" CODE_SIGNING_ALLOWED=NO build
