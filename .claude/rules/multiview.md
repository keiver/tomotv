---
paths:
  - "app/multiview*.tsx"
  - "components/live-tv/multiview-*.tsx"
  - "utils/multiviewArrangement.ts"
  - "hooks/useChannelWall.ts"
---

# Multiview: where the code lives

- Multiview: screen `app/multiview.tsx`, the channel picker `app/multiview-pick.tsx`, the layout picker `app/multiview-layout.tsx` drawing `components/live-tv/multiview-layout-option.tsx`, tiles `components/live-tv/multiview-tile.tsx`; the stored spots `utils/multiviewArrangement.ts` `placeChannel`, `promoteSpot`, `dueQueue`, kept in `services/liveTvPreferences.ts`; the sessions `packages/tomo-live/src/liveTiles.ts` `setLiveTiles`, `takeLiveTile`, `retainLiveTile`; the layouts `packages/tomo-live/src/multiviewLayout.ts` `multiviewCut`, `multiviewSpots` (Apple TV), `multiviewFit` (every other screen), `multiviewChannels`; the wall's list both screens read `hooks/useChannelWall.ts` `useChannelWall`.
