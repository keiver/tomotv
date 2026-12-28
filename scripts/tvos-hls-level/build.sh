#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out=${1:?Supply a temporary output directory}
app="$out/LevelProbe.app"
mkdir -p "$app"
engine=packages/tomo-engine/ios
sources=()
for f in "$engine"/LocalRemuxer/*.swift; do
  [[ ${f##*/} == LocalRemuxer.swift ]] || sources+=("$f")
done
libs=()
for name in Libavformat Libavcodec Libavutil Libswresample Libswscale Libavfilter Libdav1d Libuavs3d Libass Mbedtls Libzvbi; do
  libs+=(-F "$engine/Frameworks/$name.xcframework/tvos-arm64" -framework "$name")
done
xcrun --sdk appletvos swiftc -parse-as-library -swift-version 5 -target arm64-apple-tvos16.4 \
  -sdk "$(xcrun --sdk appletvos --show-sdk-path)" -module-cache-path "$out/cache" \
  -D DEBUG -whole-module-optimization "${sources[@]}" scripts/tvos-hls-level/LevelProbe.swift \
  "${libs[@]}" -liconv -lz -lbz2 -lxml2 -framework CoreText -framework Metal -framework AudioToolbox \
  -framework VideoToolbox -framework CoreMedia -framework CoreVideo -o "$app/LevelProbe"
cp "$HOME/Movies/development-videos/T98 REMUX DolbyVision P7.mkv" "$app/T98.mkv"
cat > "$app/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.keiver.LevelProbe</string>
<key>CFBundleExecutable</key><string>LevelProbe</string>
<key>CFBundleName</key><string>LevelProbe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleSupportedPlatforms</key><array><string>AppleTVOS</string></array>
<key>UIDeviceFamily</key><array><integer>3</integer></array>
<key>MinimumOSVersion</key><string>16.4</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
