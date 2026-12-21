#!/bin/bash
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
app="${1:?Pass the staged iPhone project directory}"
tc="${2:?Pass the Tailcat iOS build directory}"
themes="${3:?Pass the generated BuiltIns.swift path}"
project="$app/OrbitMobile.xcodeproj"

# The synchronized groups compile every source they contain, so stage into a new directory.
mkdir -p "$(dirname "$app")"
mkdir "$app"
mkdir -p "$app/Sources" "$app/Widget" "$app/include" "$project"

cp "$here/project.pbxproj" "$project/"
cp -R "$here/xcshareddata" "$project/"
cp -R "$here/Config" "$app/"
cp "$here/Widget-Info.plist" "$here/Refresh-Info.plist" "$here/PrivacyInfo.xcprivacy" "$app/"
cp "$here/OrbitActivity.swift" "$here/Widget/"*.swift "$app/Widget/"
cp "$here"/{Theme,Device,Conversation,Phone,MobileViews,AttachmentComposer,Transcript,TranscriptLayout}.swift "$app/Sources/"
cp "$here"/{OrbitActivity,StatusRefresh,Alerts,ExploreRead,ExploreViews}.swift "$app/Sources/"
cp "$here"/{MobileDictation,OnDeviceSpeech,MobilePlayback,MobileWork,MobileWorkViews}.swift "$app/Sources/"
cp "$themes" "$tc/swift/Sources/TailcatKit/"*.swift "$app/Sources/"
icon="$here/../../../build/AppIcon.icon"
cp -R "$icon" "$here/Assets.xcassets" "$app/Sources/"
cp "$icon/Assets/Vortex.svg" "$app/Sources/Assets.xcassets/Vortex.imageset/"
cp "$tc/cmd/libtailcat/tailcat.h" "$tc/swift/include/module.modulemap" "$app/include/"
cp "$tc/swift/build/libtailcat_ios.a" "$app/"
cp "$here/../../../LICENSE" "$app/Sources/Orbit-LICENSE.txt"
cp "$tc/LICENSE" "$app/Sources/Tailcat-LICENSE.txt"
