import { BAR_HEIGHT, miniPlayerShows } from "@/components/audio-mini-player";
import { audioPlayerManager } from "@/services/audioPlayerManager";
import { usePathname } from "expo-router";
import { useCallback, useSyncExternalStore } from "react";

/** Room a screen's scroll keeps at its foot for the mini player: the bar and a gap above it. */
export const MINI_PLAYER_INSET = BAR_HEIGHT + 12;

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
