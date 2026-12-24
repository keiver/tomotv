/**
 * Home follows playback on other devices: while it is mounted, the server socket stays open
 * and UserDataChanged moves every card of the item with no request, since a player saves its
 * position every few seconds. Continue Watching reloads only when an item starts, finishes or
 * is cleared, and when the socket reopens after a gap.
 */
import { isPlaybackHeld, onPlaybackHoldReleased } from "@/services/playbackHold";
import { markPlayed } from "@/services/playedCache";
import { logger } from "@/utils/logger";
import { applyRemoteUserData, invalidateRemotePlayback } from "./cacheKeys";
import { getCachedConfig } from "./session";
import { closeServerSocket, openServerSocket, subscribeServerMessage, subscribeServerSocketOpen } from "./socket";

const HOLDER = "userdata";
/** An item silent for this long starts again with its next message, which reloads the row. */
const FORGET_MS = 300_000;
/** The row reloads three times back to back at most, then once per interval. */
const RELOAD_EVERY_MS = 60_000;
const RELOAD_BURST = 3;

interface UserDataChange {
  ItemId?: string;
  PlaybackPositionTicks?: number;
  Played?: boolean;
  PlayedPercentage?: number | null;
  /** Only on folders, whose played state sums up their items. */
  UnplayedItemCount?: number | null;
}

/** Each item's last announced state. */
const seen = new Map<string, { state: string; at: number }>();
let owed = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let paidUntil = 0;

function reload(): void {
  timer = null;
  // Playback owns the link: the release arms this again.
  if (!owed || isPlaybackHeld()) return;
  owed = false;
  paidUntil = Math.max(paidUntil, Date.now()) + RELOAD_EVERY_MS;
  logger.debug("User data changed on the server", { service: "UserDataSync" });
  invalidateRemotePlayback(getCachedConfig().userId);
}

function arm(): void {
  if (!owed) return;
  if (timer) clearTimeout(timer);
  // A debt longer than the burst means the clock was set back.
  if (paidUntil - Date.now() > RELOAD_BURST * RELOAD_EVERY_MS) paidUntil = 0;
  timer = setTimeout(reload, Math.max(0, paidUntil - Date.now() - (RELOAD_BURST - 1) * RELOAD_EVERY_MS));
}

function applyUserDataChanged(data: unknown): void {
  const { UserId, UserDataList } = (data ?? {}) as { UserId?: string; UserDataList?: (UserDataChange | null)[] };
  const { userId } = getCachedConfig();
  if (!userId || UserId !== userId || !Array.isArray(UserDataList)) return;

  const now = Date.now();
  seen.forEach((entry, id) => {
    if (now - entry.at > FORGET_MS) seen.delete(id);
  });
  for (const change of UserDataList) {
    if (!change?.ItemId) continue;
    const ticks = change.PlaybackPositionTicks ?? 0;
    const state = `${!!change.Played}:${ticks > 0}`;
    if (seen.get(change.ItemId)?.state !== state) owed = true;
    seen.set(change.ItemId, { state, at: now });
    if (change.UnplayedItemCount == null) markPlayed(change.ItemId, !!change.Played);
    applyRemoteUserData(userId, change.ItemId, {
      PlaybackPositionTicks: ticks,
      Played: !!change.Played,
      ...(change.PlayedPercentage != null ? { PlayedPercentage: change.PlayedPercentage } : {}),
      ...(change.UnplayedItemCount != null ? { UnplayedItemCount: change.UnplayedItemCount } : {}),
    });
  }
  arm();
}

/** Opens the socket for the caller's lifetime; returns the cleanup. */
export function startUserDataSync(): () => void {
  let opened = false;
  const stops = [
    subscribeServerMessage("UserDataChanged", applyUserDataChanged),
    // The server never repeats what it announced while the socket was down.
    subscribeServerSocketOpen(() => {
      if (opened) {
        owed = true;
        arm();
      }
      opened = true;
    }),
    onPlaybackHoldReleased(arm),
  ];
  openServerSocket(HOLDER);
  return () => {
    stops.forEach((stop) => stop());
    closeServerSocket(HOLDER);
    if (timer) clearTimeout(timer);
    timer = null;
    owed = false;
    paidUntil = 0;
    seen.clear();
  };
}
