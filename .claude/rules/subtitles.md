---
paths:
  - "services/subtitles/**"
  - "hooks/useSubtitlePanel.ts"
  - "hooks/useSubtitleTiming.ts"
  - "app/subtitle-settings.tsx"
  - "native/ios/SubtitleSearch/**"
---

# Subtitles: where the code lives

- Subtitle search: `services/subtitles/pipeline.ts` `searchSubtitles`, `applyPick`; the sources in order, `services/subtitles/chain.ts` `runChain`; the job list `services/subtitles/jobs.ts` `runJobs`; device copies `services/subtitles/store.ts` `deviceSubtitles`; the server calls `services/jellyfin/subtitleSearch.ts`. Settings `app/subtitle-settings.tsx`; the native panel on every platform `hooks/useSubtitlePanel.ts` over `native/ios/SubtitleSearch`, opened from the info panel and the tvOS player's transport bar.
- Subtitle timing: the viewer's offset per track `services/subtitles/timing.ts` `subtitleOffsetMs`, `setSubtitleOffsetMs`, carried on the rendition to the engine, which shifts the cues when it serves the track; the tracks a video has `services/subtitles/current.ts` `currentTextSubtitles`; the stepper hook `hooks/useSubtitleTiming.ts` `useSubtitleTiming`, whose `sync` asks the engine to match a track to the audio (`packages/tomo-engine/src/session.ts` `alignSubtitleTiming`) and runs on its own after a pick.
