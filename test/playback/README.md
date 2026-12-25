# Playback Regression Suite

Plays real media through the real app on a simulator, exactly like production playback: deep link into the player, real Jellyfin server, real on-device remux engine. Detects three regression classes:

1. **Wrong playback path**: the state machine must choose the manifest's expected mode (`direct` / `localRemux` / `transcode`), and a localRemux item silently falling back to server transcode fails even when playback looks fine on screen.
2. **Broken playback**: position must advance past `progressMin` with no error events.
3. **Changed remux output**: the engine's loopback HLS is hashed by host ffmpeg against committed baselines. Stream-copied video compares exact packet hashes (which embed PTS, so timeline and subtitle-sync shifts diff). Device-transcoded video and re-encoded AAC compare stream layout, frame counts, and durations with tolerances, since those encodes are not bit-exact.

```
npm run test:playback                        # all items, needs one booted simulator
npm run test:playback -- --only T05,T07      # subset (also forces manifest-skipped items)
npm run test:playback -- --update-baselines  # rewrite baselines from a KNOWN-GOOD build
npm run test:playback -- --udid <UDID>       # target and boot a specific simulator
npm run test:playback -- --list              # print the manifest and exit
npm run test:playback -- --release           # build Release for the simulator, install it, then run
npm run test:playback -- --app <path.app>    # install a simulator build first, then run
```

## Release builds

The suite runs a Release build in a simulator: the code and JS bundle that ship, with `__DEV__` off and no Metro. The probe, `dev-session` and `dev-prefs` links answer in any build compiled for a simulator (`SUITE_LINKS_ENABLED` in `utils/hostEnvironment.ts`) and in no build compiled for a device, so TestFlight and App Store binaries never arm them.

```
npm run test:playback -- --udid <UDID> --release   # builds tvos/ for a TV simulator, ios/ for iPhone and iPad
npm run build:sim-release -- tvos                  # the same build alone; prints the .app path for --app
```

The build reads the trees `npm run prebuild:dual` leaves. `--release` and `--app` install over the simulator's current build, so the app keeps its sign-in and the dev build is replaced until the next `npm run ios`. The run prints `App: <version> (<build>), JS in the app` for a Release build and `JS from Metro` for a dev build.

## First-time setup

### Host manifest acceptance

Unit tests cannot establish which HLS variant AVPlayer actually selects. The host
drill captures the engine configuration the app sends and plays the native engine's
loopback HLS through macOS AVPlayer. It does not launch or control the Apple TV.

For a captured config on an unthrottled link, run:

```sh
TOMO_DRILL_CONFIG=/private/tmp/item-config.json \
TOMO_DRILL_OUT=/private/tmp/item-timeline.jsonl \
TOMO_DRILL_SECONDS=60 TOMO_DRILL_WINDOW=1 TOMO_DRILL_CAP=1 \
TOMO_DRILL_EXPECT_ORIGINAL=1 \
swift test --package-path packages/tomo-engine --filter SlipstreamDrillTests
```

The strict mode requires playback progress, source presentation dimensions,
original-video access-log entries, no server-rendition requests (audio included),
and no AVPlayer error-log events. Check Jellyfin's FFmpeg-start log entries for
the same source and time window too: an engine `copy` plan alone does not prove
the player consumed that stream or that no server encoder ran.

Keep slow-link coverage separate:

```sh
node scripts/abr-drill.mjs --host --items T101 --scenarios S2,S4 \
  --results /private/tmp/tomo-manifest-matrix/results.md
```

S2 holds 1.5 Mbps; S4 changes from 1.5 to 30 Mbps. Do not enable the strict
original-only assertion for scenarios that intentionally require fallback.
Host results are not physical-tvOS certification or validation of Apple's private
yellow HUD fields. Configs contain literal `${JELLYFIN_URL}` and
`${JELLYFIN_API_KEY}` references, never credentials. Native tests resolve them
from environment variables in memory. Configs and tests are versionable files;
there are no playback-artifact ignore rules or private test-file requirements.
The host matrix enables strict original-only assertions automatically for S1.

The native master resolves video codec identifiers from the muxed initialization
segment and audio codecs/channels from the selected output parameters before
publishing a ready local source. Metadata estimates remain necessary when a slow
link leaves the original unopened. `SCORE` ranks eligible variants; it cannot
make a wrongly declared codec or audio channel configuration eligible.

### Fast-link transport tests

Requires macOS and Xcode. Run from the repository root:

```sh
swift test --package-path packages/tomo-engine --filter FastLinkPlaybackTests
```

Optional source-file check (requires ffprobe):

```sh
TOMO_FAST_LINK_SOURCE=/path/to/video.mkv TOMO_FAST_LINK_START=16 \
FFPROBE=/path/to/ffprobe swift test --package-path packages/tomo-engine \
  --filter FastLinkPlaybackTests/testActualSourceDoesNotRequestServerTranscoding
```

- Asserts playback progress, original dimensions, and zero server-transcode requests.
- Uses local HTTP and macOS AVPlayer; does not validate Jellyfin or tvOS.
- Fails on any AVPlayer error-log entry, including bandwidth declaration errors.

### Environment

```bash
export JELLYFIN_URL=http://localhost:8096
export JELLYFIN_API_KEY='<your API key>'
npm run make:test-media -- --with-library   # builds the media set, registers the libraries
npm run test:playback
```

`scripts/make-test-media.mjs` rebuilds the surround/lossless half of the set from
nothing: it generates the synthetic matrix with Jellyfin's bundled ffmpeg, downloads
the real-encoder samples it cannot synthesise and, only under `--with-library`,
registers the three Jellyfin libraries and attaches posters over the API. That step
is opt-in because it mutates whatever server `JELLYFIN_URL` points at, which is
somebody's personal one. It is idempotent, so re-running it only fills gaps.
Source URLs and checksums for every downloaded file are recorded in
`test/playback/media-sources.json`.

## Assumptions the suite depends on (read this when lost)

**Test media lives OUTSIDE the repo**, flat, named `T<NN> <PATH> <detail>.<ext>`, in
three folders. These three paths are the fixture roots the driver anchors on:

| Folder                          | Contents                                      |
| ------------------------------- | --------------------------------------------- |
| `~/Movies/development-videos/`  | every video fixture, T01-T45, T60-T102        |
| `~/Music/Development Audio/`    | the stereo audio-only items T50-T55           |
| `~/Music/Development Surround/` | the surround audio-only items T56 and T70-T73 |

The video folder is `development-videos`, not `Development Videos`: a second
directory of the same fixtures under the older name held copies of T07/T08/T11 with
different durations, so a title resolved to either file at random. Both were merged
here on 2026-08-12. The pre-merge originals are gone: the backup that held them no
longer exists, so a fixture's original filename is not recoverable.

Only titles and tiny JSON baselines are in git. The T01-T44 originals came from
Blender open movies and the IETF Matroska test files (see memories/CLAUDE-testing.md,
Manual Testing Videos) and are **not** regenerable by script; everything from T60 up
is, via `npm run make:test-media`. Per-fixture origin is recorded in
[`provenance.json`](./provenance.json).

**Every run brings up its own Jellyfin.** The driver starts a `jellyfin/jellyfin`
container (`scripts/lib/jellyfin-rig.mjs`, removed when the run ends), mounts the
three roots above into it read-only, one library per root with every metadata
provider off, and adds the generated Live TV channels as its tuner. Docker must be
running. No other Jellyfin is read or written; the roots are overridable with the
`JELLYFIN_FIXTURE_ROOTS` environment variable.

The driver resolves manifest titles to item ids fresh every run, matching by item
Name or by file-path basename among items whose own directory is one of the roots.
Two files sharing a title inside a root fail the run loudly.

`npm run make:test-media -- --with-library` registers three named libraries on the
server `JELLYFIN_URL` names. The suite does not need them.

**Posters go through the API, not the media folder.** A sibling `<name>-poster.jpg`
also lands as its own item in a library that accepts photos. The older items still do
it the file way and carry that clutter; the generator uploads to
`/Items/{id}/Images/Primary` instead.

**Environment variables** are the only credential source. The runners do not read
credential files or extract credentials from the server database:

```
JELLYFIN_URL=http://localhost:8096
JELLYFIN_API_KEY=<Dashboard -> Advanced -> API Keys>
# optional: BUNDLE_ID=dev.keiver.tomotv
# optional: JELLYFIN_USER=<name> and JELLYFIN_PASSWORD=<pw>, the run signs the app in itself (dev builds)
```

Device ABR drills additionally require `JELLYFIN_ACCESS_TOKEN` and
`JELLYFIN_USER_ID`, with optional `JELLYFIN_DEVICE_ID`, in the environment.

`JELLYFIN_URL` names the server the app normally uses. The run does not test against it: it signs a dev build into the throwaway Jellyfin through the `tomotv://dev-session` link (`app/dev-session.tsx`, `__DEV__` only), and when it ends it signs the app back into `JELLYFIN_URL` with `JELLYFIN_USER` and `JELLYFIN_PASSWORD`. Without those two the app is left signed into a server that is gone, and the run says so.

**A dev build needs Metro.** Run `npm start` first; the suite prewarms the app once per run so the first item does not eat the JS bundle download. The app must be installed on the target simulator (`npm run ios` / `npm run both`).

The prewarm does not cover a COLD bundle for a platform Metro has not built yet. The first iOS run after a tvOS run pays a full iOS bundle build, the deep link is served minutes late, and every item reads "no probe events" while the app is in fact playing correctly. Check the saved probe events' timestamps against the run: events arriving after the driver gave up is the signature. Run one item first (`--only T01`) to warm the platform, then start the suite.

**Host tools:** `ffmpeg`/`ffprobe` on PATH (`brew install ffmpeg`), Xcode simctl. Host-side validation works because the simulator shares the Mac's network stack, so the engine's `127.0.0.1:<port>` HLS server is reachable from the terminal. This does NOT hold for a physical device; on-device runs get mode and progress assertions only unless validation is reworked.

## How one item runs

1. Force-quit the app, reset the item's resume position via the API.
2. `xcrun simctl openurl <sim> "tomotv://player?videoId=<id>&probe=<listener URL>"` (on a device, `devicectl device process launch --payload-url`) cold-starts the app straight into the real player screen, which autoplays.
3. `services/playbackProbe.ts` (armed ONLY by a `probe` param in a dev or simulator build, `SUITE_LINKS_ENABLED`; inert otherwise) POSTs each event to the driver's HTTP listener as it happens: chosen mode, stream URL, errors, retries, positions. The item ends on an event (`ended`, a fatal error, or progress past `progressMin`); the only other bound is the play window plus 60s. A simulator reaches the listener on `127.0.0.1`; a device on the Mac address of the interface that routes to the device's Jellyfin session (`PROBE_HOST` overrides it). Each item's events are saved to the run's work directory.
4. After the play window, with the app still alive so the remux session survives, the driver ffprobes the loopback master playlist and hashes the first 30s, then compares against `baselines/<TNN>.json`.
5. Force-quit, next item.

## Manifest fields (`manifest.json`)

- `title`: Jellyfin item name = filename without extension. The contract between repo and media folder; rename a file and this must follow (the item also gets a new id, which is fine).
- `mode`: expected playback mode. `allowRetry` + `finalMode`: for items whose real-world behavior is a legitimate auto-retry (T54: AVPlayer has no Ogg demuxer, direct fails, app retries with transcode).
- `validate`: `copy` (exact video packet hashes), `devtc` (tolerant, VideoToolbox re-encode), `subsync` (server-lane subtitle-sync invariant, see below), `live` (the engine's live window, see Live TV below), `none` (mode + progress only).
- `expect`: post-remux stream layout (codecs, subtitle rendition count, audio rendition count, VIDEO-RANGE). Live items: `audioTracks` (renditions the master must offer), `video`, `audio` and `resolution` (what ffprobe reads off the engine's output) and `discontinuity` (an `EXT-X-DISCONTINUITY` must be in the window after the play).
- `expect.tier`: the engine's tier report, `copy` for a ladder-eligible file (video and audio from the server, HDR included): the link carries it, so the master names the copy alone, with no `t0.m3u8` rungs and no `audio-lo` group. The report reaches the probe file, so a device checks it too. On every target a `localRemux` item whose engine reports rungs `listed` fails. Rung shape on a thin link is covered by the engine's `MasterPlaylistTests` and the ABR drill.
- `live`: a Live TV channel, resolved by name from `/LiveTv/Channels` instead of from the fixture roots.
- Generate `T127 REMUX HEVC HLG.mkv` with `node scripts/make-test-media.mjs --only T127 --no-download`. The top row has five HLG steps from black to peak white. The bottom row has 75% color bars and a moving frame counter.
- T118 and T126 require hardware AV1 decoding even with `--only`. The runner records unsupported targets in `skipped` outside the pass count. Missing capability data fails setup. Supported targets must report AV1 copy, display readiness and playback with server transcoding disabled.
- `skip` applies only to default simulator runs. Physical devices include these cases. Check the selection with `npm run test:playback -- --device "Main Bedroom" --list`. T97, T98 and T106 require the local MKVs named in the manifest under `~/Movies/development-videos`. The generator does not supply them. A missing fixture fails resolution.
- Server work, every target: the driver reads the Jellyfin server's log (`JELLYFIN_LOG_DIR`) from where each item starts, and skips the check when no log is readable. An item whose lane is not `transcode` fails if Jellyfin started ffmpeg on its file (`TranscodeManager` or `SubtitleEncoder`); a `transcode` item fails if it started none.
- `playSeconds` / `progressMin`: play window and minimum position, lowered for short files.

## Known issues

- **T31 hash validation is off.** A tiny file's device transcode reaches EOF in seconds and the 20-segment window evicts the head. An out-of-window request queues a seek-restart rather than a 404, so validation is likely liftable; it needs a fixture that plays past the window and seeks back, which the driver cannot express yet.
- **T10 HEVC HDR10 PQ fails on the tvOS simulator** (NSURLError -1002 on the PQ master, and the server HDR transcode also fails there). The PQ path was built against real-device behavior; needs a device run.
- **Filename misnomers**: T05's audio is DTS 5.1 (not TrueHD); T27's VC1 file has no audio stream at all. Left as-is because renaming re-creates the Jellyfin items.
- **E-AC-3 7.1 cannot be generated.** FFmpeg's `eac3` encoder tops out at 5.1 and silently downmixes, so the 8-channel E-AC-3 case comes from the real `7_pt_1.eac3` sample (T80). T62 carries the synthetic 8-channel case as FLAC instead.

## T44: the server-HLS subtitle-sync guard (`validate: "subsync"`)

A subtitle inside the media file never reaches a server lane: Jellyfin answers any request for one by extracting every subtitle track from the whole file, uncancellable (its issue #17499), so the app never asks. A text sidecar beside the file is converted by Jellyfin with no extraction and rides the engine gateway's master as a rendition the engine serves from `Stream.vtt` with its ASS markup rendered: plain WebVTT, no `X-TIMESTAMP-MAP`, cues at absolute source time, against server rungs rewrapped to fMP4 behind `EXT-X-MAP` on a timeline that starts at 0. T44 pins the invariant: its video is ASUS V1 (`asv1`), a codec outside `TRANSCODABLE_VIDEO_CODECS`, so `video codec unsupported` holds it on the server lane whatever size or hardware is in play, and its SRT sidecar is the rendition. `services/__tests__/localRemux.test.ts` pins that decline, so growing the allowlist fails there instead of retiring this guard in silence. The title still says Theora because it must match the file on disk. The driver fetches the master the app actually played, probes the first segment (behind its init section when the playlist has `EXT-X-MAP`), and fails on: no subtitle rendition, a rendition with no cues, segments not the shape their playlist declares, or a subtitle time base more than 0.5s from the first segment's time (the map's, or 0 for a sidecar).

The video carries a burned-in clock and every cue echoes it ("IN SYNC if clock reads 00:00:14 - 00:00:16"), so on a physical device, where host-side validation cannot reach the stream, sync is verifiable by eye, including after seeks.

Regenerate it (Jellyfin's ffmpeg has the `asv1` encoder). The cues are a sidecar named after the file, which Jellyfin attaches on the next library scan; the mkv carries no subtitle track of its own:

```bash
python3 -c "
lines = []
for i in range(45):
    a, b = i * 2, i * 2 + 2
    fmt = lambda s: f'00:{s // 60:02d}:{s % 60:02d}'
    lines += [f'{i + 1}', f'{fmt(a)},000 --> {fmt(b)},000', f'IN SYNC if clock reads {fmt(a)} - {fmt(b)}', '']
open('$HOME/Movies/development-videos/T44 SERVER Theora SRT subsync.eng.srt', 'w').write('\n'.join(lines))
"
"/Applications/Jellyfin.app/Contents/MacOS/ffmpeg" \
  -f lavfi -i "testsrc2=size=640x360:rate=24:duration=90" \
  -f lavfi -i "sine=frequency=440:duration=90" \
  -map 0:v -map 1:a \
  -vf "drawtext=fontfile=/System/Library/Fonts/Helvetica.ttc:text='%{pts\:hms}':fontsize=56:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=12:x=(w-text_w)/2:y=48" \
  -c:v asv1 -q:v 12 -c:a aac -b:a 96k \
  "$HOME/Movies/development-videos/T44 SERVER Theora SRT subsync.mkv"
```

### T45: the same guard on real content

T44's clock proves the timing mechanically but nobody can judge "does this look right" against a colour-bar pattern. T45 is a 90-second dialogue clip from a broadcast episode with its real English SDH track as a sidecar, the video re-encoded to ASUS V1 (`asv1`) at 1280x960, so `canRemuxLocally` declines it as `video codec unsupported` and the item cannot drift onto the engine lane. The title still says DivX3 because it must match the file on disk. Same `subsync` validation; play it on a device to judge cue timing against actual speech.

Regenerate from any dialogue-heavy episode with an English SDH track, cutting its densest 90 seconds (`START`); the mkv carries no subtitle track, the sidecar is named after it:

```bash
SRC="/path/to/episode.mkv"
START=1065
FF="/Applications/Jellyfin.app/Contents/MacOS/ffmpeg"
"$FF" -ss "$START" -t 90 -i "$SRC" -map 0:v:0 -map 0:a:0 -vf scale=1280:960 -c:v asv1 -q:v 10 -c:a copy \
  "$HOME/Movies/development-videos/T45 SERVER DivX3 SDH subsync.mkv"
"$FF" -ss "$START" -t 90 -i "$SRC" -map 0:s:0 -c:s srt t45_subs.srt   # -t does NOT clamp subs
# keep only cues starting before 89s and renumber them, then:
cp t45_trimmed.srt "$HOME/Movies/development-videos/T45 SERVER DivX3 SDH subsync.eng.srt"
```

## The engine decides by doing (the verdict file)

The engine lane has one size gate: 8K video the device does not copy (`needsSingleServerTranscode`,
7680 wide or 4320 tall) plays as one server transcode, which is T40 (`mode: transcode`). Below
that the engine times segment 0 before the player is bound
and the player takes the server lane when that segment ran below realtime (`fallback` event,
reason `engine below realtime`, no `error`, no restart), then remembers the file in
`engine-verdicts.json` (stored by `packages/tomo-engine/src/verdicts.ts`, keyed by `services/engineVerdicts.ts`; `Documents/` on iOS, `Library/Caches/` on tvOS).

Arming the probe with the driver's URL clears the verdicts before every item, so a verdict from an
earlier run cannot change the first mode the manifest asserts. Outside the suite the file persists:
a second play of a remembered item chooses `transcode` at
the lane pick, which Diagnostics shows as a decline with reason `engine below realtime on an
earlier play`.

## Transcode bench (`npm run bench:transcode`)

Measures the software-decode + VideoToolbox lane on the hardware it runs on: the record behind
the design above, and the way to see where any device stands. The driver
(`scripts/transcode-bench.mjs`) opens `tomotv://dev-bench` (`app/dev-bench.tsx`, dev builds
only); the app runs each rung through `VideoTranscoder.benchmark()` for a wall-clock window,
looping the file at EOF, once decode + encode and once decode only, and writes
`Library/Caches/transcode-bench.json`, which the driver polls and prints.

```
npm run make:test-media -- --bench                     B01-B09 and B12, scaled from the T40 8K source (minutes per 4K rung)
npm run bench:transcode                                booted simulator: proves the tooling, the decoders run on the host Mac
npm run bench:transcode -- --device "Main Bedroom"     paired device by devicectl name; the numbers on real hardware
npm run bench:transcode -- --only B03,B07 --seconds 45 --no-decode
```

Rungs: T21 (the 2048x858 file behind the original 7.63x figure), B01-B04 VP9 at 1080p, 1440p,
2160p and 2160p 10-bit, B05-B08 the same ladder in AV1, B09 MPEG-2 1080i for the bwdif pass, B12
VP9 4K at 60 fps (the 24 fps source resampled: a file a device may fail the pre-flight on), and
T40, the 8K VP9. Each row reports the realtime factor for both passes, fps per 10 s window (a
falling series is the thermal story), thermal state before and after, the conversion path taken
and the decoder name. Records land in `test/playback/bench/<device>-<date>.json`.

A device keeps its own account and must be signed in to the server `JELLYFIN_URL` names, since
the driver resolves the rung ids there. `devicectl` is called at its Xcode path because
`xcode-select` on the dev Mac points at CommandLineTools.

## Slipstream drill (`scripts/abr-drill.mjs`, T101 and T102)

The suite plays on a LAN that carries everything, so it proves the master's
SHAPE but never the switching. The drill does the switching: `scripts/netsim-proxy.mjs`
puts one shaped token bucket in front of Jellyfin (no sudo, both directions,
timed profiles over `POST /__netsim`), and the drill plays a 12 minute fixture
through it, then scores the timeline with `scripts/lib/abr-score.mjs`.

```bash
node scripts/abr-drill.mjs --host                  # macOS AVPlayer against the real engine
node scripts/abr-drill.mjs --device "Main Bedroom" --lan-host "$(ipconfig getifaddr en0)"
node scripts/abr-drill.mjs --udid <simulator-UDID> # the real app, not a hardware acceptance gate
#  --items T101,T102  --scenarios S1,S4  --link 1500000  --buffer 12  --start 0  --no-window
```

The scenarios in `scripts/lib/abr-score.mjs` cover steady links, network steps,
latency, and refused routes. No scenario allows a player replacement, including
recovery and fallback. The app reports display readiness separately from progress
and records audio/subtitle catalogues through transitions. Request logs describe
transfers, not displayed frames; quality assertions still need presentation-level
evidence before these results can be a release gate. Simulator results never
replace the physical Apple TV matrix. Results append to `$TMPDIR/tomotv-drill/drill-results.md`
with each run's timeline, proxy log and engine log beside them.

The host path captures the app's real engine config through
`test/playback/drill/engineConfig.drill.test.ts` and plays it in
`SlipstreamDrillTests`; the device path signs the TV into the proxy with
`tomotv://dev-session`, plays through the app itself, and restores the TV to
the LAN address afterwards. It clears the fixture's resume point per run, and
refuses to start if a proxy from an earlier run still holds the port.

## Live TV (`L` items, `validate: "live"`)

The `L` items play channels this Mac generates. `scripts/playback-live-channels.mjs` cuts a short
loop from a fixture for each channel, FFmpeg serves it as a sliding HLS playlist on ports
19211-19215, and an m3u on port 19210 lists the five. The run adds that m3u as the tuner of its
throwaway Jellyfin and resolves each item by channel name from `/LiveTv/Channels`. No public
channel and no network beyond the LAN is involved. `npm run live:channels` serves the same five
by hand.

| Item | Channel            | Shape                                                 | The item checks                      |
| ---- | ------------------ | ----------------------------------------------------- | ------------------------------------ |
| L01  | Tomo HEVC 1080p    | HEVC 1080p and AAC                                    | hevc, aac, 1920x1080                 |
| L02  | Tomo H264 TS       | H.264 and AAC in MPEG-TS segments                     | h264, aac, 1280x544                  |
| L03  | Tomo Audio Group   | audio as a separate rendition group                   | h264, aac, 1024x576                  |
| L04  | Tomo Discontinuity | a splice under `EXT-X-DISCONTINUITY` about every 10 s | the tag in the engine's own playlist |
| L05  | Tomo Multi-Variant | 720p over 360p under one master                       | h264, aac, 1280x720 (the top one)    |

Every live item also checks the engine's window: no `EXT-X-ENDLIST`, the live tags present, and
the newest segment advancing between two reads 14 s apart.

### Bunny (screenshot channel)

Bunny, the one entry in `live/real.m3u`, is a Big Buck Bunny loop used for store screenshots, not
a suite item. Docker containers on this Mac serve it at `http://127.0.0.1:9101/live.ts`, and it
plays once `real.m3u` is a tuner on a Jellyfin (`POST /LiveTv/TunerHosts`, `Type` `m3u`, `Url` the
file's absolute path).

| Container                 | Role                                                |
| ------------------------- | --------------------------------------------------- |
| `tomo-livetv-relay`       | serves readers, publishes ports 9101, 9102 and 9109 |
| `tomo-livetv-bbb`         | `pusher.py` loops `bbb-onair.ts` into the relay     |
| `tomo-livetv-commercials` | `pusher.py` loops `commercials.ts` into the relay   |
| `tomo-livetv-guide`       | static file server on 9109                          |

The other three share the relay's network, so the relay starts first:

```bash
open -a Docker
docker start tomo-livetv-relay && docker start tomo-livetv-guide tomo-livetv-bbb tomo-livetv-commercials
curl -s -m 4 http://127.0.0.1:9101/live.ts -o /dev/null -w "%{size_download}\n"
```

With the containers stopped the channel still lists, and an open fails with Jellyfin's
`Failed to open channel: 500` and the engine's `open_input: Server returned 5XX`. The guide
server has no `logos/`, so Bunny's `tvg-logo` answers 404 and the channel shows no logo.

### Dispatcharr (connection limit rig, issue 104)

A local [Dispatcharr](https://github.com/Dispatcharr/Dispatcharr) plays an IPTV provider that
allows one stream. Its provider account is `real.m3u` with `max_streams` 1, and its Xtream user
has `stream_limit` 1 with `terminate_on_limit_exceeded` off, so a second read is refused instead
of kicking the first. Web UI on `http://<mac-lan-ip>:9191`.

| Container            | Image                                    |
| -------------------- | ---------------------------------------- |
| `dispatcharr_db`     | `postgres:17`                            |
| `dispatcharr_redis`  | `redis:latest`                           |
| `dispatcharr_web`    | `ghcr.io/dispatcharr/dispatcharr:latest` |
| `dispatcharr_celery` | `ghcr.io/dispatcharr/dispatcharr:latest` |

```bash
docker start dispatcharr_db dispatcharr_redis && docker start dispatcharr_web && docker start dispatcharr_celery
docker stop dispatcharr_celery dispatcharr_web dispatcharr_db dispatcharr_redis
```

It serves two tuner playlists, one per refusal:

- `/output/m3u`: a second read waits about 3 s for a provider slot, then 503.
- `/get.php?username=<user>&password=<pass>&type=m3u_plus&output=ts`: a second read by the same
  user, 429.

Add one as the Jellyfin's only m3u tuner for a run (a second tuner listing the same channel names
plays them from their public origins instead). The issue 104 runs use the Xtream one, 28 channels:

```
POST /LiveTv/TunerHosts
{"Type":"m3u","FriendlyName":"Dispatcharr","Url":"http://<mac-lan-ip>:9191/get.php?username=<user>&password=<pass>&type=m3u_plus&output=ts"}
```

The engine package's `LivePipelineTests` read raw MPEG-TS sources without Jellyfin, paced on the
Mac loopback by `live/rawstream.py`. The spliced source is T24 at 40-70s then 0-30s, same PIDs,
one backward PTS step per pass:

```
F="$HOME/Movies/development-videos/T24 DEVTC MPEG2 MP2 TS.ts"
ffmpeg -y -i "$F" -t 30 -map 0:v:0 -map 0:a:0 -c copy -output_ts_offset 40 -f mpegts test/playback/live/a.ts
ffmpeg -y -i "$F" -t 30 -map 0:v:0 -map 0:a:0 -c copy -copyts -mpegts_copyts 1 -f mpegts test/playback/live/b.ts
cat test/playback/live/a.ts test/playback/live/b.ts > test/playback/live/splice.ts
python3 test/playback/live/rawstream.py test/playback/live/splice.ts 9106 4200000 127.0.0.1
```

Cut T07 and T09 to MPEG-TS and serve them on 9107 and 9108 the same way, then run
`TOMO_LIVE_SOURCE=http://127.0.0.1:9106/live.ts TOMO_LIVE_SOURCE_H264=http://127.0.0.1:9107/live.ts TOMO_LIVE_SOURCE_MULTI=http://127.0.0.1:9108/live.ts npm run test:engine`.
`TOMO_LIVE_SOURCE_H264` also takes any live HLS URL.

`TOMO_LIVE_SOURCE_LONGGOP` runs `testALongGopCopySourceCutsOnKeyframesNotAtTheTarget`: a copy
source whose keyframe interval is far longer than the segment target, proving each live segment
opens on a keyframe (one GOP long) rather than being force-cut mid-GOP. Make one with a ~10s GOP
and serve it on the loopback:

```
ffmpeg -y -i "$HOME/Movies/development-videos/T07 REMUX H264 AC3 embedded-subs.mkv" -t 60 -map 0:v:0 -map 0:a:0 \
  -c:v libx264 -preset ultrafast -x264-params "keyint=250:min-keyint=250:scenecut=0" -c:a aac -f mpegts live/longgop.ts
python3 live/rawstream.py live/longgop.ts 9110 3200000 127.0.0.1
TOMO_LIVE_SOURCE_LONGGOP=http://127.0.0.1:9110/live.ts npm run test:engine
```

`TOMO_LIVE_SOURCE_CC` is a copied H.264 source with CEA-608 captions in its SEI: Apple's bipbop
sample segments, concatenated and looped. `testACaptionedCopySourceDeclaresAndCarriesClosedCaptions`
checks the master declares the caption group and that ffmpeg's subcc extractor still finds cues in
the copied fMP4 segments. `TOMO_LIVE_SOURCE_DVB` is T43's PGS track re-encoded to dvbsub (bitmap
to bitmap) in a looped TS; `testADvbSubtitleCopySourceServesLiveCues` checks the rendition, its
sliding playlist, and the decoded cues on the output timeline. Pace both at their own bit rate:

```
for i in $(seq 0 9); do curl -s -o live/bb$i.ts https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_4x3/gear1/fileSequence$i.ts; done
cat live/bb?.ts > live/bipbop-cc.ts
ffmpeg -y -stream_loop 5 -i "$HOME/Movies/development-videos/T43 SERVER H264 PGS short.mkv" -map 0:v:0 -map 0:s:0 -c:v copy -c:s dvbsub -f mpegts live/dvb-live.ts
python3 live/rawstream.py live/bipbop-cc.ts 9111 260000 127.0.0.1
python3 live/rawstream.py live/dvb-live.ts 9112 90000 127.0.0.1
TOMO_LIVE_SOURCE_CC=http://127.0.0.1:9111/live.ts TOMO_LIVE_SOURCE_DVB=http://127.0.0.1:9112/live.ts npm run test:engine
```

`TOMO_LIVE_SOURCE_TELETEXT` is FFmpeg's teletext sample (dvb_teletext at index 3, Italian and
English subtitle pages); `TOMO_LIVE_SOURCE_DASH` is any live MPD:

```
curl -fsSL -o live/teletextsubtitles.ts https://samples.ffmpeg.org/ffmpeg-bugs/trac/ticket2086/teletextsubtitles.ts
python3 live/teletext.py live/teletextsubtitles.ts
TOMO_LIVE_SOURCE_TELETEXT=http://127.0.0.1:9113/original.ts TOMO_LIVE_SOURCE_DASH=https://livesim2.dashif.org/livesim2/testpic_2s/Manifest.mpd npm run test:engine
```

Run the server and the tests in separate terminals. The capture varies in bitrate. The server
paces packets from the program clock (PCR) so busy sections reach the player on time.
`/demo.m3u` lists the original and a deliberate backward timestamp jump at `/splice.ts`.
Each viewer starts at the beginning. The 54.43-second original and 24.11-second splice loop
with their original packet timestamps intact.

`LiveAVPlayerTests` plays the same sessions through the Mac's own AVPlayer over the loopback
server, routed the way the app routes: keyframe-cut long-GOP segments play, the declared caption
group shows up as a closed-caption legible option, and a pause longer than the live window (16s
in the test) is followed by playback going on. The last one logs what the player did; read it.

The server rung below the engine on live (`liveTranscodeUrl`, Jellyfin's live HLS transcode) has its
own opt-in: open a channel with `PlaybackInfo` (`EnableTranscoding: true`, one `ts`/`hls` transcoding
profile) and hand the `TranscodingUrl` it returns to the same harness. Close the live stream after.

```bash
TOMO_LIVE_SERVER_MASTER="http://127.0.0.1:8096/videos/<id>/master.m3u8?...&LiveStreamId=..." npm run test:engine -- --filter LiveAVPlayerTests/testAVPlayerPlaysTheServerLiveMaster
```

Measured on Jellyfin 12.0: an fMP4 (`mp4`) live transcoding profile is ignored and the reply degrades to
a progressive `/stream` URL, so the profile is TS; HEVC copied into TS plays in AVPlayer.

### A tuner behind Jellyfin (issue 89's shape)

`scripts/demo-livetv/rig.mjs` stands up a throwaway Jellyfin container on this Mac fed by `relay.py`; with
`--tuner hdhomerun` the relay also answers as an HDHomeRun (`discover.json`, `lineup.json`, `/auto/v<n>`), so
Jellyfin describes each channel from the lineup's labels, opens it on the server and serves it back as
`/LiveTv/LiveStreamFiles/<id>/stream.ts`, the path a real tuner takes. Captures go out as their own bytes,
looped and paced at their container bitrate, every PID kept (an ffmpeg re-mux would drop the audio
description and renumber PIDs); the first loop boundary is a PTS splice the engine rolls a generation on.

```bash
# ~/Movies/development-videos/live-captures/: real UK broadcasts (samples.ffmpeg.org), each *.ts beside a
# <name>.json with the labels the tuner's lineup carries for it: {"name","videoCodec","audioCodec","hd"}
node scripts/demo-livetv/rig.mjs 12.1 18112 --tuner hdhomerun --captures ~/Movies/development-videos/live-captures \
  --tuners 4 --placeholder-probe            # the server state of issue 89 section 1: labels verbatim, Index -1, no transcode offered
  --probesize 5M                            # the reporter's JELLYFIN_FFmpeg__probesize; unset keeps Jellyfin's 1G
  --pace 0.5:40                             # each tuner reader at half the live rate for its first 40 s (a slow tuner link)
  --video-delay 8                           # the tuner's video PID withheld for a reader's first 8 s
```

`--placeholder-probe` writes Jellyfin's own live probe cache (`/cache/mediainfo/<md5(OpenToken)>.json`) with the
lineup placeholders, so every open answers the way a failed probe leaves it (jellyfin/jellyfin#18055). Measured
on 12.1 with ffprobe 8.1.2: the real captures probe cleanly, with or without `--probesize`, and a video PID
withheld during the probe comes back as width 0 rather than absent, so the probe crash itself does not reproduce
here; the cache is what reproduces its outcome. The rig prints each channel's Jellyfin id; `GET /stats` on the
tuner port counts readers (`readers:<channel>`), the fifth concurrent open answers 500 from Jellyfin.

The engine on this Mac against a held open, startup marks in the log:

```bash
TOMO_LIVE_SOURCE_H264="http://127.0.0.1:18112/LiveTv/LiveStreamFiles/<id>/stream.ts?ApiKey=<RIG_TOKEN>" \
  npm run test:engine -- --filter LivePipelineTests/testAnH264TransportStreamCopiesWithParameterSetsInItsInit
```

The test's own 1280-wide assertion fails on a 1440 or 1920 capture; the marks (`[LocalRemuxer] startup ...`)
and the segment lines are the measurement. On the Apple TV: sign the dev build into the rig
(`tomotv://dev-session`), play each channel, read the same marks off the device log.

## Regenerating baselines

Only from a build you trust: `npm run test:playback -- --update-baselines`. Baselines are per-machine-class stable (H.264/HEVC decode is spec-exact; packet hashes are copy-exact) and were recorded on the tvOS simulator against the FFmpeg build `scripts/ffmpeg/ffmpeg-lock.json` pins; an FFmpeg bump that changes muxing is EXPECTED to diff the copy hashes, and that diff is the review signal, not noise to be blindly regenerated away.

The digest covers the `framemd5` header, which carries the HOST ffmpeg's `#software: Lavf<version>`, so upgrading brew's ffmpeg diffs every copy baseline on its own. Separate that from a real change by comparing the hash column of the engine's master and the source file, hashed by the same ffmpeg.
