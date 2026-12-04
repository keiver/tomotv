import { BAR_HEIGHT, miniPlayerHasQueue, PARK_CLEARANCE } from "@/components/audio-mini-player";
import { NOTCH_HEIGHT } from "@/components/draggable-toolbar";
import { audioPlayerManager } from "@/services/audioPlayerManager";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

/** Room above the bottom safe area that the parked mini player takes, plus a 12pt gap: the bar is centred in a box PARK_CLEARANCE up. */
export const MINI_PLAYER_INSET = PARK_CLEARANCE + (Math.max(BAR_HEIGHT, NOTCH_HEIGHT) + BAR_HEIGHT) / 2 + 12;

const never = () => () => {};
const subscribe = (onChange: () => void) => (Platform.isTV ? never() : audioPlayerManager.subscribe(onChange));
const room = () => (miniPlayerHasQueue(audioPlayerManager.getUIState()) ? MINI_PLAYER_INSET : 0);

/** MINI_PLAYER_INSET while a queue runs with its full player dismissed, else 0. */
export function useMiniPlayerInset(): number {
  return useSyncExternalStore(subscribe, room);
}

/**
 * A screen's bottom padding with the mini player drawn: its own, or enough to clear the parked bar.
 * `safeBottom` is the safe area the padding has to cover itself, 0 where the scroll view already insets by it.
 */
export function miniPlayerPadding(own: number, inset: number, safeBottom = 0): number {
  return inset > 0 ? Math.max(own, safeBottom + inset) : own;
}
