# HDR-to-SDR playback on Apple TV

Summary of the work for [issue #126](https://github.com/keiver/tomotv/issues/126) on branch `hdr-sdr-fallback`, built on fxousselin's [PR #127](https://github.com/keiver/tomotv/pull/127). The day-by-day log it replaces is in this file's git history.

## Result

For an eligible HDR title the master playlist lists the original copy and an SDR variant converted on the device, and AVPlayer picks one. Nothing restarts and nothing is remembered between sessions.

On an Apple TV set to SDR output the player requested only the SDR video segments (T10). With HDR output it played the original and no SDR conversion started (T106). Manual playback tests passed on Apple TV and iPhone in SDR and in HDR on 2026-12-25.

## Design

**Master.** An on-demand title with PQ or HLG video in HEVC or AV1 gets the original first and a local SDR variant (`sdr.m3u8`, `VIDEO-RANGE=SDR`) on the same segment timeline, with the same audio group, subtitles and captions. There is no local SDR variant for a live channel, for Dolby Vision profile 5, for Dolby Vision with no compatible base layer, or when the master opens on a server rung.

**Encoder.** The SDR variant keeps the source picture size and starts at the source video rate. The engine tries HEVC Main 10, HEVC Main and H.264 in that order and reads `CODECS` from the init segment each one produces. A candidate passes when the size is unchanged, the color is limited-range BT.709, the level is inside Apple's HLS limits and the device can decode it. Only a level above the limit lowers the rate, by bisection, eight steps at most. If no candidate passes, the master lists no SDR variant. An on-device re-encode of the main video goes through the same level check and rate search.

**Conversion.** It starts on the first SDR request. One worker keeps its decoder, tone mapper, encoder and muxer across consecutive segments and works up to two segments ahead. Tone mapping runs in Core Image on Metal with two renders overlapping, and falls back to the VideoToolbox pixel transfer.

**Packet path.** For a copied length-prefixed HEVC source, while SDR is the variant requested, a GOP's packets go straight to the converter and the HDR fragment for that segment is not written. At most two inputs wait (three while audio trails), under a 150 MiB budget. A later request for a skipped HDR fragment restarts the reader at that segment.

**Delivery.** A segment that is still converting answers at once with its `styp` box, then a `free` box every two seconds until the file exists.

**App.** The restart into SDR, the remembered refusal and the refusal watch from the PR are gone. Its open deadline (`boundsOpen`) stays. On tvOS a failed player item reaches the normal error handling. The forward buffer preference comes from the source bit rate when a local movie binds.

More detail is in [the engine notes](../memories/CLAUDE-playback-engine.md) under "HDR on a screen that refuses it".

## Decisions

- Both variants stay in one master and AVPlayer chooses. Filtering the master by display and steering the player to one range were rejected on 2026-12-22.
- No server transcode and no change to the player patch.
- The declared `CODECS` always describes the real stream. A fixed lower-bitrate retry and editing the encoder's parameter sets were tried and removed.
- The six-second segment target stays.
- Live HDR and Dolby Vision profile 5 are separate work.

## Measurements

All on an Apple TV 4K (AppleTV6,2, A10X) unless noted.

### Playback, 2026-12-24 and 2026-12-25

"Playing at" is measured from probe start in the suite run with SDR output at `019cd1b6`. The checks are from manual runs.

| Fixture | Source              | Playing at | Checked                                                                                            |
| ------- | ------------------- | ---------: | -------------------------------------------------------------------------------------------------- |
| T10     | HEVC HDR10 (PQ)     |     3.73 s | The player requested only SDR video segments. Colors and seeks confirmed by eye.                   |
| T127    | HEVC HLG            |     2.69 s | All ten SDR segments served. Gray steps and bars in the expected order by eye.                     |
| T97     | Dolby Vision 8.1    |     1.67 s | Played to the end.                                                                                 |
| T98     | Dolby Vision 7, 4K  |    17.80 s | Plays in 4K after the level check below.                                                           |
| T106    | 4K HDR10, 90.9 Mb/s |    14.58 s | Reached 103 s of the 120 s check with no buffering. Seven minutes without a stall in a manual run. |

With HDR output, T106 opened the original playlist and init, no SDR conversion started and the info panel showed 4K HDR (`fafd2d63`). In the suite with HDR output at `6f736fcb`, T10, T127, T97 and T98 passed and T106 was playing at 7.04 s and reached 110 s of the 120 s check.

Suite totals: 102 of 105 with HDR output at `6f736fcb` and with SDR output at `019cd1b6`. In both, T32 failed (fixed below) and T118 and T126 did not pass: they need hardware AV1, which this TV lacks, and the suite skips them there since `019cd1b6`. On a fresh build with the T32 fix, 103 of 103 passed after four cases that sent no events were rerun. On an iPhone 17 Pro all ten AV1 cases passed, T118 (4K60) and T126 (8K60) as copies with server transcoding off.

### Declared level, T98, 2026-12-24

In the full app T98 stayed at status unknown for 205 s with no error. The server logged requests for the master, I-frame and primary playlists only. The SDR encoder had returned `hvc1.2.4.L183.B0` at 3840x2160 and 89,535,914 b/s, above the Level 5.1 ceiling in [Apple's HLS authoring specification](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) (1.6b).

The [standalone level probe](../scripts/tvos-hls-level/README.md) then played T98 from the TV's own storage with one engine session, a frozen master and four fresh AVPlayers. Only the SDR level written in the master changed.

| Trial | SDR declaration | Result                                                                    |
| ----- | --------------- | ------------------------------------------------------------------------- |
| A1    | L183            | Only master, I-frame and primary playlists. Item unknown at 0 s for 30 s. |
| B1    | L153            | Requested SDR and audio. Picture ready by 16 s, advanced to 2.54 s.       |
| B2    | L153            | Reused cached SDR. Picture ready by 1 s, advanced to 2.87 s.              |
| A2    | L183            | Same as A1 with SDR already cached.                                       |

Every HTTP request completed with 200 and no AVPlayer error was logged. With the level check the engine rejected L183 and selected L153 at 39,871,461 b/s after 895 ms, and the player took SDR. In the full app T98 then started 25.46 s after the player host started it, in 4K SDR.

### Primary on-device re-encode, T32, 2026-12-25

T32 (ProRes 422) re-encoded to HEVC Main 10 at 43,815,844 b/s came out as L156, and the player requested no init or segment after the playlist. At 12 and 40 Mb/s (L120 and L153) it played. With the level check on the primary encoder the engine selected 39,879,263 b/s at L153 and T32 passed.

### Tone mapping speed, 2026-12-18

Six trials per path on one 144-frame 3840x2160 PQ sample (6.006 s) converted to 1080p H.264. Network, HLS and AVPlayer are excluded.

| Path                                      | Median seconds | Speed |
| ----------------------------------------- | -------------: | ----: |
| VideoToolbox transfer and copy            |          7.261 | 0.83x |
| VideoToolbox transfer with direct buffers |          7.163 | 0.84x |
| Core Image on Metal with direct buffers   |          4.276 | 1.40x |

### Renders in flight, 2026-12-24

[Benchmark](../scripts/tvos-sdr-bench/README.md) of 144 frames of 3840x2160 PQ at 23.976 fps to HEVC at 39,871,461 b/s, keeping 4K. Mean speed without setup, and the highest sampled process footprint.

| Path                     | 10-bit speed | 10-bit MiB | 8-bit speed | 8-bit MiB |
| ------------------------ | -----------: | ---------: | ----------: | --------: |
| Production control       |        0.95x |        307 |       0.98x |       271 |
| Core Image, one frame    |        0.98x |        307 |       0.98x |       271 |
| Core Image, two frames   |        1.64x |        355 |       1.66x |       307 |
| Core Image, three frames |        1.67x |        403 |       1.69x |       331 |

The engine uses two. On the first 1,440 frames of T106, two-frame Main 10 converted 60.106 s of video in 36.252 s at a 355 MiB sampled peak. These runs exclude AVPlayer, HLS and the network.

### Forward buffer, T106 with HDR output, 2026-12-25

Two sessions ended in a foreground jetsam (`vm-pageshortage` at 675 and 711 MiB). The reports do not say what caused the pressure. Before the change AVPlayer held 37.014 s ahead at about 23 s of playback. With the preference taken from the source rate (17 s for T106) it held 18.622 s at the same point, and between 16.59 and 21.71 s from 13.46 to 68.46 s.

## Validator

To check the playlists the engine writes for a file against Apple's `mediastreamvalidator`, run this from the repository root with the file's path in FILE:

```bash
out=$(mktemp -d)
swift run --package-path scripts/hls-validate --scratch-path "$out/build" hls-validate "$FILE" "$out"
```

The report prints to the terminal. The output directory keeps `validation_data.json` and every playlist of the session. What the runner needs and how to read the codes are in its [README](../scripts/hls-validate/README.md).

## Left open

- Color on the Metal path was checked by eye only (T10, T127).
- The H.264 SDR fallback has only run on a Mac.
- A memory warning that followed a pause on T106 in two sessions has no identified cause. Playback continued after it.
