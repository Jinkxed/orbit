#!/bin/bash
set -eu
export GOTOOLCHAIN=go1.27.5
cd "$(dirname "$0")/.."
root="$PWD"
out="$root/resources/bin"
mkdir -p "$out"
# Compile with upstream's pinned module graph and reduced feature set.
tc="$(go mod download -json github.com/tailscale/tailcat@v0.8.0 | node -e '
const m = JSON.parse(require("fs").readFileSync(0, "utf8"))
if (!m.Dir || m.Sum !== "h1:GQbVaowfKqUFGteXbZuuDYRFB4SINAw1IJgrmoQj5/Y=") throw Error("Cannot verify Tailcat")
console.log(m.Dir)')"
(cd "$tc" && go build -trimpath -tags "$(cat build-tags.txt)" -ldflags "-s -w" -o "$out/orbit-mobile" "$root/native/mobile/gateway.go")
install -m 644 "$tc/LICENSE" "$out/Tailcat-LICENSE"
install -m 644 "build/AppIcon.icon/Assets/Vortex.svg" "$out/Vortex.svg"
xcrun swiftc -parse-as-library -swift-version 6 -O native/mobile/Pairing.swift -o "$out/orbit-pairing"
