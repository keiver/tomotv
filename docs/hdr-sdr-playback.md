# HDR-to-SDR playback on Apple TV

**2026-12-18 · Metal integrated · T106 playback failed · Merge pending**

The goal is to play HDR movies on SDR displays without losing native HDR playback on compatible displays. Keep AVPlayer in charge of playback and variant selection.

## Where to resume

Branch `hdr-sdr-fallback` contains baseline `5577f224` on top of fxousselin's [PR #127](https://github.com/keiver/tomotv/pull/127) at `418cb53b`. The baseline retains his conversion work and credit for [issue #126](https://github.com/keiver/tomotv/issues/126). Unrelated `CLAUDE.md` edits are outside this work.

**Next step** — Investigate why the player stopped requesting media during T106. Correlate AVPlayer waiting reason, item status, loaded time ranges and progress with source reads and local delivery. Agree on any recovery or timeout change before editing. Repeat with a controlled source to separate delivery from conversion. Visual quality, audio sync and HDR passthrough still need device confirmation.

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
- [ ] **Validate in Tomo before merging.** Include regression tests with the implementation. Record device results below. Keep the standalone benchmark separate from production. The initial estimate of 80–120 production lines plus tests is a planning estimate only.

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
| SDR display               | T10, T97, T98 and T106 ran on Main Bedroom. T97, T98 and T106 were local fixtures outside `test/playback/manifest.json` at last check. Verify actual SDR selection, highlights, shadows, skin tones, audio sync and scrub previews. Include tagged HLG material.                                                                                                                             |
| Sustained playback        | Run all ten minutes of T106 on A10X. Measure source read, conversion, publication, delivery, first picture, buffering, memory and thermal state. Require sustained conversion above real time with delivery headroom. Separate source starvation from engine stalls. Check audio retries even when the source keeps up.                                                                      |
| HDR display               | Confirm T106 starts and stays in HDR without unnecessary SDR conversion. Interrupt the network for ten seconds, then record variant selection and recovery time. A return to HDR has not been demonstrated.                                                                                                                                                                                  |
| Regression coverage       | Verify SDR-only and HDR-only paths, switching both ways, seeking, reconnects, subtitle changes, cancellation, shared audio and conversion fallback. Confirm SDR source playback and HDR passthrough remain intact.                                                                                                                                                                           |
| AV1                       | T118 played via server fallback with “Only for unsupported files” on this TV, which lacks hardware AV1 decode. This does not establish local AV1 HDR conversion. Verify on capable hardware separately.                                                                                                                                                                                      |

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

## Keeping this record current

Append a dated entry for each implementation milestone or decision. Include the commit or working-tree state, what changed, why, supporting evidence and any remaining risk. When a decision changes, retain the earlier entry and explain what superseded it.

After each milestone, update the status, next step and affected validation rows. Record the date, commit or working-tree state, device, fixture, settings, measured result and unresolved failures. Preserve earlier measurements when adding comparisons. Mark completion only for work actually verified. If the user changes direction, record what changed and why.
