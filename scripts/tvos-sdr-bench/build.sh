#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out=${1:?Supply an empty temporary directory}
input=${2:?Supply a local PQ video or --check}
mkdir -p "$out"
out=$(cd "$out" && pwd)
dir=scripts/tvos-sdr-bench
engine=packages/tomo-engine/ios
sources=()
for f in "$engine"/LocalRemuxer/*.swift; do
  case ${f##*/} in
    LocalRemuxer.swift) ;;
    VideoTranscoder.swift)
      # Same-file extension for private frame and encoder access in the probe only.
      combined=$(mktemp -d "$out/sources.XXXXXX")
      cat "$f" "$dir/Stages.swift" > "$combined/VideoTranscoder.swift"
      sources+=("$combined/VideoTranscoder.swift") ;;
    *) sources+=("$f") ;;
  esac
done
libs=()
for name in Libavformat Libavcodec Libavutil Libswresample Libswscale Libavfilter Libdav1d Libuavs3d Libass Mbedtls Libzvbi; do
  libs+=(-F "$engine/Frameworks/$name.xcframework/tvos-arm64" -framework "$name")
done
app="$out/SDRBench.app"
if [[ "$input" == --check ]]; then
  mode=(-typecheck)
else
  [[ -f "$input" ]] || exit 1
  mkdir "$app"
  mode=(-o "$app/SDRBench" -liconv -lz -lbz2 -lxml2 -framework CoreText -framework Metal -framework AudioToolbox
        -framework VideoToolbox -framework CoreMedia -framework CoreVideo)
fi
xcrun --sdk appletvos swiftc -parse-as-library -swift-version 5 -target arm64-apple-tvos16.4 \
  -sdk "$(xcrun --sdk appletvos --show-sdk-path)" -module-cache-path "$out/cache" \
  -O -whole-module-optimization "${sources[@]}" "$dir/Benchmark.swift" "$dir/Render.swift" "${libs[@]}" "${mode[@]}"
if [[ "$input" != --check ]]; then
  cp "$input" "$app/input.video"
  cp "$dir/Info.plist" "$app/Info.plist"
  cp "$dir/PQ.metal" "$app/PQ.metal"
fi
