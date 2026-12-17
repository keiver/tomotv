import { ItemShelf } from "@/components/item-shelf";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { t } from "@/services/i18n";
import type { StringKey } from "@/services/i18n/strings";
import { fetchActiveRecordings, fetchChannels, fetchFavoriteItems, fetchLatestItems, fetchNextUpItems, fetchResumeItems } from "@/services/jellyfinApi";
import { JellyfinItem } from "@/types/jellyfin";
import { FAVORITE_GROUPS, type FavoriteGroupId, type HomeRow } from "@/utils/homeRows";
import type { NearRow } from "@/utils/nearRows";
import React, { useMemo } from "react";

type ShelfRow = Exclude<HomeRow, { kind: "libraries" } | { kind: "continue" }>;
type Source = (limit?: number) => Promise<JellyfinItem[] | null>;

const FAVORITE_TITLES: Record<FavoriteGroupId, StringKey> = {
  movies: "library.favoriteMovies",
  shows: "library.favoriteShows",
  episodes: "library.favoriteEpisodes",
  videos: "library.favoriteVideos",
  collections: "library.favoriteCollections",
  albums: "library.favoriteAlbums",
  songs: "library.favoriteSongs",
  channels: "library.favoriteChannels",
};

export function homeRowTitle(row: ShelfRow, newInTitles: boolean): string {
  if (row.kind === "latest") {
    if (!row.viewId) return t("library.new");
    const name = row.viewName ?? "";
    return newInTitles ? t("library.newIn").replace("{name}", name) : name;
  }
  if (row.kind === "favorites") return t(row.group ? FAVORITE_TITLES[row.group] : "library.favorites");
  if (row.kind === "resumeAudio") return t("library.continueListening");
  if (row.kind === "resumeBook") return t("library.continueReading");
  if (row.kind === "nextUp") return t("library.nextUp");
  if (row.kind === "onNow") return t("library.onNow");
  return t("library.activeRecordings");
}

export function homeRowSource(row: ShelfRow): Source {
  if (row.kind === "latest") return (limit) => fetchLatestItems(limit, row.viewId);
  if (row.kind === "favorites") {
    const types = FAVORITE_GROUPS.find((group) => group.id === row.group)?.types;
    return (limit) => fetchFavoriteItems(limit, types);
  }
  if (row.kind === "resumeAudio") return () => fetchResumeItems(20, "Audio");
  if (row.kind === "resumeBook") return () => fetchResumeItems(20, "Book");
  if (row.kind === "nextUp") return () => fetchNextUpItems();
  if (row.kind === "onNow")
    return () =>
      fetchChannels({ limit: 24 }).then(
        (page) => page.items,
        () => null,
      );
  return () => fetchActiveRecordings();
}

interface HomeItemRowProps {
  row: ShelfRow;
  hidden: boolean;
  claimsFocus: boolean;
  onSettled: (hasCards: boolean) => void;
  onItemFocus: () => void;
  initialItems?: JellyfinItem[];
  onLoaded?: (items: JellyfinItem[]) => void;
  nearRow?: NearRow;
}

/** One self-loading home row drawn as a shelf. */
export function HomeItemRow({ row, hidden, claimsFocus, onSettled, onItemFocus, initialItems, onLoaded, nearRow }: HomeItemRowProps) {
  const { homeNewInTitles } = useUiPreferences();
  const viewId = row.kind === "latest" ? row.viewId : undefined;
  const group = row.kind === "favorites" ? row.group : undefined;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const source = useMemo(() => homeRowSource(row), [row.kind, viewId, group]);
  return (
    <ItemShelf
      title={homeRowTitle(row, homeNewInTitles)}
      fetch={source}
      refreshOnFavoriteChange={row.kind === "favorites"}
      showAiring={row.kind === "onNow"}
      hidden={hidden}
      claimsFocus={claimsFocus}
      onSettled={onSettled}
      onItemFocus={onItemFocus}
      initialItems={initialItems}
      onLoaded={onLoaded}
      nearRow={nearRow}
    />
  );
}
