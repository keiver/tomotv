# Releasing Tomo TV

Maintainer release workflow. For day-to-day builds, see
[Getting started](../README.md#getting-started).

One command produces App Store artifacts for iOS, Mac Catalyst, then tvOS:

```bash
npm run archive -- <next-build>            # archive, export signed IPA/PKG files, validate
npm run archive -- <next-build> --upload   # also upload all three platforms and their listings
npm run archive -- <next-build> --upload --no-testflight   # upload, without the external TestFlight submission
npm run archive -- <next-build> --upload --no-shots        # upload the binaries and the listing text, no screenshots
npm run testflight -- <next-build>         # upload all three platforms to TestFlight, nothing on the listing
```

`npm run testflight` is for a build only testers should get. It builds and uploads the three
platforms and runs the TestFlight step below, and sends nothing else: no App Store version is
opened, and no listing text, screenshots, build selection or accessibility labels go up. It runs
`npm run archive -- <next-build> --upload --no-listing` and takes `--no-testflight`. What to Test
still comes from the version's English What's New; without that file it is left as it is.

`--no-shots` is for a slow connection: the three binaries are about 125 MB together, the composed
screenshots about 470 MB. The listing text step then opens the draft version itself. A new version
keeps the previous version's screenshots, so the listing is complete without them; send new ones
with `npm run shots -- --render` and `npm run shots:upload` only when they changed.

### External TestFlight

Every build reaches the internal group "Tomo Internal Testers" on its own. `--upload` sets each
platform's build's What to Test (English) from that platform's English What's New for the version,
replacing any English text the build already has; `--no-testflight` still sets it. `--upload` also
sends each platform's build to the external group "Tomo Warrior Testers": it submits the build
for TestFlight beta review, then adds it to the group. Testers are notified once Apple approves it.

Apple allows one build of each version in review at a time, and each platform has its own slot.
Before submitting, the step asks App Store Connect whether a build of that version and platform is
waiting for review or in review. If one is, nothing is submitted and the step prints which build
holds the slot. Apple keeps no queue, so a build skipped this way stays "Ready to Submit"; once the
review ends, submit the one you want by hand:

```bash
node scripts/appstore-testflight.mjs <build> --platform IOS   # IOS, MAC_OS or TV_OS; all three without --platform
```

The first build of a version gets a full review. Later builds of the same version usually do not,
but each still needs its own submission. Apple takes at most six beta review submissions in 24 hours;
a refused submission is printed with Apple's reason and the build is not added to the group. A
failure in this step never stops the rest of the archive run. `--no-testflight` skips the submission.
`node scripts/appstore-testflight.mjs <build> --no-submit` sets What to Test alone.

A platform whose last version is still in review gets its build for TestFlight but keeps its
listing. Once that review ends, open the new version with
`npm run shots:upload -- --platform MAC_OS --create-version`, `npm run meta:upload -- --platform MAC_OS`
and `node scripts/appstore-attach-build.mjs <build> --platform MAC_OS`.

The argument is the build number (`CFBundleVersion`), stamped into `app.json`
before building so all three platforms share it. Keep increasing this shared
number; skipping ahead is fine, going backward is not. Prebuild regenerates `ios/` from
`app.json`, so that file is the only place the build number lives. Check the last
used number in App Store Connect before picking the next one.

- `.xcarchive`s land in `~/Library/Developer/Xcode/Archives/<date>/`, so they
  appear in Xcode Organizer for manual re-upload.
- Signed `.ipa`s, the Mac `.pkg`, and full build logs land in `build/release/<timestamp>/`
  (gitignored).

Validation and upload authenticate with an App Store Connect API key (App Store
Connect → Users and Access → Integrations, role App Manager). Keep the `.p8`
outside the repo and create a gitignored `.env.archive`:

```bash
ASC_KEY_ID=XXXXXXXXXX
ASC_ISSUER_ID=<issuer uuid from the same ASC page>
API_PRIVATE_KEYS_DIR=/absolute/path/to/dir/containing/AuthKey_XXXXXXXXXX.p8
```

The release bundle also reads a gitignored `.env.local` at the repo root. It must hold
Tomo's OpenSubtitles consumer key, or the build ships with OpenSubtitles off:

```bash
EXPO_PUBLIC_OPENSUBTITLES_API_KEY=<key from opensubtitles.com/en/consumers>
```

Without API credentials the default mode skips App Store validation;
Xcode-managed signing uses the account configured in Xcode. `--upload` requires
the API credentials above.

## Mac setup and local validation

The `TomoTV-macOS` scheme builds its own Mac Catalyst binary, with the same bundle
ID `dev.keiver.tomotv` and keychain group as iOS. It targets macOS 13.4 or later, with
both Apple Silicon and Intel architectures. `npm run clear` prepares iOS, Mac,
then tvOS in the root workspace; `npm run clearmac` prepares only Mac. The generated
Mac project lives in `macos/`, with source-built Expo modules and its own Pods.
`npm run prebuild:all` and `npm run prebuild:mac` prepare projects without opening
Xcode or starting Metro. Use the Mac scheme's **My Mac (Mac Catalyst)** destination.
Both iOS and Mac projects hide **Mac (Designed for iPad)** in Xcode; Mac development
uses the Catalyst scheme. The Mac project also hides **Apple Vision (Designed for
iPad)**; iPhone and iPad remain the UIKit base destinations. The separate iOS
project retains its Apple Vision destination. These settings do not change App Store
availability. Under universal purchase, releasing the macOS version replaces the
iOS-on-Mac listing and updates its existing users to the Mac app.
Native prebuilds and archives share a lock: starting another command while one
is using the generated projects waits, so their temporary directory moves cannot
overwrite another platform.
Each app target depends explicitly on its own Pods project, so the shared
workspace cannot select an iOS library while building the Catalyst scheme.
All three Podfiles resolve Expo autolinking from their own directory, so Mac and
tvOS codegen writes into `macos/` and `tvos/` instead of the separate iOS tree.

All three targets build Expo modules from source (`usePrecompiledModules: false`
in `app.json`): Expo's precompiled XCFrameworks only load in the Swift compiler
that built them. All three Podfiles turn on `COMPILATION_CACHE_ENABLE_CACHING`;
the cache lives in `DerivedData/CompilationCache.noindex` and survives
`prebuild --clean`. After CocoaPods integration,
`scripts/prebuilt-swift-imports.rb` removes source-module search paths for
framework-only pods, preventing old Swift modules in DerivedData from shadowing
the XCFramework interfaces. Source-built pods retain their search paths. The
iOS hook is regenerated by `plugins/withMacCatalyst.js`, including after `clear`.

During CocoaPods framework embedding, the Mac project repairs the versioned
layout of `React.framework` and `ReactNativeDependencies.framework` before
architecture stripping and automatic signing. Their privacy manifests and
React's `RCTI18nStrings.bundle` go in the version's `Resources` directory;
the framework root contains only `Versions` and the standard executable and
`Resources` links. The hook is generated by `plugins/withMacCatalyst.js` and
`scripts/catalyst-frameworks.rb`, and calls `scripts/fix-catalyst-framework.py`
for both Debug and Release, including after `clear` and during `archive`.

The Mac archive signs automatically, with the existing App Store Connect API key
and `-allowProvisioningUpdates`. The export signs manually: `scripts/exportOptions-macos.plist`
names the Apple Distribution certificate, the 3rd Party Mac Developer Installer
certificate for the package, and the `TomoTV Mac Catalyst App Store` profile.
The existing iOS/tvOS export settings stay in place.

Native build commands check the optional Metal Toolchain. If it is missing they
explain the requirement and ask before running
`xcodebuild -downloadComponent MetalToolchain`. The installer refreshes Xcode's
tool lookup cache and verifies the compiler. For explicit unattended consent:

```bash
npm run setup:xcode -- --install
# Or, for an unattended build:
TOMOTV_INSTALL_XCODE_COMPONENTS=1 npm run prebuild:all
```

Manual steps for the first Mac release:

1. In the existing TomoTV App Store Connect record, add **macOS** and open the
   version matching `app.json`. Keep the same app record and bundle ID for
   universal purchase. Complete Mac pricing, availability, review information,
   and any platform-specific declarations requested by App Store Connect.
2. Capture the nine screens listed by `npm run shots -- --list --device mac`.
   Put real 16:10 captures in `applestore/captures/mac/<shot-id>.png`, preferably
   2880×1800 or 2560×1600. Optional translations go in
   `applestore/captures/{de,fr,es}/mac/`; missing translations use the English
   capture with translated captions. Mac captures are manual; simulator capture
   skips Mac. Review the composed contact sheets before uploading.
3. Test on Apple Silicon and a supported Intel Mac: login/Quick Connect, saved
   credentials after relaunch, playback and seeking, audio/subtitle switching,
   Live TV, downloads/offline playback, books, keyboard/mouse, resizing, and
   fullscreen. Test an upgrade from the existing iPad app running on Mac with
   real saved settings, keychain credentials, and downloads. A universal build
   verifies compilation; it does not replace the Intel hardware check.
4. Review the Mac build in TestFlight and submit it manually in App Store Connect.

Apple references: [adding a platform](https://developer.apple.com/help/app-store-connect/create-an-app-record/add-platforms),
[automatic distribution signing](https://help.apple.com/xcode/mac/current/en.lproj/devff5ececf8.html),
and [Mac screenshot sizes](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications).

iPhone Duo screenshots are one landscape set (2853×2007). Each shot has two
captures in `applestore/captures/duo/`: `<shot-id>.outer.png`, closed, portrait
1398×2034, and `<shot-id>.inner.png`, open, landscape 2853×2007. A Desktop
folder named `iPhone Duo` works too; `npm run shots` sorts its images by shape.
A shot's `layout` in `applestore/shots.config.json` draws both side by side
(`pair`, the default) or one screen (`inner`, `outer`). The Duo shows its status
bar in the side column, which the renderer does not restamp, so set the clock
on the simulator before capturing:

```bash
xcrun simctl status_bar booted override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 --batteryState charged --batteryLevel 100
```

Local release checks:

```bash
npm run test:release
npm run shots -- --check-captures
npm run shots -- --render
npm run shots:upload -- --dry-run
npm run meta:upload -- --check
```

`archive --upload` checks App Store versions, text, and real captures before
building. It composes directly from `captures/`, rejects placeholder/stale
screenshots, uploads each device's screenshots to its App Asset Library
placement group (Mac to `MAC_PROFILE`), skips devices marked `"upload": false`
in `applestore/shots.config.json`, and selects the exact shared build number
after processing. The Mac PKG verification checks the
installer/app signatures, bundle version, sandbox networking, and both Catalyst
architectures. Initial Mac versions omit What's New because Apple does not
accept that field on a platform's first release; later Mac releases require it.

FFmpeg's Catalyst slices belong to `ffmpeg-n8.1.3-tomo.8`. Confirm iOS, Mac
Catalyst and tvOS work locally before publishing that release. The checked-in lock must contain the
SHA256 checksums of those exact ZIPs. Publishing/pushing remains a maintainer
action; building locally does neither.

To install locally built ZIPs before that release exists, first write their real
checksums into `packages/tomo-engine/ffmpeg-lock.json`, then run
`TOMO_FFMPEG_ARTIFACTS_DIR=.ffmpeg-build/dist npm run fetch:ffmpeg`. This uses the
same checksum verification as downloading the published release.

## The listing

`--upload` carries the listing too, in every store language: `npm run shots -- --render` and
`npm run shots:upload` for the screenshots, then `npm run meta:upload` for the
text. Both read the same API key.

The text comes from `applestore/listing.json` (name, subtitle, promotional text,
keywords, description) and `applestore/whats-new/<version>.json` (the release
notes); the editorial record behind it is
[`memories/CLAUDE-apple-store-metadata.md`](../memories/CLAUDE-apple-store-metadata.md).
Name and subtitle go to the app info, description, keywords, promotional text and
What's New to the version. A missing What's New for the version in `app.json`
stops the offline check; during upload, the field is omitted for a platform's
first release.

The App Review notes are `reviewNotes` in `applestore/listing.json`, one text for
every platform. `{demoAccountName}` and `{demoAccountPassword}` in it are filled at
upload from the sign-in fields of each version's App Review Information on App Store
Connect, so the username and password are set there and never written to the
repository. Only the notes are sent. A version with no App Review Information, or
with an empty sign-in field, stops the upload; `--dry-run` prints the notes with
the placeholders left in.

Before a release, write the English What's New into
`applestore/whats-new/<version>.json` and translate it with the local model:

```bash
npm run notes                 # draft every language, print, write nothing
npm run notes -- --write      # and write the notes into the JSON
npm run meta:upload -- --dry-run
```

A block already in the file is never rewritten, so the run above only drafts what
is missing; `npm run archive -- <build> --upload --notes` runs it before the
listing text goes up. `--redo` drafts over the notes again, `--redo promo` over
the promotional text after its English changes, `--redo all` over both.
`npm run notes -- --show` prints every block for the current version and calls
nothing.

`npm run notes` needs ollama on `127.0.0.1:11434`; nothing leaves the machine and
nothing is billed. It checks each draft against the glossary, the register and
the store limit, and hands a failing one back to the model with what was wrong.
A draft it accepts still needs a native reader.

## Accessibility labels

The product page's Accessibility Nutrition Labels are set per device in App Store Connect, not in
the binary, and they go live the moment they are published.
[`scripts/appstore/accessibility.json`](../scripts/appstore/accessibility.json) holds the answers
for each device, and the store is made to match it.

```json
{
  "IPHONE": { "supportsCaptions": true, "supportsVoiceover": false, ... },
  "IPAD": { ... },
  "MAC": { ... },
  "APPLE_TV": { ... }
}
```

Every device lists every feature Apple offers on it, true or false. Apple offers no Voice Control on
Apple TV and no Larger Text on Mac, so those two keys are left out there. A feature is true only when
every common task works with it on that device (Apple's evaluation criteria, App Store Connect Help >
Manage app accessibility).

`npm run archive -- <build> --upload` does the rest:

1. Before building, `--check` checks the file. A broken file stops the run.
2. After the listing text, step 10 compares each device's answers with the store, and where they
   differ creates or updates the draft and publishes it. A device whose platform has no live
   version is skipped. A failure here does not stop the archive; the summary says to run
   `npm run meta:a11y -- --publish`.

The archive never writes the file. When the app's accessibility support changes, edit the device's
answers and commit; the next `archive --upload` publishes them.

By hand:

```bash
npm run meta:a11y -- --check      # check the file, offline
npm run meta:a11y -- --dry-run    # what would be created, updated and published; writes nothing
npm run meta:a11y                 # write the drafts, publish nothing
npm run meta:a11y -- --publish    # write the drafts and publish them
```

Apple publishes only for devices that have a live version, and its API reference does not say
whether a new draft is accepted for a device that already has a published declaration; a refusal is
printed with Apple's own error, per device.
