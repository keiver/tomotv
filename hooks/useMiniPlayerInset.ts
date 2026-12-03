import { BAR_HEIGHT, miniPlayerShows, PARK_CLEARANCE } from "@/components/audio-mini-player";
import { NOTCH_HEIGHT } from "@/components/draggable-toolbar";
import { audioPlayerManager } from "@/services/audioPlayerManager";
import { usePathname } from "expo-router";
import { useCallback, useSyncExternalStore } from "react";

/** Room above the bottom safe area that the parked mini player takes, plus a 12pt gap: the bar is centred in a box PARK_CLEARANCE up. */
export const MINI_PLAYER_INSET = PARK_CLEARANCE + (Math.max(BAR_HEIGHT, NOTCH_HEIGHT) + BAR_HEIGHT) / 2 + 12;

const subscribe = (onChange: () => void) => audioPlayerManager.subscribe(onChange);

/** MINI_PLAYER_INSET while the mini player is drawn, else 0. */
export function useMiniPlayerInset(): number {
  const pathname = usePathname();
  const shows = useSyncExternalStore(
    subscribe,
    useCallback(() => miniPlayerShows(audioPlayerManager.getUIState(), pathname), [pathname]),
  );
  return shows ? MINI_PLAYER_INSET : 0;
}

/**
 * A screen's bottom padding with the mini player drawn: its own, or enough to clear the parked bar.
 * `safeBottom` is the safe area the padding has to cover itself, 0 where the scroll view already insets by it.
 */
export function miniPlayerPadding(own: number, inset: number, safeBottom = 0): number {
  return inset > 0 ? Math.max(own, safeBottom + inset) : own;
}
