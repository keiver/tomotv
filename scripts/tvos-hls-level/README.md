# T98 HEVC level probe

This standalone tvOS app bundles the local T98 fixture and compiles Tomo’s engine directly. It serves the production master unchanged on loopback and observes playback through 10.9 seconds. A player failure or 45 seconds of observation ends the trial early. Check the HTTP requests, picture readiness, errors and playback position in the console. DONE indicates that observation finished.

Run from the repository root with the tvOS FFmpeg frameworks installed. Use a development profile valid for dev.keiver.LevelProbe on the target TV and the corresponding signing identity. Set PROFILE, IDENTITY and DEVICE in the shell.

```bash
set -e
out=$(mktemp -d)
bash scripts/tvos-hls-level/build.sh "$out"
app="$out/LevelProbe.app"
cp "$PROFILE" "$app/embedded.mobileprovision"
security cms -D -i "$PROFILE" > "$out/profile.plist"
team=$(/usr/libexec/PlistBuddy -c 'Print :TeamIdentifier:0' "$out/profile.plist")
plutil -create xml1 "$out/entitlements.plist"
plutil -insert application-identifier -string "$team.dev.keiver.LevelProbe" "$out/entitlements.plist"
/usr/libexec/PlistBuddy -c "Add :com.apple.developer.team-identifier string $team" "$out/entitlements.plist"
plutil -insert get-task-allow -bool true "$out/entitlements.plist"
codesign --sign "$IDENTITY" --entitlements "$out/entitlements.plist" --generate-entitlement-der "$app"
xcrun devicectl device install app --device "$DEVICE" "$app"
xcrun devicectl device process launch --console --terminate-existing --device "$DEVICE" dev.keiver.LevelProbe
```

Wait for DONE before stopping the console. The app displays the current trial on the TV.

## Historical A/B comparison

To reproduce the [original experiment](../../docs/hdr-sdr-playback.md), use this probe with the engine from `82e2f974` and append `--compare-levels` after the bundle identifier in the launch command. The comparison requires an engine that generates `hvc1.2.4.L183.B0` for SDR. It aborts if the encoder selects a different declaration.

The trials run in A, B, B, A order. A serves the original master. B changes only the SDR level in the master from L183 to L153 and leaves the bitstream untouched. This deliberate mismatch isolates variant selection. It cannot verify decoder compatibility. Each trial uses a fresh URL and AVPlayer and stops after two seconds of playback, failure or a 45-second timeout. All four share one engine session, so later trials can reuse generated media.
