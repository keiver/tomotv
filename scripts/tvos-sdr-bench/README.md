# 4K SDR conversion benchmark

This standalone tvOS app runs locally without Jellyfin, AVPlayer or HLS. It uses the engine's VideoToolbox decoder, encoder and surface pool. The build script appends a Swift extension to a temporary copy of VideoTranscoder so the probe can measure private stages without editing the engine.

## Run on Apple TV

Use a local progressive HEVC Main 10 limited-range BT.2020 PQ source with one picture per packet and valid timestamps. Choose a complete GOP or a longer sample. The harness preserves input dimensions. The example copies the first 144 video packets from T106 into a temporary file. No audio or re-encoding is involved.

Set DEVICE, PROFILE and IDENTITY for the target TV, a development profile covering dev.keiver.SDRBench and its signing identity. Run from the repository root with the tvOS FFmpeg frameworks installed.

```bash
set -eo pipefail
out=$(mktemp -d)
ffmpeg -v error -i "$HOME/Movies/development-videos/T106 REMUX HDR10 T105 without DolbyVision 10min.mkv" \
  -map 0:v:0 -c copy -frames:v 144 "$out/sample.mkv"
bash scripts/tvos-sdr-bench/build.sh "$out" "$out/sample.mkv"
app="$out/SDRBench.app"
cp "$PROFILE" "$app/embedded.mobileprovision"
security cms -D -i "$PROFILE" > "$out/profile.plist"
team=$(/usr/libexec/PlistBuddy -c 'Print :TeamIdentifier:0' "$out/profile.plist")
plutil -create xml1 "$out/entitlements.plist"
plutil -insert application-identifier -string "$team.dev.keiver.SDRBench" "$out/entitlements.plist"
/usr/libexec/PlistBuddy -c "Add :com.apple.developer.team-identifier string $team" "$out/entitlements.plist"
plutil -insert get-task-allow -bool true "$out/entitlements.plist"
codesign --sign "$IDENTITY" --entitlements "$out/entitlements.plist" --generate-entitlement-der "$app"
xcrun devicectl device install app --device "$DEVICE" "$app"
xcrun devicectl device process launch --console --terminate-existing --device "$DEVICE" \
  dev.keiver.SDRBench --rounds 2 --rate 39871461 2>&1 | tee "$out/results.log"
```

Wait for DONE before stopping the console. Each round reverses the previous order. The default is one round at 39,871,461 b/s, matching the observed 4K SDR target. Use `--trial encode-8-d2` to isolate a case. Use `bash scripts/tvos-sdr-bench/build.sh "$(mktemp -d)" --check` for Swift type-checking alone.

## Read the results

Each RESULT contains a stage, output bits and maximum outstanding render jobs. Compare matching samples and rates. Check that the GPU name is A10X, dimensions are 3840×2160, frame counts match and thermal states are comparable. FAIL indicates an invalid trial. Inspect memory warnings separately.

| Stage   | What runs                                                                 |
| ------- | ------------------------------------------------------------------------- |
| control | Unmodified production process and drain with the requested HEVC profile   |
| decode  | Decode to P010 and discard frames                                         |
| render  | Decode and Core Image tone mapping at depth 1 or 3                        |
| encode  | Decode, Core Image and HEVC Main or Main 10 at depth 1, 2 or 3            |
| disk    | Same as encode at depth 3 with temporary sequential encoded packet writes |
| shader  | Experimental Metal PQ conversion and HEVC at depth 3                      |

The control uses the linked engine. Its historical `d1` label identifies the original trial. Use `e05bb33c` for the single-frame production baseline. The two-frame engine should be compared with encode at depth 2. Compare render and encode at equal depth to estimate the added cost of encoding. Compare disk against encode at depth 3. Disk measures buffered output writes only. It excludes source remux writes, fragment packaging and durable flushes. Shader uses a different luminance curve and chroma sampling. It is a timing experiment only.

Times are seconds. Wall covers local packet reads through drain and file close. Setup covers renderer and codec creation. Speed is media duration divided by wall time. Decode and encoder measure time spent in codec calls, including backpressure. Wait measures CPU blocking on render completion. GPU reports Core Image kernel time or Metal command duration. These measurements overlap. Peak footprint is sampled every 24 packets and at completion. Each encoding trial checks output packet timestamps against the source. No visual quality or HLS compliance claim follows from timing.

Repeat promising cases with a longer excerpt to check sustained throughput. The single-sample run cannot establish playback or seek behavior.
