# HDR-to-SDR playback on Apple TV

**2026-12-25 UTC · Manual testing in progress.** T10 and T127 passed on SDR. The replacement T97 played to completion. T98 played in 4K SDR and was paused at 8.385 seconds. T09 passed audio and subtitle switching and seeking. T106 played seven minutes in 4K SDR without a stall after the shared audio fix. The revised build passed a single cold seek. With HDR enabled, T106 started and resumed on the original HDR variant. The first two HDR sessions ended in foreground jetsam. With the 17 s preference, HDR playback reached 95 s before pause. A memory warning followed while paused. Playback continued after seeking. A long pause and rapid consecutive seeks remain to check. The [standalone benchmark](../scripts/tvos-sdr-bench/README.md) reached 1.66× real time with two 4K Main 10 frames in flight on A10X. The engine now pipelines two Core Image renders.

The goal is to play HDR movies on SDR displays without losing native HDR playback on compatible displays. Keep AVPlayer in charge of playback and variant selection.

## Where to resume

Branch `hdr-sdr-fallback` contains baseline `5577f224` on top of fxousselin's [PR #127](https://github.com/keiver/tomotv/pull/127) at `418cb53b`. The baseline retains his conversion work and credit for [issue #126](https://github.com/keiver/tomotv/issues/126). Unrelated `CLAUDE.md` edits are outside this work.

**Current focus** — Preserve original HDR and offer on-device SDR for the same eligible titles. Keep both variants in one master. Correct timing and describe the actual media before evaluating AVPlayer selection. Server transcoding stays off. Leave the player patch unchanged. Segment sizing and further slow-network validation are closed.

## Manual checks and regression status

1. **T10 · HDR10 PQ · SDR pass** — Apple TV 9D9C, 2026-12-24 01:01 UTC. The tester confirmed natural colors and working seeks. Metal mapped PQ to BT.709 at 1920×804. AVPlayer requested only SDR video segments and received copied AAC. Playback resumed at 37.279 s, 71.127 s and 0 s. The backward seek to 37.279 s took 8.75 s from the first segment request to playback. No player failure in the trace.

   This was a resume run. Playback started at 58.208 s for a 68 s request, the beginning of segment 7. The VOD playlist uses `PRECISE=NO`. The trace ends 6.425 s after returning to zero. Exact audio sync and HLS fragment timing remain unverified.

2. **T127 · HEVC HLG · SDR pass** — Apple TV 9D9C, 2026-12-24 01:32 UTC. Metal mapped HLG to BT.709 at 1920×1080. All ten SDR segments and ten copied AAC segments returned HTTP 200. Playback began 3.96 s after session start and resumed after buffered seeks to 30.147 s and 6.794 s. Frame 761 shows all five gray steps and eight bars in the expected order. This verifies the chart visually, without measuring color accuracy.
3. **T97 · Dolby Vision 8.1 · SDR playback completed** — Apple TV 9D9C, 2026-12-24 01:38–01:40 UTC. All three runs received the single SDR segment and reached the end at 10.8 s. The tester saw black throughout. FFmpeg decoded all 259 source frames as uniform 10-bit limited-range black (Y 64, Cb and Cr 512). This silent clip cannot verify visible picture or color on either output.

   Replaced the local black clip with a silent title card showing T97, Dolby Vision 8.1, No audio and a moving progress bar. FFprobe confirmed matching presentation timestamps and decoded Dolby Vision metadata on all 259 frames. The new clip checks visible playback and motion only. The original is backed up at `~/Movies/T97-original-8f1df1bf.mkv.bak`.

   Apple TV F2B2, 01:58 UTC. The screenshot confirms the replacement title at 3.409 s, where the trace ends paused. Metal mapped PQ to BT.709 at the original 256×144. AVPlayer fetched only SDR video. The title appears soft at full screen. This run covers SDR fallback from a silent Profile 8.1 source. It cannot establish Dolby Vision output or color accuracy.

   **Apple TV 999D, 2026-12-24 21:31 UTC, workspace at `536a57c0`.** The tester confirmed the replacement played correctly. The single 256×144 segment started at zero despite a saved position of 3.409 seconds. Metal converted PQ to BT.709. Playback began 4.20 seconds after queue creation began, reached the end at 10.808 seconds and advanced to T98.

4. **T98 · Dolby Vision 7 · 4K SDR playback confirmed in the full app** — The initial run failed on Apple TV F2B2, 02:38 UTC. The engine read all 125.3 MB in 12.70 s and finished the single 11.021 s segment before player attachment. For 205 s the item stayed at status unknown with zero buffer and no reported error. The server logged requests for the master, I-frame and primary playlists only. No SDR conversion started.

   The SDR encoder probe returned `hvc1.2.4.L183.B0` at 3840×2160 and 89,535,914 b/s target. The original selection accepted HEVC Level 6.1 despite the [Apple HLS §1.6b](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) Level 5.1 ceiling. The master used the probed declaration. The trace contains no rejection reason or playlist response status.

   At 02:57 UTC the [standalone level probe](../scripts/tvos-hls-level/README.md) on Main Bedroom (AppleTV6,2) used T98 stored on the TV, one engine session, a frozen master and four fresh AVPlayers. Only the SDR codec level in the master varied. Both variants retained BANDWIDTH and AVERAGE-BANDWIDTH of 91,966,556 b/s.

   | Trial | SDR declaration | Result                                                                    |
   | ----- | --------------- | ------------------------------------------------------------------------- |
   | A1    | L183            | Only master, I-frame and primary playlists. Item unknown at 0 s for 30 s. |
   | B1    | L153            | Requested SDR and audio. Picture ready by 16 s, advanced to 2.54 s.       |
   | B2    | L153            | Reused cached SDR. Picture ready by 1 s, advanced to 2.87 s.              |
   | A2    | L183            | Same as A1 with SDR already cached.                                       |

   All HTTP requests completed with 200. No AVPlayer errors were logged. The advertised level alone reproduced the startup failure before decoding. The L153 control deliberately left the actual L183 bitstream unchanged. A production fix must keep the declaration accurate. No engine or player changes. The standalone app was removed.

   **2026-12-24 UTC · Working tree after `ea97a5ea`** — Removed the fixed bitrate retry and its playlist changes. The earlier Mac playback segment check used that removed retry. All candidates now retain the source video target. The local SDR probe rejects HEVC and AVC declarations outside Apple HLS limits. If all candidates fail, the master omits local SDR. All 11 focused Mac tests passed. T98 rejected both HEVC L183 candidates and used the existing H.264 High 5.1 fallback at 3840×2160 with the original 89,535,914 b/s target. The served init matched the playlist and the engine generated the segment. That H.264 fallback was only tested on Mac.

   **2026-12-24 UTC · Local SDR encoder selection** — Supersedes the previous fallback result. Check the profile and level from each generated initialization segment against [Apple HLS §§1.3b and 1.6b and the platform amendments](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html). Start at the source video rate. Only an excessive level triggers up to eight bisections per encoder. Retain the highest validated target sampled before considering the next encoder. This approximates the boundary when level increases monotonically with rate. It adds startup work and can lower the SDR bitrate. Use that target plus audio for the initial SDR estimate and use measured rates as they become available. A parameter-set editing experiment was discarded. The engine leaves both the encoder headers and original video untouched.

   The Mac run passed 43 focused Swift tests including synthetic rate boundaries, shared audio and the first T106 segment. A separate T98 integration run passed. FFmpeg decoded both captured fragments without errors and reported 3840×2160 Main 10 Level 5.1 BT.709. T106 coverage here is limited to the opening segment.

   The standalone probe on Main Bedroom served the production master unchanged. VideoToolbox returned L183 at 89,535,914 b/s. Tomo rejected that configuration and selected L153 at 39,871,461 b/s after 895 ms of selection work. The original remained H153 with Dolby Vision supplemental codecs. AVPlayer requested SDR, received the 11 s segment in 13.66 s, showed picture by the 14 s poll and advanced to 11.027 s without player errors. Removed the temporary app. This local run excludes Wi-Fi delivery, the full app, visual quality assessment and HDR passthrough.

   **Full app, Apple TV, 2026-12-24 UTC.** T98 reached playback in 31.67 seconds with the revised engine. This confirms startup. Visual quality, audio and playback through the end still need manual confirmation in the full app.

   **Checkpoint, 2026-12-24 UTC.** Engine `9ceb7897` distinguishes accepted output, excessive level and other rejections. Only an excessive level triggers a bitrate search. The next encoder starts at the source target. All 90 focused Mac tests passed with no skips, including the macOS AVC boundary, encoder fallback after all retries and the T98 integration test. T98 selected 3840×2160 HEVC Main 10 Level 5.1 at 39,871,461 b/s in 1,014 ms. The standalone probe in `79e75b33` requires explicit opt-in for the historical comparison. The probe and engine passed tvOS type-checking. Device playback has not been repeated since this cleanup.

   **Apple TV 999D, 2026-12-24 21:31 UTC, workspace at `536a57c0`.** The tester confirmed playback and the 4K badge. Playback began 25.46 seconds after the player host started T98. Encoder selection took 814 ms and yielded 3840×2160 HEVC Main 10 Level 5.1 at 39,871,461 b/s. Metal converted PQ to BT.709. The SDR segment took 14.23 seconds to publish. Both SDR video and the FLAC 5.1 rendition from DTS returned HTTP 200. Playback paused at 8.385 of 11.021 seconds with 2.627 seconds buffered. End of playback and audible sync remain unverified on this run.

5. **T09 · SDR pass** — Apple TV 999D, 2026-12-24 21:34–21:36 UTC. The tester confirmed a manual pass. The engine copied H.264 and both AAC tracks. Playback resumed after switching from stereo to mono commentary and back (63 ms and 99 ms waits). AVPlayer sought back to 2.641 s with commentary, then forward to 35.250 s and back to 5.999 s with stereo and Japanese subtitles. The app saved Japanese and then English as the subtitle preference.
6. **T106 · 4K HDR10 · initial SDR failure** — Apple TV 999D, 2026-12-24 21:43 UTC. The tester confirmed good colors and a 4K badge. Playback started 90.96 seconds after session start. The first nine SDR segments delivered about 54 seconds of media in 81 seconds. The tester reported no playback after the first seek and a stall followed by recovery after the second. The trace ends at a memory warning with 967 MB of process headroom and contains no seek timings. Xcode showed a 1.27 GB peak. Playback continued. The earlier uninterrupted run used 1080p SDR.

   **A10X benchmark, 2026-12-24 UTC.** Keep 4K and compare HEVC Main and Main 10, bounded render concurrency, buffered output writes and an experimental Metal shader in isolation. Production selection and test media are unchanged. The Swift harness passed tvOS type-checking. The Mac Metal runtime compiled the shader and created its compute pipeline. FFprobe decoded all 144 frames of the temporary 3840×2160 PQ sample. End-of-playback sync remains open.

   **Main Bedroom, AppleTV6,2, Apple A10X GPU, 2026-12-24 22:29 UTC.** Both orders of the 17 optimized trials passed with 144 frames per trial, 3840×2160 PQ input at 23.976 fps and a 39,871,461 b/s HEVC target. The table gives mean speed excluding setup and the maximum sampled process footprint across the two runs.

   | Path                                     | 10-bit speed | 10-bit MiB | 8-bit speed | 8-bit MiB |
   | ---------------------------------------- | -----------: | ---------: | ----------: | --------: |
   | Production control                       |        0.95× |        307 |       0.98× |       271 |
   | Core Image, one frame                    |        0.98× |        307 |       0.98× |       271 |
   | Core Image, two frames                   |        1.64× |        355 |       1.66× |       307 |
   | Core Image, three frames                 |        1.67× |        403 |       1.69× |       331 |
   | Three frames with buffered output writes |        1.64× |        403 |       1.65× |       331 |
   | Experimental shader, three frames        |        1.73× |        403 |       1.75× |       332 |

   Main 10 CPU wait for render completion fell from 2.68 s to 0.12 s with two frames in flight. Decode-only measured 1.85×. The shader uses a different curve and has no visual validation. On the first 1,440 frames of T106, two-frame Main 10 completed 60.106 s in 36.252 s at 355 MiB sampled peak. The first longer 8-bit trial produced no result in 100 s and was terminated for a retry. The retry completed in 35.752 s at 1.68× and 307 MiB. The first interruption remains unexplained. Logs and short-run CSV are in `/private/tmp/tomo-sdr-run.g1LEbf`. These local trials exclude AVPlayer, HLS, competing source writes and network delivery.

   **Two-frame Core Image pipeline, 2026-12-24 UTC.** VideoTranscoder submits the next render before waiting for the previous one. It preserves frame order and keyframe decisions, drains the final render before encoder flush and waits for outstanding work on teardown. Submission and completion failures use pixel transfer on the affected frame. Encoder selection, resolution, depth and color mapping are unchanged.

   The tvOS type-check passed. All 49 focused Mac tests passed, including ordered completion and fallback with two frames outstanding. The initial T106 invocation used the test's default 11.021 s duration and failed writing the oversized source segment. With `TOMO_HDR_SECONDS=600.084`, the source grid had 100 segments. The first SDR segment published in 2.961 s on Mac. FFprobe decoded 144 frames in 6.007 s of media at 3840×2160 HEVC Main 10 Level 5.1 BT.709.

   **Full app retest, Apple TV 046C, 23:33 UTC.** Session start to PLAYING fell to 28.03 s. The stream URL took 6.47 s, player readiness another 20.07 s and playback another 1.49 s. AVPlayer had 18.03 s buffered at readiness. Playback ran to 230.789 s before the viewer paused. The seek to 364.385 s took 19.73 s from the first segment request to playback. AVPlayer resumed with 14.30 s buffered, stalled at 414.660 s for 6.50 s and recovered with 12.11 s buffered. The trace ends during playback at 436.072 s. Xcode showed 34% CPU and 1.06 GB memory before the seek. No memory warning appeared in the trace.

   **Direct SDR production, 2026-12-24 local time.** Keep the opening primary fragment and the first fragment of a restarted reader. After SDR media demand, eligible length-prefixed HEVC on the keyframe grid can send repaired packets straight to the SDR converter. A direct cut is tracked separately from an HDR file. An HDR request for a skipped fragment drives the existing seek and remux path. A failed direct input can also recover through that path. Shared audio stays on its own clock. The converter allows one asynchronous output write and publishes only after the atomic rename.

   In the first implementation the reader followed the two-fragment SDR window and waited for a packet slot at a GOP boundary. Pending audio, a seek, an HDR switch or shutdown could interrupt the wait. The existing 150 MiB packet allowance stays in place. In the first Mac T106 run the reader reverted to the primary file for segments 6, 54 and 57. With the boundary wait, two runs confirmed segments 4–8 and 52–57 all completed directly with 144 packets each. The seek discarded speculative input 9. Peak charges were 134,730,491 and 134,628,287 bytes. The tvOS type-check and all 50 focused Mac tests passed, including HDR regeneration, shared audio, matching presentation times and cache pruning. These local tests exclude AVPlayer and Wi-Fi. Repeat startup, seeking and sustained playback on the A10X to measure the effect.

   **Audio ahead of video, Apple TV 06B6.** Startup took 18.22 s and the seek took 18.66 s. Only segments 2 and 32 bypassed the primary muxer in the trace. The audio request crossed the next GOP boundary before video demand advanced. The old admission check rejected that first packet based on the video request index. Replaying audio two ahead in the Mac T106 test reproduced primary files for 4–8 and 53–58.

   Packet admission now bounds the number of inputs to two and retains the shared 150 MiB limit. Audio can advance the reader without forcing a primary file. The reader waits for a slot and still yields to seek, variant switch or shutdown. A seek selects the generation before waiting for source and audio. The worker gives the opening file priority, then follows submitted SDR output while the asynchronous writer publishes. The worker skips a gap only when the reader is waiting for a slot after closing both GOPs. Acting on queue count alone caused premature conversion and cancellation in the seek and shared-audio tests.

   **Regression results.** All 50 focused Mac tests and the tvOS type-check passed. With audio two ahead, T106 segments 4–8 and 51–58 completed directly with 144 packets each and no corresponding primary files. Peak packet charge was 134,448,063 bytes. The shared-audio test converted 3 and 4 directly before requesting HDR regeneration. Startup, seek and playback performance on the A10X remain to be measured.

   **Shared audio at a direct cut, Apple TV 8608.** Playback stalled at 17.939 s for at least 60 s. The first audio 3 request was cancelled after 6.483 s and the retry took 3.624 s. The reader reached the video 3 cut with two occupied inputs. It waited for video 2 before reading the audio packets needed to flush audio 3. Video 3 was published 8.483 s before the stall. The trace shows no video 3 request reaching the HTTP route and does not establish why AVPlayer stopped requesting video.

   **Boundary fix.** When split audio trails a video cut, the reader can retain the beginning of one additional GOP within the same 150 MiB budget. It waits for normal capacity after advancing the audio cursor and submitting the audio write. A T106 test held conversion of 51 while requesting video 51 and audio 52. Before the change audio missed the four-second test deadline. After the change audio 52 completed over loopback in 211 ms and 106 ms on two Mac runs while conversion was held.

   **Playback verification.** The Mac selected HDR from the normal master. The playback test therefore exposes only the existing SDR variant with shared audio. After correcting the test server to send the master as playlist data, Mac AVPlayer passed 30 seconds with no stall notification or logged stall. Direct conversion began at segment 4 on Mac and segment 2 in the Apple TV trace. The 52 focused checks passed across the main run and targeted rerun, including the updated queue bound and seek cancellation assertions. The tvOS type-check passed. This does not establish recovery on the A10X over Wi-Fi.

   **Apple TV 8E94, 2026-12-24 local time.** The tester reported seven minutes without a stall. The reader restarted at 79 during continuous playback and cancelled input 80. The memory warning followed the pause at 436.134 s. Its cause remains open.

   **Seek and idle handling, 2026-12-24 local time, working tree.** The SDR worker checks the generation selected before source resolution. Speculative conversion waits for a closed GOP and wakes on commit, preserving the queued input across idle shutdown. Waiter registration rechecks completion and the current reader position under the session lock. A forced audio publication race reproduced an unnecessary seek to 79 on Mac. The Apple TV trace does not identify which request queued its restart.

   All 55 focused Mac tests passed across two runs. The fixture duration of 600 s yielded 99 segments on Mac versus 100 on Apple TV. The high-rate test confirmed direct SDR without HDR files at 4–8 and 50–57 across a seek to 49. The Mac AVPlayer test passed 30 seconds of T106 without a stall and the shared audio test passed with both packet inputs occupied. The tvOS type-check passed.

   **Apple TV 39DE and DB1B, 2026-12-25 UTC, working tree on `4f1c01e4`.** On 39DE the tester reported three minutes of stable T106 playback. The last recorded tick at 153.158 s showed 51.204 s buffered. Both runs retried audio segment 4 successfully during startup.

   On DB1B, T106 started in 19.99 s from player host start. A cold seek from 6.826 s to 284.852 s triggered one reader restart at 47. The source took 4.18 s to become available. The first SDR response completed 9.45 s after the request. AVPlayer jumped at 9.94 s and resumed at 19.65 s with 15.69 s buffered. Segments 48–53 used direct input. The buffer grew to 19.30 s. Neither excerpt shows a memory warning. Repeat the seven-minute run with a pause longer than 15 s, resume and two quick seeks. Track the earlier memory warning separately.

7. **HDR passthrough** — In earlier tests, both grid targets showed an opening PQ-to-SDR attempt on T106. The last long T106 run failed on the revised master. No completed result for the remaining files on that build. T10, T127 and T97 passed the delivery check on the previous build.

   **Apple TV with HDR enabled, 2026-12-25 UTC, `fafd2d63`.** T106 (90.9 Mb/s) opened `media.m3u8` and `init.mp4` in both runs. Neither capture showed SDR conversion or a variant bitrate or forward buffer report. On 2C5F, playback started in 9.56 s and the info panel showed 4K HDR. On 54A0, resume at 165 s started at 162.303 s in 11.24 s. The last ticks showed 37.014 s and 44.262 s ahead respectively. Memory warnings reported 1431 MB and 1496 MB of process headroom before console output stopped. The device jetsam reports at 22:10:59 and 22:12:50 local time on December 24 recorded foreground terminations for `vm-pageshortage` at 675 and 711 MiB respectively. The reports do not establish what caused system pressure.

   **Buffer preference, 2026-12-25 UTC.** Local remux VOD without a server ladder now uses the source bitrate at stream binding. The 200 MB target gives T106 a 17 s initial preference. AVPlayer controls actual buffering. The estimate persists through stable playback until a valid variant rate is available. Replacement streams start with their own settings. Both targeted Jest suites passed (226 tests), along with TypeScript, ESLint and formatting.

   **Player reuse, 2026-12-25 UTC.** Resetting the preference on every stream bind lost the previous 40 s preference in mounted tests for a live reopen and a retry with a retained player. Tomo now remembers variant preferences per video ref. At stable playback the current report takes precedence, then the local VOD source estimate, then the retained player's last report. An explicit automatic preference also takes precedence over a remembered value. A replacement player inherits nothing. The library patch is unchanged. All 521 playback tests in 15 suites passed, along with TypeScript and ESLint. The reuse cases used mocked video refs.

   **Apple TV 3BE2, 2026-12-25 UTC, working tree on `fafd2d63`.** T106 HDR started from zero in 8.96 s. Tomo logged a 17 s preference before player attachment. At about 23 s, AVPlayer reported 18.622 s ahead versus 37.014 s on 2C5F. From 13.46 to 68.46 s the sampled buffer stayed between 16.59 and 21.71 s. The last saved position was 72 s. No stall or memory warning appeared in the excerpt. Xcode showed 660 MB for TomoTV, a 776.2 MB peak, 2.32 GB for other processes and zero free. **3BE2 continued.** Playback paused at 95.107 s with 19.105 s ahead. The last remux sample showed a full 20-segment cushion and 729 MB footprint. The warning at 22:41:33 local time came about 8.5 s after pause with 1435 MB of process headroom. The excerpt ends before a seek restart. The tester reported continued playback after seeking. The later 22:46:02 jetsam report lists TomoTV PID 1473 active and frontmost at 701 MiB, backboardd at 1169 MiB, mediaplaybackd at 765 MiB and videocodecd at 536 MiB. tvOS recorded compressor thrashing for homed, itunesstored and tailspind. An Instruments sample was attempted between the warning and this report. The later snapshot cannot identify the trigger for the warning. Resume from a saved position remains to check.

   **Interstellar, 2026-12-25 UTC.** The tester reported fast startup and the native Info panel showed 4K and Dolby Vision. TomoTV still had PID 1473 at the device check. No newer jetsam report was available at 22:50 local time. The 22:46 report identifies the process only. Jellyfin subsequently confirmed the active TomoTV session at 5447–5457 s on a 102.68 GB MKV (80.98 Mb/s total, 51.71 Mb/s HEVC 2160p Dolby Vision profile 8, 15 audio and 75 subtitle tracks). The source estimate gives 19 s for local VOD without a ladder. Actual buffer depth was unavailable. Xcode showed 1016.1 MB for TomoTV, a 1.1 GB high and 1.98 GB for other processes. The visible graph leveled off. No new jetsam report appeared by 22:52 local time. The tester reported an approximately 11 s seek and stable playback afterward.

   **T106 HDR, 4876, PID 1723.** Startup took 9.24 s with a 17 s preference. Playback paused at 65.337 s with 18.818 s ahead. Xcode showed 724.9 MB and an 808.4 MB peak. At 22:58:41.880–884 local time, Xcode logged remote channel disconnects, completion of stdout forwarding and a discarded CoreDevice connection. Xcode had combined stdout and stderr. PID 1723 was still running at 23:00:57 and the tester confirmed playback after the seek. The reason for the disconnect is unknown.

8. **Regression check** — Main Bedroom previously passed 103/105 after reruns. On 2026-12-25 UTC with HDR enabled and the checkout at `6f736fcb`, 102/105 passed including all five live channels. T32 is the only additional failure. T118 and T126 failed under the previous AV1 test definitions.

   **HDR device suite.** Preflight passed 10/10. After T01 played without returning probe events, the suite restarted from the beginning with `PROBE_HOST` set to the Mac’s LAN address. All 105 distinct cases ran with unchanged playback assertions. T10, T127, T97 and T98 passed. T106 reached playing at 7.04 s and progressed to 110 s in the 120 s check. On rerun with Never acknowledged it reached playing at 6.44 s and progressed to 111 s. Neither T106 probe recorded mid-playback buffering. Device checks skip loopback inspection and do not establish the selected video rendition.

   T32 ProRes 422 failed twice at zero progress. Both probes recorded a 1280×720 HEVC encode plan at 43,815,844 b/s and media playlist delivery without a first media request event before the startup error. The fixture expects H.264. The cause is unresolved. T118 stayed at zero twice. T126 reached the server transcode and failed with CoreMedia -12889 on the full pass and isolated rerun.

   The rechecks allowed 60 s for settings acknowledgment. Restoring When needed timed out after T106 and T118. The latter blocked T126 on the grouped rerun. When needed was restored and confirmed before running T126 alone. The temporary server was removed. The regular Jellyfin login needs reconnecting. Full results and recheck logs are in `/private/tmp/tomo-hdr-6f736fcb.Vkl6rs/` (`lan.json`, `rerun.log`, `av1.json`). SDR is next.

   **AV1 suite change, 2026-12-25 UTC.** T118 and T126 now require hardware AV1 support, server transcoding off, an AV1 copy plan, display readiness and playback progress. A negative device response skips both outside the pass count. Missing capability data fails setup. The VideoToolbox flag covers the codec and does not establish 8K support. T119–T125 are unchanged. Existing mounted tests cover slow local production handing off to the server and unsupported 8K taking a single server transcode. All 12 playback script tests and 22 targeted Jest tests passed. The manifest matched 34 baselines. Device results above predate this change.

   **iPhone 17 Pro, 2026-12-25 UTC.** Tomo TV 3.0.0 build 67, working tree on `6f736fcb`. All 10 AV1 cases passed on the first run with zero capability skips. T118 (4K60) and T126 (8K60) ran with server transcoding disabled. Both reported an AV1 copy plan and display readiness. From probe start they reached playing at 2.633 s and 9.121 s and advanced to 10 s and 9 s respectively. T92, T119, T120 and T125 also reported copy. T121–T123 encoded HEVC and T124 encoded H.264 locally. The suite checks short playback and does not inspect device loopback streams. Results in `/private/tmp/tomo-av1-phone.HZkLTy/av1.json`.

   **Main Bedroom, user-confirmed SDR pass, 2026-12-25 UTC, `019cd1b6`.** Preflight passed 10/10. Of 105 fixtures, 102 passed, T32 failed and the device reported no hardware AV1 decoder so T118 and T126 skipped. All five live cases passed. T10, T127, T97, T98 and T106 reached playing at 3.73, 2.69, 1.67, 17.80 and 14.58 s from probe start. T106 reached 103 s in the 120 s check without a mid-playback buffering event. The device reported 3840×2160. The user confirmed SDR output. The automated HDR and SDR runs recorded the same T106 encoder plan. The probe groups both playlist paths under one event, so it cannot identify which rendition AVPlayer fetched. T32 served the media playlist at 2.45 s, then reported a startup timeout at 45.52 s without a first media request event. The runner restored demo and the regular library was visible on the TV. Results in `/private/tmp/tomo-sdr-tv.Q2jmkt/full.json`.

   **T32 bitrate controls on Main Bedroom, 2026-12-25, `019cd1b6`.** The original ProRes MOV failed again at 0 s. Three temporary MKV remuxes preserved the original audio and video stream hashes and varied the video BPS tag. At 12 and 40 Mbps the TV encoded HEVC Main 10 L120 and L153 respectively, requested media within 10 ms of the playlist and reached the required 8 s. At 43,815,844 b/s both the control and the original produced L156 and timed out after the playlist without a video init or segment request. Each captured init was matched to its probe session. This isolates the bitrate regression. The tests varied the target, so they do not isolate the declaration alone. Commit `9e2b1d5b` replaced the primary encoder's default 12 Mbps ceiling with source bitrate. Only the separate SDR rendition checks the HEVC level ceiling of L153. The device runner skips the fixture's stale H.264 expectation. Restored demo after each run. Evidence in `/private/tmp/t32-level.kVg5Rn` (result and trial JSON, tv-init, 12000000-init, 40-tv and 43-tv MP4 headers).

   **Primary encoder negotiation, 2026-12-25.** Primary playback transcodes now share the SDR rendition’s bounded bitrate search, fMP4 header checks and decoder setup probe. Only an excessive level triggers a lower target. Primary codec, depth and color handling stay unchanged. Startup uses the existing source failure path if no valid output is available. Seek rebuilds reuse the negotiated target and verify the declaration before replacing the init, including deferred Dolby audio init. The master uses the negotiated video rate until complete measurements are available. Link admission still uses the full source. T32 checks the primary encode plan, codec declaration, dimensions, bitrate, display readiness, single stream and progress.

   The final Mac run passed 41 native tests including the T106 HDR fixture and a generated 720p ProRes HQ fixture with T32's video rate. The ProRes test rejected L156, restarted at segment 4 and verified the rebuilt header and master. All 266 local remux Jest tests and eight fixture checks passed. TypeScript, targeted lint, formatting and manifest checks passed. See the fresh TV build results below.

   **Main Bedroom installed build, 2026-12-25 UTC.** Preflight passed 10/10. The full run passed 100/103 with all five live cases. T118 and T126 skipped for lack of hardware AV1. T86 and T123 sent no events on the first attempt and both passed on rerun, giving 102/103. T32 remained at zero with a 43,815,844 b/s target and Main 10 L156 in the TV init matched to session A60E664D. The latest local tvOS binary predated the Swift changes and none of the 38 encode plans reported primaryCodecs. This run establishes the previous behavior only. The runner signed demo back into the regular server. Results in `/private/tmp/tomo-primary-tv.rDlxIN/{full,retry}.json`. Review found that the JS fixture check permits H.264 level 5.2 on tvOS where the native ceiling is 5.1.

   **Main Bedroom fresh build, 2026-12-25 UTC.** T32 passed both standalone and in the full suite. The primary encoder selected 39,879,263 b/s from 43,815,844 b/s. The standalone session EBDBF6E1 init matched its plan at 1280×720 HEVC Main 10 L153. Both runs reached 8 s. The full suite passed 99/103 on the first pass. T26, T29, T94 and L02 sent no events and all four passed on rerun, giving 103/103 including all five live cases. The hardware AV1 gate skipped T118 and T126. All 39 recorded primary video encode plans were within the native tvOS level limits. T10, T127, T97, T98 and T106 passed, with T106 reaching 102 s in the 120 s check. The runner restored demo on the regular server. Evidence in `/private/tmp/tomo-primary-fresh.whVZzY` includes t32.json, the matching init, full.json and retry.json.

   **T32 harness correction, 2026-12-25 UTC.** The dev-prefs probe now reports APP_PLATFORM. The primary H.264 assertion requires a known build platform and enforces level 5.1 on tvOS, 5.0 on Catalyst and 5.2 on iOS and iPadOS, including the iPad binary on Mac. HEVC Main 10 High Tier requires level_idc 120 through 153. Both regression cases failed before the correction. Nine fixture checks, six platform tests and a sweep of 4,352 level combinations passed. Replaying the saved TV evidence verified all 39 codec declarations and the full T32 plan. No new device run or native playback change.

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
- [x] **Validate the shared queue on Main Bedroom.** T106 played uninterrupted for ten minutes in SDR. The user accepted this Wi-Fi run. Manual audio sync remains a separate check.
- [x] **Measure variant selection directly on Main Bedroom.** The saved TV traces distinguish switch attempts, completion outcomes and segment delivery.
- [x] **Select the SDR encoder on device.** Prefer the source codec, preserve dimensions and target the source video rate. Check the generated init with `DeviceDecode` before selecting the encoder.
- [ ] **Verify HDR passthrough and local SDR together.** Resolve the playlist and timing findings below before evaluating range selection on Main Bedroom. Filtering and steering remain rejected.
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
| Split VOD audio           | 2026-12-23 on Mac. All 62 focused Swift tests passed. Next, verify audio timing on the original file and check seeks and track changes on Apple TV.                                                                                                                                                                                                                                          |
| SDR encoder selection     | 2026-12-23 on Mac. 16 focused Swift tests passed, including H.264 fallback, SDR playback fragments and init consistency. The local SDR fixture check and engine plan Jest test passed. T106 HDR passthrough remains open on Apple TV.                                                                                                                                                        |
| Baseline automated checks | 56 focused Swift tests passed across HdrFlattenTests, SdrVariantTests and MasterPlaylistTests. 517 focused Jest tests passed. TypeScript and `git diff --check` passed. Full baseline Swift run finished with 987 passes, 46 skips and zero failures across engine and live sources.                                                                                                         |
| Integrated engine         | 99 distinct Swift tests passed. The 98-test run covered HDR eligibility, scrub previews, master playlists, local SDR and transcoder timelines. The subsequent five-test timeline run added wide-frame scaling (2048×864 to 1920×810). The no-Metal and frame-nine failure cases retained all 24 timestamps.                                                                                  |
| Main Bedroom, SDR         | T10 ran in the Debug app on a single stream. The probe recorded display-ready at 5.705 s, playing at 6.023 s and progress to 30.75 s with no cancelled requests. T106 reached display-ready at 117.52 s and began buffering at 150 s of playback. The first 27 SDR segments published in under five seconds each, while median source read time was 6.97 s per roughly six seconds of media. |
| SDR display               | T10, T97, T98 and T106 ran on Main Bedroom. T97, T98 and T106 are local fixtures included in the physical-device manifest. Verify actual SDR selection, highlights, shadows, skin tones, audio sync and scrub previews. T127 HLG passed on the TV. Manual color checks remain.                                                                                                               |
| Sustained playback        | T106 completed on e3aee9d2 with one 9.11 s stall. The earlier completed run had four stalls totaling 287.2 s under different measured delivery rates. Both runs predate packet conversion. The 16 MiB build had a 51.59 s stall and 4 packet successes. The 150 MiB build played all ten minutes without stalls at higher input throughput.                                                  |
| Failure handling          | Both callback orders passed automated tests. T118 on Main Bedroom confirmed native failure detection and the terminal error screen after one retry.                                                                                                                                                                                                                                          |
| HDR display               | On Main Bedroom set to HDR, T10, T127 and T97 used only the primary HDR video. T106 returned to HDR requests after SDR delivery and later requested SDR again. T98 requested both.                                                                                                                                                                                                           |
| Regression coverage       | Verify SDR-only and HDR-only paths, switching both ways, seeking, reconnects, subtitle changes, cancellation, shared audio and conversion fallback. Confirm SDR source playback and HDR passthrough remain intact.                                                                                                                                                                           |
| AV1                       | T118 played via server fallback with “Only for unsupported files” on this TV, which lacks hardware AV1 decode. With Never, the terminal message was verified after one retry. T118 and T126 are expected exceptions on this setup.                                                                                                                                                           |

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

### 2026-12-19 — Full T106 run on Main Bedroom, e3aee9d2

Installed build, SDR, server transcoding confirmed Never, temporary Jellyfin, ordinary Wi-Fi. A temporary runner combined the suite setup with the ABR drill’s native console capture and waited for the end event. One stream reached 599.954 s at 639.82 s elapsed. Playback began after 30.50 s. All 100 audio and 100 SDR segments were sent. No player failure, fallback or restart was recorded. Median source read was 4.38 s. Median SDR conversion through publication was 5.63 s, maximum 6.953 s. Publication exceeded 6.02 s on 26 segments. Source reads and conversion overlap.

At 96.080 s AVPlayer stalled with 0.090 s buffered. Source segment 16 took 13.34 s to read. Its audio had been sent 1.56 s before the stall. SDR segment 16 finished sending 4.58 s into the stall. At 5.06 s the player reported 6.107 s of continuous buffer, keepUp false and AVPlayerWaitingToMinimizeStallsReason. Segment 17 finished sending at 9.065 s. Playback resumed at 9.114 s with 12.107 s buffered. This was the only mid-playback stall.

Rechecking the earlier instrumented run at 4:24 showed the same waiting reason. Segment 44 finished sending 2.03 s into a 70.69 s wait. At 6.3 s AVPlayer reported 6.107 s buffered and at resume 48.228 s. The original 88.55 s stall had no native snapshots. These traces show waiting after delivery without establishing how much could be removed without causing further stalls. VOD uses automatic stall prevention in `components/player-host.tsx`. The remux buffering callback in `hooks/useVideoPlayback.ts` leaves resumption to AVPlayer.

Local evidence is in `/private/tmp/tomo106.d2x9xP/` and `/private/tmp/tomo126-recovery.bekb09/`. The temporary server was removed. The TV needs its usual Jellyfin login restored.

### 2026-12-19 — Overlap SDR conversion with HEVC input

Working tree on `e3aee9d2`. AVPlayer keeps control of startup, resumption and variant choice. T106 segment 16 was requested 7.29 s before the primary cut. Conversion began 1.57 s after that cut and took another 4.60 s through publication. The change targets this interval. Preflight still waits for the opening segment.

For copied, length-prefixed HEVC on a keyframe grid, the existing SDR worker can now consume packet references after Dolby Vision rewriting and timestamp repair. Only subsequent segments inside the two-segment SDR demand window qualify. Each queue holds at most 256 packets and 16 MiB of charged buffers. These are initial limits, not measured A10X memory costs. The source never waits for queue capacity. The primary writer must commit before SDR output can publish. The worker drains delayed frames and verifies the frame count. A partial segment, cancellation or overflow leaves the file path available. Audio, HDR copies, HTTP serving and player policy are unchanged.

The design follows [FFmpeg’s packet reference sharing](https://github.com/FFmpeg/FFmpeg/blob/n8.1.3/fftools/ffmpeg_sched.c#L1945-L1965) and [GStreamer’s independent branch queues](https://gstreamer.freedesktop.org/documentation/coreelements/tee.html). A TV run is required to measure any improvement. Compare the same segment numbers in the packet, source, publication and HTTP logs. A packet run's wall time includes waiting for the source.

Host correctness checks passed on the working tree. All 129 selected Swift engine tests passed. The PQ fixture used 144 packets for segment 3, discarded the speculative input for segment 4 and completed that segment from disk. All 864 frames decoded and each segment’s first video timestamp matched the original within 1 ms. Separate tests covered packet ownership, capacity limits, leading pictures, cancellation, HDR switching, seek and teardown. These results establish correctness for the tested fixtures. T106 on the A10X remains pending.

### 2026-12-19 — First full T106 packet run on Main Bedroom

Working tree on `e3aee9d2`, user-installed build, A10X, SDR, temporary Jellyfin and Never acknowledged. One session reached 599.955 s at 714.68 s elapsed. All 100 SDR and 100 audio segments were sent. No player restart. Startup took 62.86 s versus 30.50 s on the baseline. One stall at 234.153 s lasted 51.59 s versus one 9.11 s stall on the baseline. Segment 39 audio arrived 2.81 s into the wait and SDR arrived at 4.60 s. Playback resumed with 36.33 s buffered.

Summed source read times rose from 508.28 to 605.51 s. The longest read rose from 13.42 to 45.31 s, with 30.05 s for the following segment. Peak sampled footprint was 783 MB versus 792 MB. This comparison cannot establish an overall speedup or regression caused by the change.

Packet input succeeded for segments 38, 39, 40 and 42. Another 34 attempts fell back and 62 used only files. All 34 stopped collecting before the worker started consuming that input, by a median 5.57 s. In 33 cases the preceding SDR segment was still unpublished. The combined rejection log does not identify which guard fired. In the first five full segments, 16 MiB held at most 33–34 compressed packets, about 1.4 s of media with no consumer.

For segments requested before the primary cut with previous SDR already published by the cut, median time from cut to successful HTTP send was 1.79 s for four packet conversions and 6.14 s for nine file conversions. Across all 13 the median was 6.11 s versus 6.21 s for 11 qualifying baseline segments. The samples differ. Local evidence is in `/private/tmp/tomo106-packets.4yHJ9S/`.

### 2026-12-19 — Packet build HDR regression checks

Main Bedroom, same installed build. A temporary runner used the suite's item checks with Never acknowledged throughout. All four passed in local remux mode. Startup and observed position were T10 4.9 s / 27 s, T127 5.0 s / 26 s, T97 1.8 s / 6 s and T98 20.4 s / 6 s. No mid-playback buffering event in those windows. T98's startup remains unexplained. The device suite skips loopback validation. These checks do not establish picture quality, audio sync, seeking or full-file playback. Both temporary servers were removed. Restore the usual Jellyfin login on the TV.

### 2026-12-19 — Shared SDR queue and continuation from disk

Working tree on `hdr-sdr-fallback`. The previous implementation cancelled the whole input on capacity exhaustion. T106’s 100 video fragments contained up to 144 packets and 64.45 MiB of compressed payload each. The 16 MiB limit held only 33–34 packets without a consumer. The previous TV log cannot distinguish individual rejection causes.

The first shared-budget revision gave the two inputs a 150 MiB allowance per SDR pipeline. The worker releases charges as it consumes packets. That revision retained a 256-packet queue limit, superseded below. On either limit or a packet clone failure, the reader keeps the queued prefix and leaves the rest in the primary file. After writer confirmation the worker skips the already processed packets in decode order, checks the next timestamp and size, and feeds the remainder through the same converter. It checks packet and frame counts before publication. A mismatch leaves the existing complete-file fallback available. Logs record the spill reason, prefix length, total packets and peak charged bytes. The budget excludes decoder, encoder and other process memory.

All 52 selected host engine tests passed, including the optional T106 copy test rerun separately at 0, 450 and 120 seconds. The PQ integration run fed 259 packets through the queue and the last 29 from disk into the same converter. All 288 output packets decoded. A separate forced byte overflow reproduced the original packet timestamps in decode order and rejected a mismatched join. These checks establish correctness on the tested fixtures. TV performance and peak memory remain unmeasured for this revision.

### 2026-12-19 — Remove the packet count limit

Working tree on `e3aee9d2`. The 256-packet cutoff caused the previous 288-packet fixture to read from disk with space left in the shared budget. Capacity now depends only on the 150 MiB shared allowance. It charges the retained payload, queue entry, packet and buffer reference structures, opaque buffer references and padded side data. It measures charged bytes and excludes allocator overhead, unused collection capacity and codec memory. The existing two-segment lookahead still controls which segments qualify.

The queue now reverses incoming batches once and pops from the end to avoid shifting all remaining entries on each read. When demand moves beyond the current file run, the worker checks for queued packets at the new position before opening the file. Byte exhaustion and failed packet allocation still preserve the prefix for continuation. No playback policy changed.

All 38 selected Swift tests passed on the host. PQ segment 4 completed with all 288 packets from memory, no disk continuation and 404,315 peak charged bytes. Separate tests covered two fragments sharing the default budget, metadata, FIFO order during interleaved appends and reads, cancellation, and forced byte overflow with a verified disk handoff. A fresh tvOS build and a full T106 run are pending.

### 2026-12-19 — Main Bedroom T106 with the shared 150 MiB budget

Working tree on `e3aee9d2`, physical A10X, SDR, Never acknowledged, local remux from zero. Two setup attempts ended before playback (missing app session, then no preference acknowledgment). The completed run reached display-ready at 16.772 s, playing at 16.914 s and ended at 617.076 s with no mid-playback buffering or native stall notifications. All 100 SDR and 100 audio segments were delivered. SDR sends for 30 and 48 failed once each and succeeded on repeat requests. One AVErrorLog entry (-15628) had no URI. The temporary server was removed. The app needs reconnection to the usual server.

Peak charged queue size was 126,574,948 bytes (120.7 MiB). Sampled process footprint reached 848 MB versus 783 MB previously. All three packet inputs (2, 3 and 5) completed with 144 packets each. No overflow or cancellation occurred. All three started conversion after their source segment was cut. The remaining 97 conversions started from files. For 94 of those, the previous segment cut preceded the first SDR request two indices behind, placing the new segment beyond the two-segment lookahead when it began. The other three were 0, 1 and 4.

Source reads totaled 435.93 s with a 9.39 s maximum, versus 605.51 s and 45.31 s previously. This run verifies packet retention under backlog. It cannot establish how much the queue improved startup or stalling. Logs in `/private/tmp/tomo106-queue.XX13mW`.

### 2026-12-19 — Full TV suite with the shared queue

Working tree on `e3aee9d2`, Main Bedroom A10X, installed Debug build. The temporary copy of the suite allowed 25 seconds for sign-in and 60 seconds for preference confirmation. No manifest exclusions or assertion changes. Preflight passed 10/10. The suite used When needed with per-item overrides and restored Never. All 105 distinct cases ran. 101 passed on the first run, including all five generated live channels and T35. T10 and T127 reached playing at 5.514 and 5.466 s. T98 passed but took 31.139 s. T106 under Never reached playing at 18.045 s and progressed to 98 s in the 120 s check without mid-playback buffering.

T01 and T97 had no probe events twice. A separate run with a three-second pause before launch reported missing Jellyfin configuration for both. Both passed on a fresh temporary server with the pause and sign-in activity logging, reaching 10 s and 6 s. This yields 103 passes across runs. The cause of the original missing events remains unknown.

T118 under Never attempted local 4K AV1 to HEVC conversion. It reached playing at 65.5 s and progressed 4.3 s of the required 8 s. The rerun recorded native item failure -16172 at zero with retry pending. T126 used the expected server transcode for 8K AV1 and failed twice with CoreMedia -12889 at zero. The user confirmed both results are expected on this setup. Both files require server transcoding for this TV. Neither is an SDR blocker. The physical device suite skips loopback validation, including playlist hashes and live-window inspection. The temporary server was removed and the regular Jellyfin login needs reconnecting. Results in `/private/tmp/tomo-full-queue.V7SOx5/` include full, rerun, isolated and verify JSON files.

### 2026-12-19 — Main Bedroom HDR passthrough

Working tree on `e3aee9d2`, same installed build. User set the Apple TV to HDR. Temporary Jellyfin, Never acknowledged, no server tier offered. No network interruption was introduced. Further slow-network testing is closed by user decision. The native HTTP log shows deliveries, not the display transfer function of each rendered frame. Times below measure probe start to PLAYING.

| Fixture              | Startup | Observed result                                                                                                                                                                                                       |
| -------------------- | ------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T106 HDR10           | 16.48 s | Primary segments 0–5 and 9–19 sent. SDR segments 0, 4–10 and 19–20 sent. Only SDR succeeded for 6–8. Five native stalls by 120.01 s of playback.                                                                      |
| T10 HDR10            |  2.40 s | Primary only, 30.25 s progress, no stalls.                                                                                                                                                                            |
| T127 HLG             |  2.06 s | Primary only, 30.50 s progress, no stalls.                                                                                                                                                                            |
| T97 Dolby Vision 8.1 |  1.38 s | Primary only, ended, no stalls.                                                                                                                                                                                       |
| T98 Dolby Vision 7   | 27.21 s | HEVC copy with RPU conversion to 8.1. Requested both variants. SDR segment 0 published in 8.393 s without a recorded HTTP completion. Primary segment 0 sent on a repeat request. Ended without a mid-playback stall. |

T106 native waits began at 11.817, 29.865, 60.727, 72.039 and 120.010 s. The first four lasted 21.723, 135.074, 0.397 and 13.653 s. The last was still waiting at the final sample 15.612 s later. During the second wait the app cleared its buffering flag after 14.59 s. AVPlayer resumed with 36.09 s buffered. Primary segment 9 was sent again near resumption. No exact rendered variant switch time is available. Local logs and probe records in `/private/tmp/tomo-hdr-tv.D2qBOs`.

## 2026-12-19 · HDR delivery review

The pending engine changes preserve both variants and AVPlayer selection. The SDR encoder now requests a peak rate limit. The master uses an estimate before conversion and can use measured SDR sizes on later requests. Local fallback scoring follows the original when the opening server variant fails. FFmpeg supplies missing frame rate metadata when available.

Pending original video requests now use the same response lead as SDR and shared audio. First-body timing includes that lead. Overlapping original requests preserve queued and active SDR packets. SDR uses the same substitute segment as the original when video ends early. VOD preflight waits for publication of the primary file.

The earlier partial regression run predates the completed changes. The player patch remains untouched.

### 2026-12-19 · Main Bedroom HDR retest after delivery changes

Installed Tomo 3.0.0 build 67, AppleTV6,2, server transcoding confirmed Never. The installed build number does not identify an exact commit. Pending original segments showed the new immediate lead and padding. The local harness recorded HTTP completions, native stalls and probe events in `/private/tmp/tomo-hdr-verify.udygbv`. The temporary Jellyfin server was removed. The regular login needs reconnecting.

| File | Probe start to playing | Delivery and playback                                                                                |
| ---- | ---------------------- | ---------------------------------------------------------------------------------------------------- |
| T106 | 15.904 s               | Original 0–20 and SDR 0 sent. Probe reached 120.250 s. Native stall at 125.963 s before termination. |
| T98  | 27.441 s               | Both versions of 0 sent. Ended without a native stall.                                               |
| T10  | 1.801 s                | Original only through 30.25 s, no native stall.                                                      |
| T127 | 1.818 s                | Original only through 30.25 s, no native stall.                                                      |
| T97  | 1.545 s                | Original only, ended without a native stall.                                                         |

T106's first launch produced no probe events. The second delivered original 0, then SDR 0, then original 0 again. The first original video and audio requests for 21 were cancelled with four padding boxes each. Neither completed delivery of 21 before the native stall. SDR requests for 21 and 20 followed. The harness moved to T98 before recovery was recorded. T98's first original request has no recorded completion. Its repeat completed after playback began. HTTP records cannot identify the rendered variant. These five checks do not validate the full regression suite.

### 2026-12-19 · Local HDR and SDR master rates and preference · working tree

Keep the original HDR and on-demand SDR in one local VOD master with server transcoding off. AVPlayer retains control. Give the original a higher HLS `SCORE` than the conversion. The score expresses preference among playable variants and cannot force HDR. The previous request trace alone cannot establish why AVPlayer requested SDR.

Removed the fixed 12 Mbps setting for the local SDR variant. The encoder and initial master share a rate estimate. Our policy uses the 6 and 7.8 Mbps 1080p30 H.264 examples in [Apple’s HLS authoring specification](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) as target and peak references. Scale by fitted pixel count and frame rate (30 fps if unknown, capped at 60 for budgeting), limit the target to the known source video rate when available, and keep the same peak-to-target ratio. These choices require picture quality validation.

Before conversion there is no measured SDR bitrate. A partial conversion can raise the declared peak. When the full timeline is available, a newly generated master uses measured segment sizes and durations for each complete track, including the highest-rate shared audio option. The first master remains an estimate. This does not update a master already loaded by AVPlayer.

On macOS, all 73 tests in `MasterPlaylistTests`, `SdrVariantTests` and `VideoTranscoderTimelineTests` passed. The additional check in `testLocalSdrSharesTheOriginalTimelineAndAudio` passed on rerun. It compared the regenerated SDR average with actual H.264 and shared AAC fragment bytes over the full timeline, within 1 bit/s. Apple TV selection, playback and picture quality remain unverified on this revision.

### 2026-12-19 · Main Bedroom HDR run with revised rates and scores

Working tree on `e3aee9d2`, installed build 67, Never acknowledged, local remux. Preflight passed 10/10. The first T106 launch failed at metadata. After sign-in, display-ready took 22.170 s and playing took 27.135 s. T106 passed segment 21 but reached only 432.490 s before the harness limit. Native logs recorded 12 stalls, with the last unresolved. The user stopped testing. T98 and T10 were incomplete. Evidence is in `/private/tmp/tomo-hdr-score.Y01Kzj/T106-2.log` and the matching probe JSONL.

The first HDR segment 0 response reported HTTP 200 but ended with `outcome=sendError` at 22:09:11.254, the same millisecond the SDR playlist request began. SDR segment 0 completed at 22:09:15.797 and the second HDR attempt at 22:09:16.470. The first response did not establish successful delivery. The trace cannot distinguish an abandoned request during a switch from a transport error that triggered a switch.

Counting unique segment indices with `outcome=sent` gives 44 original and 64 SDR, with 32 in common. These are local sends, not evidence of which frames were displayed. The access probe recorded indicated rates of 8,998,567 and 109,075,387 b/s. After the opening pair, seven completed lower-to-higher transitions took 120.1–121.0 seconds each. No cause is assigned to that interval.

### 2026-12-19 · Selection policy review

Our existing player patch already sets [startsOnFirstEligibleVariant](https://developer.apple.com/documentation/avfoundation/avplayeritem/startsonfirsteligiblevariant). The tvOS 27 SDK permits later switches. [Apple's SCORE explanation](https://developer.apple.com/videos/play/wwdc2020/10225/) and the [HLS draft](https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis) put scoring after filtering. In `RemuxSession+Segments.swift`, `sdrFile` resolves the original segment before using the local conversion. The smaller SDR response cannot reduce the original file bytes needed from Jellyfin.

[Swiftfin](https://github.com/jellyfin/Swiftfin/blob/c662a352610561cabfa174e712d6363e9a13e348/Shared/Objects/MediaPlayerType/MediaPlayerType%2BAVPlayer.swift#L261-L287) declares acceptable ranges in a device profile. [Mux](https://www.mux.com/docs/guides/control-playback-resolution) restricts resolutions through the manifest URL. [Pillarbox](https://github.com/srgssr/pillarbox-apple/blob/df6e508834a6a906cc555ed3ee7a58a075efcc84/Demo/Sources/Model/QualitySetting.swift) uses a preferred bitrate ceiling in its demo. None establishes a way to lock AVPlayer to HDR with both variants eligible. No playback policy change was made.

### 2026-12-19 · T106 and the shared source

Working tree on `e3aee9d2`, same Main Bedroom HDR run, server transcoding set to Never. The design overlooked the difference between display compatibility and upstream bandwidth adaptation. For six seconds of T106 the engine reads about 68 MB from Jellyfin whether it copies HDR or produces about 3.2 MB of SDR video. Both variants use the same audio. Switching to SDR adds conversion work and cannot make missing input arrive sooner. [HLS bandwidths](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.4.2) describe the output segments. Substituting the source rate for the SDR rate would misrepresent the output.

The original producer made each of segments 0–75 once. All 76 took longer than their playback duration. Input reads accounted for 1,461 of 1,473 seconds producing 457 seconds of media. At the first stall the player had 0.089 s ahead. Source segment 1 completed 4.8 s later. This explains the shortage at that point. It does not establish why AVPlayer first requested SDR or why it waited after delivery.

Two findings remain separate from the switch decision. The opening HDR peak estimate can count source audio within indexed container byte spans and then add output audio. The local HTTP trace records the intended size and drops the underlying send error. Neither establishes the trigger. The review found no evidence for changing the post-start buffer policy, opening audio pairing or original segment resolution before an SDR cache lookup.

### 2026-12-19 · What can enforce a range choice

[Shaka Player](https://shaka-project.github.io/shaka-player/docs/api/lib_media_preference_based_criteria.js.html) filters candidates by dynamic range before adaptation when a matching preference exists. [AWS MediaPackage](https://docs.aws.amazon.com/mediapackage/latest/userguide/manifest-filter-query-parameters.html) can restrict the delivered HLS playlist by dynamic range. Both approaches control which variants can compete. [Jelly-Shark](https://github.com/axeslasher/Jelly-Shark/blob/604dcfe7322356329677ffe170c5baa4ba6b9629/Packages/JellyfinKit/Sources/JellyfinKit/Models/TrickplayHLSPlaylist.swift#L119-L190) keeps a single H.264 SDR fallback alongside HDR on its server HLS path. That design does not establish a range lock. [Jellyfin #18881](https://github.com/jellyfin/jellyfin/issues/18881) includes a CoreMedia bandwidth decision on macOS with identical advertised rates for both variants. T106 had distinct advertised rates.

The tvOS 27 SDK and Apple's public guidance provide no documented way to make SDR eligible only for display compatibility while both variants remain selectable by AVPlayer. [HDR eligibility](https://developer.apple.com/documentation/avfoundation/avplayer/eligibleforhdrplayback) reports capability. Playlist order affects startup and [SCORE](https://developer.apple.com/videos/play/wwdc2020/10225/) ranks surviving candidates. [Variant preferences](https://developer.apple.com/documentation/avfoundation/avvariantpreferences) expose no HDR lock. Correcting peak estimates is necessary for accuracy and cannot guarantee HDR retention. Keep both variants. Restricting the set delivered to AVPlayer would change the agreement and is not authorized.

**Evidence needed before changing policy** — Separate attempted switches, completed switches and source starvation. The saved TV probe at `hooks/useVideoPlayback.ts:3507` captures only indicated bitrate. `SlipstreamDrillTests.swift:220–228` already reads observed bitrate and [switchBitrate](https://developer.apple.com/documentation/avfoundation/avplayeritemaccesslogevent/switchbitrate), which is negative when unknown. The existing debug observer in `native/ios/MultiAudioResourceLoader/RNVideoPlugin.swift` can access the player item without editing the video library patch. Apple's [variant switch events](https://developer.apple.com/documentation/avfoundation/avmetricplayeritemvariantswitchevent) identify the variants and whether the switch succeeded on tvOS 18 and later. Correlate those records with the actual HTTP send error and source readiness. No instrumentation, playback change or new device run was made during this review.

### 2026-12-20 · Physical Apple TV grid comparison · working tree on e3aee9d2

The earlier T106 trace had eight post-opening indicated-rate drops near errors on original segments 5, 17, 26, 35, 42, 52, 63 and 72. The first range change preceded the first stall. Those rate samples alone could not identify completed switches.

Main Bedroom (AppleTV6,2), same Debug build, 12 seconds of playback per launch. T127 ran once per target. T106 ran twice per target in reverse order on the second pass. Both grids had an HLS target duration of 12 seconds. AVPlayer reported HDR eligibility. Every master listed HDR and SDR. No server transcodes or native stall notifications occurred in these short windows. Times below run from the app probe start to playing.

| Fixture  | Target | Segments | Opening source read |  Playing | SDR video sends |
| -------- | -----: | -------: | ------------------: | -------: | --------------: |
| T127 HLG |    6 s |       10 |              0.03 s |  1.842 s |               0 |
| T127 HLG |    2 s |       30 |              0.06 s |  1.499 s |               0 |
| T106 PQ  |    6 s |      100 |             11.06 s | 20.311 s |               1 |
| T106 PQ  |    2 s |      300 |              2.43 s | 20.370 s |               2 |
| T106 PQ  |    2 s |      300 |              3.58 s | 25.669 s |               2 |
| T106 PQ  |    6 s |      100 |              8.39 s | 17.881 s |               1 |

On all four T106 launches AVPlayer reported an initial PQ-to-SDR attempt at position 0.002 s while evaluating the buffering rate. It reported a successful return from SDR to PQ each time. No successful completion event accompanied the opening move to SDR. At the initial attempt the player reported zero seconds buffered on both 6 s runs and 12.030 s and 15.936 s on the 2 s runs. The switch bitrate was unknown in every access record.

**Decision** — Keep the six-second default. Shorter cuts reduced the opening read without preventing the opening switch attempt or improving time to playing in either comparison. These windows cannot establish sustained playback or the player's selection threshold. The measurements are in `/private/tmp/tomo-grid-tv.ASwKdn/grid.json` on this Mac, with paths to temporary per-launch logs.

**Opening request order** — In both six-second T106 launches the local server logged the HDR segment 0 send as complete about 200 ms before the first PQ-to-SDR attempt. There was no request for HDR segment 1 yet. Audio segment 1 was pending. The trace does not establish that audio caused the switch.

**Progressive delivery** — The engine gates part production on live low-latency input in `RemuxSession+Pipeline.swift`. With no server tiers, the app waits for the first completed original segment before opening VOD. Subsequent pending requests can receive padding while `LocalHTTPServer.sendStreamed` waits for a complete file. Reusing the live muxer's fragment flushing alone cannot advance that opening gate or provide an SDR variant. The evidence does not establish that progressive VOD would prevent the opening switch or later retries.

**Verification** — All 11 playback script tests passed and the 105-item manifest matched its baselines. The focused Swift run passed 91 tests and skipped the optional real-file check. That check passed separately with T106 at four seek targets. The Mac checked decoding correctness only. All playback timings above came from Main Bedroom.

### 2026-12-22 · Standards review of the master and the SDR variant · working tree on `0bfd8560`

Keep HDR and SDR together in the master. Correct playlist declarations and media timing before evaluating variant selection. Earlier Apple TV results apply only to their recorded builds.

Changed against [draft-pantos-hls-rfc8216bis-22](https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis-22) and [Apple's HLS authoring specification](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html):

- The copied variant's `BANDWIDTH` read off the file index counted one more GOP at every segment start that falls on a keyframe, stopped at 1.5 target durations where the draft allows 0.5 s more, and counted split audio twice. T106's index peak reads 91,392,232 b/s, the whole-file peak, where it read 106,608,736.
- The SDR variant is HEVC at the source's picture size and video rate, Main 10 where a 10-bit encoder opens, 8-bit Main otherwise, and absent when neither opens. The session opens the encoder once at startup and reads the line's `CODECS` from the init it muxes. Each converter run logs an init that differs. Until its segments are all encoded its line declares the original's `BANDWIDTH` (draft 4.4.6.2).
- The `flattenHdr` session flag is gone: nothing set it.

Open:

- The SDR variant's `CODECS` does not match the source's on a high-rate file. VideoToolbox's HEVC encoder takes no tier or level (`VTCompressionProperties.h` lists only `AutoLevel` profiles). On a Mac at 3840x2160 it labeled the stream by target rate: Level 5.0 up to 25 Mb/s, 5.1 at 30 to 40, 5.2 at 46 to 60 and 6.1 (`hvc1.2.4.L183.B0`) at T106's 89 Mb/s. T106's source is `hvc1.2.4.H153.90`, and authoring 1.6b stops at Level 5.1.
- FFmpeg 8.1.3 passes the encoder no frame rate, so 1080p60 at 12 Mb/s is labeled Level 4.0 where H.265 calls for 4.1.
- Apple TV speed for a 2160p HEVC conversion, and whether the A10X opens a 10-bit HEVC encoder, are unmeasured.
- Dolby Vision profile 5 and live HDR still get no SDR variant.
- `mediastreamvalidator` 2.0.284 on T10 at `0bfd8560`, before these changes, reported two MUST errors: playlist and segment durations apart by up to 0.25 s on 9 of 11 segments of `media.m3u8` and of `a0.m3u8` (535024), and `LANGUAGE="und"` (522066). It also reported declared rates off the measured ones on the SDR and I-frame lines (235021, 235019), a peak over twice the average on the copy (235045), no subtitle or caption attribute (242528) and no `EXT-X-INDEPENDENT-SEGMENTS` in the master (135042). None is fixed yet.
- On T10 with these changes the SDR line declares 4,414,798 b/s, the original's peak, and its segments measure 3,748,460 (235019, 15% under).

## 2026-12-22 · Playlist corrections and encoder fallback

The copy retains the selected keyframes’ file positions. The indexed peak excludes estimated non-video bytes before adding the audio group. The timing and language findings above remain open.

HEVC Main 10, HEVC Main and H.264 are tried in order where supported. This supersedes the HEVC-only selection above. The build has no AV1 encoder. T118 and T126 expectations are unchanged. If every candidate fails the engine reports the failures and omits local SDR.

On Mac a forced HEVC rejection produced H.264 matching the master. All 24 fixture frames decoded and the original HDR init stayed byte-identical. The engine rejected a replacement init with a different codec.

## 2026-12-23 · SDR encoder selection

VideoToolbox chooses the codec level. The engine checks the generated init for device support, source dimensions and limited-range BT.709. Reopening keeps the source pixel aspect ratio and checks the declared codec, dimensions and color before replacing the init. Movie conversion starts on demand.

The engine reports encoder selection and rejection reasons for diagnostics. Apple TV playback checks still require display readiness and a single stream. The simulator can also inspect the SDR media through the loopback server.

### Source bitrate

The engine resolves the selected video rate once for the master and SDR encoder. It prefers FFmpeg's stream bitrate, then the stream’s BPS tag, then Jellyfin’s reported video rate. For estimates it uses the selected live program or file total, falling back to the app’s source total (including size divided by duration). It subtracts available rates for other embedded tracks. Unknown track rates and container overhead can inflate the estimate. A nonpositive remainder leaves video unknown.

Both variants start with the same average including audio. Complete measurements supersede estimates per rendition. With no usable metadata the master can use measured media, including the first live part. If no rate or alternative is available within the master wait budget, the route returns HTTP 503. The SDR encoder receives zero when the source video rate is unknown. The fixed 20 Mbps master and scoring defaults are gone.

Mac correctness checks passed 162 Swift tests. One live HE-AAC test skipped because no channel URL was configured. Four focused Swift tests passed again after the final estimate adjustment. All 290 targeted Jest tests, TypeScript, targeted lint and diff checks passed. The earlier four playback fixture checks passed. Apple TV playback remains unverified for these changes.

### 2026-12-23 · Primary encoder and device checks

The working tree uses the resolved video rate for primary re-encoding on startup and seek, removing the 12 Mbps default. Clips and previews retain explicit limits. Source admission uses the resolved program or container total once available. Before probing it uses configuration. With no total, the larger of the resolved video rate and configured output estimate serves as a lower estimate of input cost.

Fixtures requiring local SDR now check the engine plan for a selected HEVC or H.264 encoder at source dimensions. A successful fallback passes. If none succeeded, the failure includes the rejection reasons. This checks availability only. It cannot establish which variant AVPlayer displayed.

43 focused Swift tests and five playback fixture checks passed on Mac. Targeted lint and diff checks passed. Physical Apple TV validation remains pending.

The codec and transfer check is now named `matchesSupportedHdrInput`. Its behavior is unchanged. All 43 focused Swift tests passed again after the rename.

### 2026-12-23 · Split VOD audio · working tree on `9e2b1d5b`

Video cuts used to flush all audio muxers regardless of the audio packets’ timestamps. Each split track now cuts on its first output packet at or after the next grid boundary. This includes copied audio, encoder output and silence. A request for an open audio fragment waits for it instead of seeking back when video has already advanced.

Keep video passthrough and the existing grid. An open GOP can have pictures that present before the indexed keyframe. Accept that limitation when the index lacks their timing. No separate scan or added source reads. This change does not resolve HDR variant switching.

The first Mac run passed 60 tests. The next run passed 61 with no skips, including copied and transcoded fragment starts, activation, open versus missing fragments, silence and playback to the end. Each split audio track can queue one fragment on the serial writer while video lands. Physical TV playback and a fresh check of the original audio playlist remain pending.

### 2026-12-23 · Early-ending split audio · working tree on `9e2b1d5b`

When the existing track-end check detects an early end and the copied track emits no silence, the engine closes its remaining fragment and records subsequent empty spans at each cut. With 8 seconds of copied AC-3 and 34 seconds of video, the regression confirmed publication and the following empty span while production was paused before EOF. All 62 focused Mac tests passed with no skips.

## Range selection proposal

**Rejected on 2026-12-22.** Retained for the decision history.

**2026-12-20 · Design review on `hdr-sdr-fallback`, working tree on `e3aee9d2`.** Preserve both outputs in the master delivered to AVPlayer. On an output that supports the original HDR format, a drop in throughput must never start SDR conversion. On SDR, keep the existing on-device conversion. AVPlayer owns startup, buffering, resumption and adaptation within the selected range. Selecting the range in the engine would change who makes that decision. This is the proposed change to the earlier agreement.

### What the engine does today

The saved six-second T106 master advertises 4K HEVC PQ at 109.08 Mbps peak and 1080p H.264 SDR at 9.00 Mbps peak, with shared FLAC. Both need the same original input. The lower output rate saves no upstream bytes. [RFC 8216 §4.3.4.2](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.4.2) describes the playable output. Keep the rate estimates and measurements independent of selection policy.

In `packages/tomo-engine/ios/LocalRemuxer/`, `RemuxSession+Pipeline.swift` builds `sdrSettings` from source and encoder eligibility. In `RemuxSession+Playlists.swift`, both the ordinary local branch and the branch where no server rung opens append `originals + localSdrLine()`. Neither separates the two choices for adaptation. `RemuxSession+Routes.swift` serves both and rebuilds the master under a new name after subtitle changes. `RemuxSession+Segments.swift` resolves the original for each SDR media request. Blocking those requests after selection would create delivery failures.

### Why separate the choices

[hls.js](https://github.com/video-dev/hls.js/blob/9b01c35d059dbb2e3e95bb27065bdb7405cf4b6e/src/controller/abr-controller.ts#L929-L946) skips range and codec changes during normal adaptive selection. [Shaka](https://github.com/shaka-project/shaka-player/blob/7f3831bb8bb42ceccead938b205c6a193d6f7a52/lib/media/preference_based_criteria.js#L579-L597) filters candidates by range. They own that selection loop. The tvOS 27 SDK exposes no equivalent HDR filter for streaming through AVPlayer. [SCORE applies after playability checks](https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis-22#section-6.3.1). [Filtering the delivered master](https://docs.aws.amazon.com/mediapackage/latest/userguide/manifest-filter-query-parameters.html) would drop a required entry. [Parallel HDR and SDR ladders](https://developer.apple.com/forums/thread/838541) would require more encodes and still read the same source.

### Proposed first implementation

Use HLS Content Steering only for tvOS local VOD masters that actually include the original HDR and local SDR. [Apple describes initial pathway selection](https://developer.apple.com/videos/play/wwdc2021/10141/) and the [HLS second-edition draft §7.5](https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis-22#section-7.5) restricts switching to the active pathway. Steering support is optional. Apple documents delivery routing. Using it for display range is our proposal.

1. Resolve the output capability when opening the master, including prewarmed sessions. Keep the range decision independent of throughput. [AVPlayer HDR eligibility](https://developer.apple.com/documentation/avfoundation/avplayer/eligibleforhdrplayback) reports general capability. It cannot identify the exact supported HDR formats or the currently displayed range. Before enabling the policy, define how to handle uncertain format support and [eligibility changes](https://developer.apple.com/documentation/avfoundation/avplayer/eligibleforhdrplaybackdidchangenotification). Preserve current behavior outside the approved scope.
2. Use one session decision for both master branches, numbered subtitle masters and the steering response. Set distinct `PATHWAY-ID` values on the two video variants. Match the initial `EXT-X-CONTENT-STEERING` pathway to the **only** entry in `PATHWAY-PRIORITY`. An HDR-first list containing SDR still permits fallback when delivery falls behind. [Steering draft §7, steps 3 and 5](https://datatracker.ietf.org/doc/html/draft-pantos-content-steering-05#section-7) permits a penalty and recommends staying on the current pathway when no other listed pathway is available. This is a SHOULD, so device behavior matters.
3. Reuse the session route and existing HTTP data response for a version 1 steering manifest with a positive TTL and MIME type `application/vnd.apple.steering-list`. Ignore throughput for range choice. Keep it available for the session lifetime. Follow [Apple's authoring requirements](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) for stable identities. Give each pathway its own group references while reusing the same audio, subtitle and caption resources. Make scrub previews available on both paths. Keep all media routes valid.

### Readiness review · 2026-12-22

The first decision is whether to let the engine select the active range for a tvOS prototype. Start with confirmed HDR10 PQ output and an SDR control. Keep the existing behavior when format support is uncertain. A production decision also needs a policy for output changes during playback.

The steering response must be available from the first master request. Under [steering draft §7, step 7A](https://datatracker.ietf.org/doc/html/draft-pantos-content-steering-05#section-7), an initial HTTP 410 can put both pathways back in consideration. Test this case in the engine. A single priority entry alone cannot guarantee HDR passthrough.

`SdrVariantTests.swift` expects both audio groups to be named `audio`. The master inspection in `scripts/playback-regression.mjs` compares audio and subtitle group names literally. Preserve those checks for ordinary masters. For steered masters, resolve each group and compare track URIs, languages, selection flags and caption identifiers across pathways. The physical TV suite cannot read the loopback master directly.

### Acceptance checks in order

1. Extend `MasterPlaylistTests` and `SdrVariantTests` for both local branches, initial selection, steering reloads, query parameters, failure handling, subtitle reopens, seek/reconnect, group references and previews. Verify unchanged behavior for SDR-only, live, existing server ladders and excluded formats. Keep the existing six-second target, queue, encoder, player patch, timeout and retry policies.
2. On Main Bedroom with HDR and server transcoding off, run T106 first through the end. Correlate the actual master and steering response with native switch attempts, completions, player progress and SDR worker activity. No SDR switch attempt, conversion or SDR video delivery during startup or playback. Count stalls separately. Playlist probes and SDR scrub previews do not establish an SDR video switch. The grid harness was removed. The current Debug observer lacks those switch events, so include local-only evidence collection in the proposed validation scope.
3. Check T10, T127, T97 and T98 individually on compatible HDR output and on SDR, then T106 on SDR and T09 for audio, subtitles and seeking. Run the complete physical TV suite including live channels last. No additional slow-network campaign. If steering is ignored or a failure crosses ranges, stop and review the evidence before changing the dual-master requirement.

## Keeping this record current

Append a dated entry for each implementation milestone or decision. Include the commit or working-tree state, what changed, why, supporting evidence and any remaining risk. When a decision changes, retain the earlier entry and explain what superseded it.

After each milestone, update the status, next step and affected validation rows. Record the date, commit or working-tree state, device, fixture, settings, measured result and unresolved failures. Preserve earlier measurements when adding comparisons. Mark completion only for work actually verified. If the user changes direction, record what changed and why.
