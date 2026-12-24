/**
 * The latest watched marks, made here or announced from another device. Lives outside React (like
 * favoritesCache) so the auth flows in jellyfinApi can clear it and the playback
 * reporter can write to it without reaching into any hook.
 *
 * A mark covers the lists cached before it. Once those have expired the server's own
 * UserData.Played is newer, and the mark no longer applies.
 */
import { CACHE } from "@/constants/app";
import type { JellyfinItem } from "@/types/jellyfin";

const playedOverrides = new Map<string, boolean>();
const written = new Map<string, { order: number; at: number }>();
let writes = 0;

export function getPlayedOverrides(): Map<string, boolean> {
  return playedOverrides;
}

const expired = (id: string) => Date.now() - written.get(id)!.at >= CACHE.DEFAULT_TTL_MS;

/** Record a single played-state change so annotation reflects it without a refetch. */
export function markPlayed(id: string, played: boolean): void {
  for (const old of [...playedOverrides.keys()].filter(expired)) {
    playedOverrides.delete(old);
    written.delete(old);
  }
  playedOverrides.set(id, played);
  written.set(id, { order: ++writes, at: Date.now() });
}

/** The item's played state from the latest mark on it, its season or its series. */
export function playedOverride(item: Pick<JellyfinItem, "Id" | "SeasonId" | "SeriesId">): boolean | undefined {
  let latest: string | undefined;
  for (const id of [item.Id, item.SeasonId, item.SeriesId]) {
    if (!id || !playedOverrides.has(id) || expired(id)) continue;
    if (latest === undefined || written.get(id)!.order > written.get(latest)!.order) latest = id;
  }
  return latest === undefined ? undefined : playedOverrides.get(latest);
}

/** Drop everything (e.g. after auth changes) so no stale override leaks across users. */
export function clearPlayedCache(): void {
  playedOverrides.clear();
  written.clear();
  writes = 0;
}
