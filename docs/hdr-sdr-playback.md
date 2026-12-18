# HDR-to-SDR playback on Apple TV

**2026-12-18 · Baseline in the working tree · Metal benchmark complete · Integration pending**

The goal is to play HDR movies on SDR displays without losing native HDR playback on compatible displays. Keep AVPlayer in charge of playback and variant selection.

## Where to resume

Work is on `hdr-sdr-fallback`. At the last check, HEAD, [PR #127](https://github.com/keiver/tomotv/pull/127) and the contributor's branch all pointed to `418cb53b`. The rebase had no new commits to apply. The dual-variant solution is **uncommitted**. The faster Metal path exists only in a separate benchmark app.

**Next step** — Review the baseline diff and outstanding Swift results before making a separate checkpoint commit. Include the new `VideoRenditionPipeline.swift` and `SdrVariantTests.swift`, both currently untracked. Exclude unrelated edits such as the existing `CLAUDE.md` changes. Preserve fxousselin's commits and changelog credit for diagnosing [issue #126](https://github.com/keiver/tomotv/issues/126), implementing the original VideoToolbox conversion and testing on an SDR TV.

The user's latest instructions and decisions in the conversation govern scope. This file records progress across sessions. Check the branch, working tree and actual test evidence on resume. Ask before deviating from the agreement or editing tested work. The user handles prebuild and Xcode builds unless explicitly requested. A planned step does not itself grant permission.

## Decisions to preserve

| Area            | Agreement                                                                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master playlist | For eligible VOD, advertise original HDR first and local SDR on the same timeline when the master lacks server SDR variants. Preserve shared audio, subtitles and captions. Avoid redundant SDR variants for SDR sources.                       |
| Engine          | Start SDR conversion on demand. Reuse the existing source, muxing, timestamp and seek logic. Keep read-ahead bounded. Share work across retries, release cancelled waiters and suspend speculative conversion when original video is requested. |
| App             | Keep native AVPlayer controls. Remove the HDR-specific restart, error guessing and week-long preference. Preserve the separate open-timeout policy in `boundsOpen`. Discuss any timeout change first.                                           |
| Scope           | Leave server policy and network routing alone. Keep diagnostics local. No automatic submission. Live HDR and Dolby Vision profile 5 require separate work and validation.                                                                       |

## Implementation plan

- [ ] **Checkpoint the baseline.** Review the changes to the app and engine together. The playlist, routes and shared audio logic are in `RemuxSession+Playlists.swift`, `RemuxSession+Routes.swift` and `RemuxSession+Segments.swift`. The worker is in `VideoRenditionPipeline.swift`. These files live under `packages/tomo-engine/ios/LocalRemuxer/`.
- [ ] **Integrate the measured hybrid path in a separate commit.** Keep VideoToolbox decoding and H.264 encoding. Use Metal-backed Core Image for compatible HDR tone mapping and resizing inside `VideoTranscoder`. Feed pooled pixel buffers to the encoder. Reuse the existing scheduler, segment pipeline and HLS delivery. Retain the existing VideoToolbox transfer as fallback. Test unavailable hardware, failed setup and safe recovery without missing or duplicating frames.
- [ ] **Validate in Tomo before merging.** Include regression tests with the implementation. Record device results below. Keep the standalone benchmark separate from production. The initial estimate of 80–120 production lines plus tests is a planning estimate only.

The prototype assumes 4K PQ input and half-size output. Production must respect actual transfer characteristics, fitted dimensions and color tags, including HLG. Verify buffer lifetime through encode completion and avoid stale output after seeks. Direct buffers alone did not achieve real time.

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

| Check                     | Last confirmed result or remaining work                                                                                                                                                                                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline automated checks | 56 focused Swift tests passed across HdrFlattenTests, SdrVariantTests and MasterPlaylistTests. 517 focused Jest tests passed. TypeScript and `git diff --check` passed. Full Swift run still pending at last check. Check `/private/tmp/tomo126ab/tests.log` or rerun `npm run test:engine` if needed.                  |
| SDR display               | Retest T10 (PQ), T97 (Dolby Vision 8.1), T98 (profile 7) and T106 (HDR10, DTS 5.1). T97, T98 and T106 were local fixtures outside `test/playback/manifest.json` at last check. Verify actual SDR selection, highlights, shadows, skin tones, audio sync and scrub previews. Include tagged HLG material.                |
| Sustained playback        | Run all ten minutes of T106 on A10X. Measure source read, conversion, publication, delivery, first picture, buffering, memory and thermal state. Require sustained conversion above real time with delivery headroom. Separate source starvation from engine stalls. Check audio retries even when the source keeps up. |
| HDR display               | Confirm T106 starts and stays in HDR without unnecessary SDR conversion. Interrupt the network for ten seconds, then record variant selection and recovery time. A return to HDR has not been demonstrated.                                                                                                             |
| Regression coverage       | Verify SDR-only and HDR-only paths, switching both ways, seeking, reconnects, subtitle changes, cancellation, shared audio and conversion fallback. Confirm SDR source playback and HDR passthrough remain intact.                                                                                                      |
| AV1                       | T118 played via server fallback with “Only for unsupported files” on this TV, which lacks hardware AV1 decode. This does not establish local AV1 HDR conversion. Verify on capable hardware separately.                                                                                                                 |

## Implementation and decision history

### 2026-12-18 — Baseline review and device benchmark

| State                                         | Change or decision                                                                                                                      | Reason and evidence                                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contributor commits `5b8f0cff` and `418cb53b` | fxousselin introduced HDR-to-SDR conversion and an app retry when the display refused HDR.                                              | The original HDR-only stream could leave an SDR television stuck on the loading screen. His work established that local conversion could play on that display.                                                                 |
| Working tree on `418cb53b`                    | Reused the conversion code, exposed SDR alongside HDR in the master playlist and removed the app's HDR retry and remembered preference. | AVPlayer could request SDR directly. T10 played on the physical TV without restarting.                                                                                                                                         |
| Working tree on `418cb53b`                    | Added a reusable rendition worker, shared audio handling and local timing logs.                                                         | T106 exposed repeated audio and video requests. The logs separated source waits, conversion and delivery, and showed retries joining work already in progress. Startup remains unresolved.                                     |
| Separate A10X benchmark                       | Chose Metal-backed Core Image with VideoToolbox decode and encode for the next implementation.                                          | Device results superseded the preliminary Mac recommendation. Direct buffers alone took 7.163 seconds for 6.006 seconds of video. The hybrid path took 4.276 seconds. Production integration and visual review remain pending. |

## Keeping this record current

Append a dated entry for each implementation milestone or decision. Include the commit or working-tree state, what changed, why, supporting evidence and any remaining risk. When a decision changes, retain the earlier entry and explain what superseded it.

After each milestone, update the status, next step and affected validation rows. Record the date, commit or working-tree state, device, fixture, settings, measured result and unresolved failures. Preserve earlier measurements when adding comparisons. Mark completion only for work actually verified. If the user changes direction, record what changed and why.
