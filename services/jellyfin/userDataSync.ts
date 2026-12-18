/**
 * Home follows playback on other devices: while it is mounted, the server socket stays open
 * and Jellyfin's UserDataChanged evicts the cached reads of every item it names, then tells
 * the Continue Watching row to reload (invalidateResumeAndItem). The app's own writes already
 * do that themselves, so the echo of a local playback is skipped while playback holds the link.
 */
import { isPlaybackHeld } from "@/services/playbackHold";
import { logger } from "@/utils/logger";
import { invalidateResumeAndItem } from "./cacheKeys";
import { getCachedConfig } from "./session";
import { closeServerSocket, openServerSocket, subscribeServerMessage } from "./socket";

const HOLDER = "userdata";

interface UserDataChange {
  ItemId?: string;
  PlaybackPositionTicks?: number;
}

/** Applies one UserDataChanged message; exported for tests. */
export function applyUserDataChanged(data: unknown): void {
  if (isPlaybackHeld()) return;
  const userId = getCachedConfig().userId;
  const list = (data as { UserDataList?: UserDataChange[] } | null)?.UserDataList ?? [];
  if (!userId || list.length === 0) return;
  logger.debug("User data changed on the server", { service: "UserDataSync", count: list.length });
  for (const change of list) {
    if (change.ItemId) invalidateResumeAndItem(userId, change.ItemId, change.PlaybackPositionTicks);
  }
}

/** Opens the socket for the caller's lifetime; returns the cleanup. */
export function startUserDataSync(): () => void {
  openServerSocket(HOLDER);
  const unsubscribe = subscribeServerMessage("UserDataChanged", applyUserDataChanged);
  return () => {
    unsubscribe();
    closeServerSocket(HOLDER);
  };
}
