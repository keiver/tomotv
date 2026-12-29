# HLS validator runner

Serves one media file through the engine on loopback and runs Apple's `mediastreamvalidator` on the master playlist the engine produces.

The session describes itself from the file. Track names and declared rates are the engine's reading of the file, not the app's Jellyfin metadata, and the master has no server rungs.

It needs Apple's HTTP Live Streaming Tools (`/usr/local/bin/mediastreamvalidator`) and the engine's FFmpeg frameworks. Run from the repository root with the file's path in FILE:

```bash
out=$(mktemp -d)
swift run --package-path scripts/hls-validate --scratch-path "$out/build" hls-validate "$FILE" "$out"
```

The validator's report goes to the terminal and the exit status is the validator's. The output directory keeps `validation_data.json` and every playlist of the session, fetched after the validator finished.

## Reading the report

A code's first digit is its level: 1 advisory, 2 authoring SHOULD, 3 HLS SHOULD, 4 authoring MUST, 5 HLS MUST, 6 critical. The codes are listed in `/usr/local/share/doc/hlstools/msv/User_Guide/Error_Codes.md` and the rules behind them in `User_Guide/Rule_Sets/` beside it.

To check a change to playlist text alone, edit a saved copy and run `mediastreamvalidator -p master.m3u8` in its directory.
