---
paths:
  - "packages/tomo-engine/**"
  - "packages/tomo-live/**"
  - "hooks/useVideoPlayback.ts"
  - "hooks/videoPlayback/**"
  - "services/localRemux.ts"
  - "services/engineVerdicts.ts"
  - "services/transcodePolicy.ts"
  - "services/playbackHold.ts"
  - "services/livePreview.ts"
  - "services/liveRing.ts"
  - "utils/guideMatch.ts"
  - "components/player-host.tsx"
  - "app/player.tsx"
---

# Playback: player, lanes, engine

## Where the code lives

- Screen `app/player.tsx`. The `<Video>` lives in `components/player-host.tsx` (calls `useVideoPlayback`, draws `ImageSubtitleOverlay`), mounted once in `app/_layout.tsx` as `PlayerHost`, outside the navigator `Stack`, driven through `contexts/PlayerSessionContext.tsx` `usePlayerSessionHost`.
- Playback state and open: `hooks/useVideoPlayback.ts` `useVideoPlayback`, with its pure helpers in `hooks/videoPlayback/`. Its reducer is `hooks/videoPlayback/machine.ts` `videoPlayerReducer`.
- Lane pick (direct, `localRemux` engine, server `transcode`): `hooks/videoPlayback/laneDecision.ts` `planLaneGates`, `selectLane`. A live channel picks the engine or nothing, never the server.
- Engine gate: `services/localRemux.ts` `canRemuxLocally` (every decline goes to the probe as a `decline` line), `predictPlaybackLane` (the item page and download planner's prediction, same gates), `startLocalRemux` (opens the session).
- Below-realtime memory: `services/engineVerdicts.ts` `rememberedVerdict`, `recordVerdict`. Server transcode permission: `services/transcodePolicy.ts` `serverTranscodeAllowed`.
- The code is in the package: `services/playbackHold.ts`, `services/livePreview.ts`, `services/liveRing.ts` and `utils/guideMatch.ts` only re-export or wrap package symbols. Fix the package file.

## Platform Facts

- Subtitles never route playback to the server. The lane is picked by codec, measurement or verdict; name that, never a fixture nickname.
- `isReadyForDisplay` never fires for audio-only; gate reveal on it only for video.
- Dolby Vision proof is only `hdrMode = Dolby` in Console.app (needs Match Dynamic Range on). The in-app DV badge proves nothing. Profile 7 converts in our FFmpeg, no libdovi.
- Atmos: the AirPods Control Center badge is conclusive when positive, not when negative.
- The flash before playback on Apple TV is Match Content; ask its setting before hunting open-time artifacts.
- Codec coverage claim: "59 of 110 allowlist prefixes proven through the real pipeline, zero failures", never "497 decoders". Probe with `npm run probe:codecs`, never `nm`.
