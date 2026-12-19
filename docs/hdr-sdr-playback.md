# HDR-to-SDR playback on Apple TV

**2026-12-19 · Main Bedroom suite 99/105 · T118 terminal screen verified on Main Bedroom**

The goal is to play HDR movies on SDR displays without losing native HDR playback on compatible displays. Keep AVPlayer in charge of playback and variant selection.

## Where to resume

Branch `hdr-sdr-fallback` contains baseline `5577f224` on top of fxousselin's [PR #127](https://github.com/keiver/tomotv/pull/127) at `418cb53b`. The baseline retains his conversion work and credit for [issue #126](https://github.com/keiver/tomotv/issues/126). Unrelated `CLAUDE.md` edits are outside this work.

**Next step** — Reconnect to the usual Jellyfin server after the suite. Run these files manually on Main Bedroom in SDR with server transcoding set to Never. Record each result before moving on.

## Remaining tests in order

1. **T10 · HDR10 PQ** — Start from zero. Confirm picture, natural color and at least 25 seconds of progress. Seek forward and back, checking previews and audio sync.
2. **T127 · HEVC HLG** — Confirm local SDR selection, distinct gray steps and color bars. Seek forward and back. Check the moving frame counter and tone.
3. **T97 · Dolby Vision 8.1** — Play to the end. Check color. This clip is silent.
4. **T98 · Dolby Vision 7** — Play to the end. Check color and DTS audio.
5. **T09 · SDR** — Switch audio and subtitles, then seek. Verify selections and sync hold.
6. **T106 · 4K HDR10** — Play all ten minutes. Record startup, stalls and whether playback resumes. Check sync at the end.
7. **T106 on an HDR display** — Confirm HDR passthrough. Interrupt the link for ten seconds and record resume time and variant.
8. **Regression check** — The user reported `npm run test:local` passed. All six IDs ran on Main Bedroom. Recheck outstanding failures after investigation.

The user's latest instructions and decisions in the conversation govern scope. This file records progress across sessions. Check the branch, working tree and actual test evidence on resume. Ask before deviating from the agreement or editing tested work. The user handles prebuild and Xcode builds unless explicitly requested. A planned step does not itself grant permission.

## Decisions to preserve

| Area            | Agreement                                                                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master playlist | For eligible VOD, advertise original HDR first and local SDR on the same timeline when the master lacks server SDR variants. Preserve shared audio, subtitles and captions. Avoid redundant SDR variants for SDR sources.                       |
| Engine          | Start SDR conversion on demand. Reuse the existing source, muxing, timestamp and seek logic. Keep read-ahead bounded. Share work across retries, release cancelled waiters and suspend speculative conversion when original video is requested. |
| App             | Keep native AVPlayer controls. Remove the HDR-specific restart, error guessing and week-long preference. Preserve the separate open-timeout policy in `boundsOpen`. Discuss any timeout change first.                                           |
| Scope           | Leave server policy and network routing alone. Keep diagnostics local. No automatic submission. Live HDR and Dolby Vision profile 5 require separate work and validation.                                                                       |

## Implementation plan

- [x] **Checkpoint the baseline.** Review the changes to the app and engine together. The playlist, routes and shared audio logic are in `RemuxSession+Playlists.swift`, `RemuxSession+Routes.swift` and `RemuxSession+Segments.swift`. The worker is in `VideoRenditionPipeline.swift`. These files live under `packages/tomo-engine/ios/LocalRemuxer/`.
- [x] **Integrate the measured hybrid path in a separate commit.** Keep VideoToolbox decoding and H.264 encoding. Use Metal-backed Core Image for compatible HDR tone mapping and resizing inside `VideoTranscoder`. Feed pooled pixel buffers to the encoder. Reuse the existing scheduler, segment pipeline and HLS delivery. Retain the existing VideoToolbox transfer as fallback. Test unavailable hardware, failed setup and safe recovery without missing or duplicating frames.
- [x] **Detect native item failures.** Committed in `e0a92424`. Confirmed failures use the existing playback policy.
- [ ] **Validate in Tomo before merging.** Record results for each step above and review any remaining gaps against #126.

The standalone prototype assumed 4K PQ input and half-size output. Production must respect actual transfer characteristics, fitted dimensions and color tags, including HLG. Verify buffer lifetime through encode completion and avoid stale output after seeks. Direct buffers alone did not achieve real time.

## Evidence so far

**Actual playback on the SDR TV.** T10 previously stayed on the loading screen. The baseline reached PLAYING in 6.7 seconds from session start. T106 reached PLAYING in about 159 seconds in the last logged run. Source reads ran at roughly 26–44 Mbps for a 90.9 Mbps movie. Conversion took about 7.56 seconds per 6-second segment. Those stages can overlap. Audio and SDR requests retried at about six seconds despite padding. Audio encoding itself took about 0.08 seconds per segment. I-frame playlist requests appeared after READY in this run. Keep request timing, retries and playback readiness separate when diagnosing startup.

**Isolated conversion on Main Bedroom.** Physical Apple TV 4K (AppleTV6,2), Apple A10X GPU, Release build. Six timed trials per path in rotated order. Each used the same local 144-frame T106 HEVC Main 10 PQ sample, 3840×2160 at 24000/1001 fps, lasting 6.006 seconds. Timings cover converter setup through encoder drain. Network, HLS delivery and AVPlayer startup were excluded.

| Path                                        | Median seconds | Observed range | Playback speed |
| ------------------------------------------- | -------------: | -------------: | -------------: |
| Existing VideoToolbox transfer and copy     |          7.261 |    7.240–7.699 |          0.83× |
| VideoToolbox transfer with direct buffers   |          7.163 |    7.154–7.173 |          0.84× |
| Metal-backed Core Image with direct buffers |          4.276 |    4.272–4.366 |          1.40× |

All three validation files decoded to 144 H.264 frames at 1920×1080 with BT.709 tags. The two VideoToolbox paths had identical decoded pixel hashes. Metal differed. Visual fidelity remains open. The 41% reduction applies to this conversion sample only. Use physical TV evidence for performance decisions. Mac and simulator results cannot establish A10X throughput.

Temporary local artifacts were under `/private/tmp/tomo126ab/` including `Bench.swift`, `prepare.py`, `tv-run.log`, `tv-repeat.log` and `tv-output/`. They may disappear. The standalone app used `dev.keiver.tomotv.sdrbench`. Keep media, credentials and raw device logs out of git.

## Validation record

| Check                     | Last confirmed result or remaining work                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline automated checks | 56 focused Swift tests passed across HdrFlattenTests, SdrVariantTests and MasterPlaylistTests. 517 focused Jest tests passed. TypeScript and `git diff --check` passed. Full baseline Swift run finished with 987 passes, 46 skips and zero failures across engine and live sources.                                                                                                         |
| Integrated engine         | 99 distinct Swift tests passed. The 98-test run covered HDR eligibility, scrub previews, master playlists, local SDR and transcoder timelines. The subsequent five-test timeline run added wide-frame scaling (2048×864 to 1920×810). The no-Metal and frame-nine failure cases retained all 24 timestamps.                                                                                  |
| Main Bedroom, SDR         | T10 ran in the Debug app on a single stream. The probe recorded display-ready at 5.705 s, playing at 6.023 s and progress to 30.75 s with no cancelled requests. T106 reached display-ready at 117.52 s and began buffering at 150 s of playback. The first 27 SDR segments published in under five seconds each, while median source read time was 6.97 s per roughly six seconds of media. |
| SDR display               | T10, T97, T98 and T106 ran on Main Bedroom. T97, T98 and T106 are local fixtures included in the physical-device manifest. Verify actual SDR selection, highlights, shadows, skin tones, audio sync and scrub previews. T127 HLG is ready for its first TV run.                                                                                                                              |
| Sustained playback        | T106 completed with four stalls totaling 287.2 s. The item stayed ready during all four waits. All 18 separate TV delivery trials fell below 90.9 Mbps.                                                                                                                                                                                                                                      |
| Failure handling          | Committed in `e0a92424`. Both callback orders passed automated tests. TV validation pending.                                                                                                                                                                                                                                                                                                 |
| HDR display               | Confirm T106 starts and stays in HDR without unnecessary SDR conversion. Interrupt the network for ten seconds, then record variant selection and recovery time. A return to HDR has not been demonstrated.                                                                                                                                                                                  |
| Regression coverage       | Verify SDR-only and HDR-only paths, switching both ways, seeking, reconnects, subtitle changes, cancellation, shared audio and conversion fallback. Confirm SDR source playback and HDR passthrough remain intact.                                                                                                                                                                           |
| AV1                       | T118 played via server fallback with “Only for unsupported files” on this TV, which lacks hardware AV1 decode. With Never, the terminal message was verified after one retry. Local AV1 playback still failed.                                                                                                                                                                               |

## Implementation and decision history

### 2026-12-18 — Baseline review and device benchmark

| State                                         | Change or decision                                                                                                                      | Reason and evidence                                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contributor commits `5b8f0cff` and `418cb53b` | fxousselin introduced HDR-to-SDR conversion and an app retry when the display refused HDR.                                              | The original HDR-only stream could leave an SDR television stuck on the loading screen. His work established that local conversion could play on that display.                                                                 |
| Working tree on `418cb53b`                    | Reused the conversion code, exposed SDR alongside HDR in the master playlist and removed the app's HDR retry and remembered preference. | AVPlayer could request SDR directly. T10 played on the physical TV without restarting.                                                                                                                                         |
| Working tree on `418cb53b`                    | Added a reusable rendition worker, shared audio handling and local timing logs.                                                         | T106 exposed repeated audio and video requests. The logs separated source waits, conversion and delivery, and showed retries joining work already in progress. Startup remains unresolved.                                     |
| Separate A10X benchmark                       | Chose Metal-backed Core Image with VideoToolbox decode and encode for the next implementation.                                          | Device results superseded the preliminary Mac recommendation. Direct buffers alone took 7.163 seconds for 6.006 seconds of video. The hybrid path took 4.276 seconds. Production integration and visual review remain pending. |

### 2026-12-18 — Engine integration after baseline 5577f224

The baseline checkpoint includes the dual-variant implementation, local request diagnostics, regression tests and fixture expectations. The follow-up changes only the local SDR conversion path. No changes to AVPlayer, timeout policy, audio scheduling or server settings were required for Metal.

[mpv's VideoToolbox mapper](https://github.com/mpv-player/mpv/blob/master/video/out/hwdec/hwdec_vt.c) checks hardware surface formats. [Jellyfin](https://jellyfin.org/docs/general/post-install/transcoding/hardware-acceleration/apple/) supports both native and Metal tone mapping and generally prefers native on Mac. The A10X results above drove Tomo's choice. We use [Apple's Core Image video guidance](https://developer.apple.com/videos/play/wwdc2020/10008/) to reuse a Metal context per conversion run with intermediate caching disabled.

`VideoTranscoder.makeSdr` selects the hybrid path for compatible hardware decode. Metal handles video-range 10-bit bi-planar PQ or HLG input. The converter uses the frame transfer, falls back to the stream transfer if unspecified, and scales to the fitted encoder size. The encoder retains its own pooled NV12 surfaces. The render task completes before encoding. Missing Metal or failed setup leaves the original NV12 path available. On render error, the current frame goes through VideoToolbox transfer with the same timestamp and encoder. Tests inject failure on frame nine and check every timestamp through drain.

The standalone Release runner used the integrated Swift files unchanged on Main Bedroom. Six T106 runs took 4.272–4.548 seconds (median 4.273) for 6.006 seconds of video. All 144 decoded frames in the separate 1080p BT.709 validation encode matched the prototype's decoded pixel hash. This checks integration fidelity, not the visual quality of the chosen tone curve. The Debug app built with the existing tvOS workspace. Temporary results are in `/private/tmp/tomo126-integrated/`.

### 2026-12-18 — Main Bedroom validation of 9275011d

T97 (Dolby Vision 8.1) and T98 (profile 7) both selected Metal PQ and reached the end on a single stream. T97 reached display-ready after 3.54 seconds. T98 took 21.02 seconds for an 11-second clip, including a 7.50-second read and 8.084 seconds to publish its single SDR segment. The test app was closed after playback.

**T106 failed sustained playback.** The Debug app used the TV's existing server policy, without a server ladder. The probe reported PLAYING after 117.70 seconds. The last recorded position was 366.5 seconds. There is no comparable long run on the earlier implementation. The previous device runs stopped at 23 and 28 seconds.

| Playback position | Time until corresponding SDR segment was sent after buffering began |                   Buffering event duration |
| ----------------- | ------------------------------------------------------------------: | -----------------------------------------: |
| 2:30              |                                                              1.94 s |                                    88.55 s |
| 4:18              |                                                              9.36 s |                                    24.49 s |
| 4:54              |                                                             18.58 s |                                    72.88 s |
| 6:07 (rounded)    |                                                              3.73 s | 51.89 s, then no further progress recorded |

At 4:54, reading segment 49 took 40.71 seconds. Conversion began 14.1 seconds after buffering started and publication took 4.44 seconds. Across 63 published segments, median conversion through publication was 4.486 seconds, maximum 4.867. Median source read across 69 source segments was 7.84 seconds, maximum 71.37. The two stages overlap. A successful local send does not establish what AVPlayer buffered or why it waited.

The final requests for audio and SDR segment 63 were cancelled. The source continued to segment 68 without another media request. After more than two minutes without new requests, the test was stopped. No Metal render fallback was logged. The measured improvement in conversion does not resolve delivery and recovery. Keep the issue open. Temporary evidence is in `/private/tmp/tomo126-integrated/T106.log` and `T106-latest.jsonl`.

### 2026-12-18 — Local player diagnostics on ac0ad504 (working tree)

Tomo's existing `RNVideoPlugin.swift` receives the player through the public creation and removal callbacks. The tvOS Debug probe follows current item changes and filters for loopback master playlists with a session UUID. It observes state changes and logs a five-second wall-clock snapshot even when media time stops. Match `tMs` to rendition logs. The `ahead` value covers the loaded range containing the playhead. Check the full ranges for gaps. The dependency patch and playback policy are unchanged.

The module compiled for arm64 tvOS with Debug enabled and with optimization and Debug disabled. The probe marker was absent from the latter object. All 19 native plugin configuration tests passed. A local AVPlayer smoke test with synthetic stall notifications checked timer output and observer teardown. It measured no playback performance. The app build and physical TV run remain pending.

### 2026-12-18 — Main Bedroom T106 startup failure

The installed Debug build on AppleTV6,2 used local SDR, Metal PQ to BT.709 and DTS to FLAC with the existing unsupported-files-only server policy. Player and rendition IDs matched. The six published SDR segments took a median 4.426 s each. Segment 6 had six audio and six SDR requests. The item failed at 14:45:17.358 with CoreMedia -12889, still paused at 0.002 s with 35.904 s buffered. The source read took 41.59 s and segment 6 finished 4.54 s after failure.

No further media requests arrived. Source production reached segment 25. The item remained failed for 339 s until the user closed playback. The app probe recorded no load, play, error or retry event. It does not record entry into the gateway recovery callback. The 20-second check in `hooks/useVideoPlayback.ts` can rearm while bytes increase. Whether it ran here remains unverified. Local evidence is in `/private/tmp/tomo126-player/T106.log` and `final.jsonl`.

### 2026-12-18 — Native failure detection committed in `e0a92424`

Tomo observes `AVPlayerItem.status` on tvOS. For a streamed VOD item served by the remux engine, the app matches the failed item's master URL to the active stream. If the component reports an error first, the app checks native status for that URL. Confirmed failures go to the existing playback error handler. Detailed snapshots are Debug-only.

All 349 tests in four focused Jest suites passed, including permanent errors reported first by either callback. TypeScript, focused ESLint and `git diff --check` passed. Device validation of `e0a92424` is pending.

### 2026-12-18 — T106 on Main Bedroom, ac0ad504 with instrumentation

The A10X Apple TV in SDR used local remux with “Only for unsupported files” and no server ladder. The app recorded display-ready at 111.3 s, playing at 111.4 s and ended at 998.9 s elapsed. Native playback reached 599.954 s. All 100 SDR segments published. Median publication time was 4.47 s (maximum 4.93 s) for about six seconds of video. Source reads took a median 8.45 s and peaked at 30.55 s.

At 1:48, 4:24, 6:01 and 7:49, the buffer fell below 0.1 s. AVPlayer waited to minimize stalls for 116.3, 70.7, 26.4 and 73.8 s respectively. Playback resumed with 48.3, 48.2, 30.1 and 48.3 s buffered. Audio and SDR retries both succeeded at segment 63.

The native error log recorded 13 occurrences of `-12889` and six of `-15628`. The item never entered `.failed`. One master request and one app stream served the entire run. This verifies ordinary stalls left the item alone. Local evidence is in `/private/tmp/tomo126-recovery.bekb09/T106.log` and `final.jsonl`.

### 2026-12-18 — Main Bedroom delivery controls and T10 fault tests

Working tree on ac0ad504, tvOS Debug, SDR, “Only for unsupported files”. The Mac served Jellyfin over Wi-Fi. Local T106 reads on the Mac reached 2.8–5.5 Gbps with three concurrent 2 MiB ranges. The TV ran three rounds in varying order without playback. Each trial timed about ten seconds of delivery from T106 or a synthetic memory response on the same Mac. The memory server received no Jellyfin credentials.

| TV path                                | Memory median Mbps | Jellyfin median Mbps |
| -------------------------------------- | -----------------: | -------------------: |
| RateProbe, one connection              |              50.17 |                32.45 |
| RateProbe, three connections           |              24.60 |                24.23 |
| ParallelRangeReader, three connections |              24.52 |                26.95 |

Every trial fell below T106's 90.9 Mbps. The shortfall persisted without Jellyfin, disk or the chunk reader. These sequential trials on a variable link cannot isolate a specific radio, separate the TV network stack from Wi-Fi, or quantify a reader penalty.

In a separate T10 drill, a persistent HTTP 404 on SDR segment 5 produced the expected error screen. The item remained ready when AVPlayer reported `failedToPlayToEndTimeNotification`. The probe recorded 704 error events for one stream. The cause of the repeated events remains unverified. Local evidence is in `/private/tmp/tomo126-check.NFnBRD/`.

### 2026-12-18 — T127 HLG fixture, working tree on e0a92424

Created a 60-second 1080p24 HEVC Main 10 MKV with stereo AAC. Both the container and extracted HEVC stream reported limited-range BT.2020 with ARIB STD-B67 transfer. FFmpeg decoded all 1,440 frames and audio without errors. At 30 seconds the five gray patches measured 64, 283, 502, 721 and 940 with neutral chroma. Jellyfin PlaybackInfo confirms HEVC HDR, HLG transfer and AAC. The Main Bedroom device listing includes all six manual files. TV playback remains pending.

### 2026-12-19 — Physical TV playback suite on Main Bedroom

Working tree on `e0a92424`, installed build supplied by the user. Preflight passed 10/10. The full run recorded 105 distinct results, matching the manifest exactly. 99 passed, including all five automatically generated Live TV channels. The TV runner checks playback events and progress. The Mac cannot read the TV’s loopback HLS, so playlist, packet and live-window checks were skipped. Visual quality, selected transfer and sustained playback require separate evidence.

T09, T10, T127, T97 and T98 passed. T106 returned no probe events. The initial preference request and requests during T127 and T111 lacked acknowledgments. A second run of the six failures plus T127 and T111 had no preference warnings. Five of eight passed. T05 reported the expected copy tier, T113 played, T127 and T111 passed again, and T106 reached 62 seconds in the 120-second test on one stream.

T35 reached display-ready but listed server qualities and triggered four Jellyfin transcodes on each run. T118 under Never reported an encode plan and CoreMedia -16172 at zero seconds both times. T120 returned no probe events on either run. In isolation it passed at 10 seconds. T35 and T118 are the two repeat failures still open. Temporary logs and rerun results are in `/private/tmp/tomo126-suite.eSJnPf/`. The runner had no user credentials to restore the original Jellyfin login.

### 2026-12-19 — Review of the Main Bedroom probes

**T106 remains open.** The rerun started playback after 24.5 seconds, stalled at 54 seconds for 30.9 seconds and resumed. The runner accepts 25 seconds of progress in a 120-second test and does not reject buffering. The probe establishes the stall but cannot identify its cause. Full ten-minute validation is pending.

T35 measured 120.6 and 100.5 Mbps against a 107.2 Mbps fixture. Both measurements fell below the engine’s 20% headroom requirement. The test expects local conversion while allowing server qualities based on the link. T118 recorded a native item failure with a retry pending. The runner stopped before it could verify the final message shown to the viewer.

### 2026-12-19 — T118 terminal error message, working tree on 98d8246c

After local playback exhausts its existing retry, an unclassified player failure with server transcoding disabled on the device now explains that the device could not play the file locally. The existing settings line explains that server transcoding is disabled. The change covers all five languages. Specific player errors, account restrictions and retry decisions retain their existing handling.

The regression test reproduced the generic error before the change. All 270 focused tests passed afterward, along with TypeScript and focused lint checks. The regular T118 test stops at the first retryable error, so the terminal screen check uses a temporary runner that waits for the final error.

Main Bedroom, Tomo 3.0.0 (67), T118 with Never. After a launch with no matching events, the temporary runner reopened the item. Both local encode attempts failed at zero seconds. The probe reported a retry on the first failure and a terminal error on the second. The screenshot confirms “This device couldn't play this file locally.” and “Server transcoding is disabled in Settings.” The manifest still requires eight seconds of progress, so playback failed while the message check passed. The settings restoration request received no acknowledgment. Evidence is in `/private/tmp/tomo-t118.kPXKSN/terminal.png` and `result.json`.

After the TV check, the settings line changed to “Enable server transcoding in Settings to play this file.” All five languages now give the viewer an action. All 197 focused tests passed. The TV screenshot shows the earlier wording.

## Keeping this record current

Append a dated entry for each implementation milestone or decision. Include the commit or working-tree state, what changed, why, supporting evidence and any remaining risk. When a decision changes, retain the earlier entry and explain what superseded it.

After each milestone, update the status, next step and affected validation rows. Record the date, commit or working-tree state, device, fixture, settings, measured result and unresolved failures. Preserve earlier measurements when adding comparisons. Mark completion only for work actually verified. If the user changes direction, record what changed and why.
