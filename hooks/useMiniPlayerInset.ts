import { BAR_HEIGHT, miniPlayerHasQueue, PARK_CLEARANCE } from "@/components/audio-mini-player";
import { NOTCH_HEIGHT } from "@/components/draggable-toolbar";
import { audioPlayerManager } from "@/services/audioPlayerManager";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

/** Room a scroll list leaves above the bottom safe area to clear the parked bar (notch-tall box), plus a 12pt gap so the last row stays tappable with content scrolling under the bar. */
export const MINI_PLAYER_INSET = PARK_CLEARANCE + (Math.max(BAR_HEIGHT, NOTCH_HEIGHT) + BAR_HEIGHT) / 2 + 12;

/** Room a fixed surface leaves to fill to just under the parked pill. iPad and Mac need more than iPhone (measured on device); a scroll list uses MINI_PLAYER_INSET's reach instead. */
export const MINI_PLAYER_TOP = Platform.OS === "ios" && Platform.isPad ? PARK_CLEARANCE + (Math.max(BAR_HEIGHT, NOTCH_HEIGHT) + BAR_HEIGHT) / 2 : PARK_CLEARANCE + BAR_HEIGHT / 2;

const never = () => () => {};
const subscribe = (onChange: () => void) => (Platform.isTV ? never() : audioPlayerManager.subscribe(onChange));
const room = () => (miniPlayerHasQueue(audioPlayerManager.getUIState()) ? MINI_PLAYER_INSET : 0);
const topRoom = () => (miniPlayerHasQueue(audioPlayerManager.getUIState()) ? MINI_PLAYER_TOP : 0);

/** MINI_PLAYER_INSET while a queue runs with its full player dismissed, else 0. */
export function useMiniPlayerInset(): number {
  return useSyncExternalStore(subscribe, room);
}

/** MINI_PLAYER_TOP while a queue runs with its full player dismissed, else 0: for a fixed surface that fills to just under the parked bar. */
export function useMiniPlayerTop(): number {
  return useSyncExternalStore(subscribe, topRoom);
}

/**
 * A screen's bottom padding with the mini player drawn: its own, or enough to clear the parked bar.
 * `safeBottom` is the safe area the padding has to cover itself, 0 where the scroll view already insets by it.
 */
export function miniPlayerPadding(own: number, inset: number, safeBottom = 0): number {
  return inset > 0 ? Math.max(own, safeBottom + inset) : own;
}
