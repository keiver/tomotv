import { subscribePlayedChange, subscribeRemoteUserData } from "@/services/jellyfin/events";
import type { JellyfinItem } from "@/types/jellyfin";
import { useEffect } from "react";

type UserData = NonNullable<JellyfinItem["UserData"]>;

function patch<T extends JellyfinItem>(items: T[], matches: (item: T) => boolean, userData: (item: T) => UserData): T[] {
  if (!items.some(matches)) return items;
  return items.map((item) => (matches(item) ? { ...item, UserData: { ...item.UserData, ...userData(item) } } : item));
}

/** The announcement counts a folder's unwatched items and leaves its percentage out. */
function withPercentage(item: JellyfinItem, userData: UserData): UserData {
  if (userData.UnplayedItemCount == null || !item.RecursiveItemCount) return userData;
  return { ...userData, PlayedPercentage: 100 * (1 - userData.UnplayedItemCount / item.RecursiveItemCount) };
}

/** Keeps a loaded list on the watched marks and progress made here or on another device. `update` is the list's state setter. */
export function useUserDataUpdates<T extends JellyfinItem>(update: (change: (items: T[]) => T[]) => void): void {
  useEffect(() => {
    const stopRemote = subscribeRemoteUserData((itemId, userData) =>
      update((items) =>
        patch(
          items,
          (item) => item.Id === itemId,
          (item) => withPercentage(item, userData),
        ),
      ),
    );
    // A mark on a season or a series covers what is under it.
    const stopPlayed = subscribePlayedChange((itemId, played) =>
      update((items) =>
        patch(
          items,
          (item) => item.Id === itemId || item.SeasonId === itemId || item.SeriesId === itemId,
          (item) => ({ Played: played, ...(item.Type === "Series" || item.Type === "Season" ? { PlayedPercentage: played ? 100 : 0 } : {}) }),
        ),
      ),
    );
    return () => {
      stopRemote();
      stopPlayed();
    };
  }, [update]);
}
