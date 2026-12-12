---
paths:
  - "components/home-*.tsx"
  - "components/settings/HomeSection.tsx"
  - "utils/homeRows.ts"
  - "hooks/useHomeSetup.ts"
---

# Home: where the code lives

- Home rows: `components/home-shelves.tsx` `HomeShelves` draws the list `utils/homeRows.ts` `homeRows` builds (Tomo's rows or the account's Jellyfin sections), where `rowGate` decides which row draws and which takes the launch focus; the choice is made in `components/settings/HomeSection.tsx` `HomeSection`; the sections come from `services/jellyfin/homeSections.ts` `fetchHomeSetup` through `hooks/useHomeSetup.ts` `useHomeSetup`; every row but Libraries and Continue is `components/home-item-row.tsx` `HomeItemRow`. The page is a vertical list that mounts rows as they are reached: a row mounts, and reads the server, only within one screen of the viewport. `services/homeSnapshot.ts` `readHomeSnapshot` is the last Home kept on the device, which rows paint from before their read answers.
