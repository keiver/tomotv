import { HeaderSearchReveal } from "@/components/header-search-reveal";
import { LibraryGrid } from "@/components/library-grid";
import { useChannelWall } from "@/hooks/useChannelWall";
import { useChannelWallSearch } from "@/hooks/useChannelWallSearch";
import { useLiveTvPreferences } from "@/hooks/useLiveTvPreferences";
import { useOpenShelfItem } from "@/hooks/useOpenShelfItem";
import { t } from "@/services/i18n";
import { warmLiveTvSearch } from "@/services/jellyfinApi";
import { getLiveTvPreferences, updateLiveTvPreferences } from "@/services/liveTvPreferences";
import type { FolderStackEntry, JellyfinItem } from "@/types/jellyfin";
import { programTimes } from "@/utils/guide";
import { placeChannel } from "@/utils/multiviewArrangement";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";

/** The channel wall as a picker for one Multiview spot: the pressed channel fills that spot, and the screen goes back.
 *  A found program on now fills it with its channel; a later one opens its info panel. */
export default function MultiviewPickScreen() {
  const router = useRouter();
  const { spot } = useLocalSearchParams<{ spot?: string }>();
  const index = Number(spot ?? 0);
  const preferences = useLiveTvPreferences();
  const { wall, isLoading, isLoadingMore, hasMore, error, loadMore, retry } = useChannelWall(preferences);
  const { query, setQuery, searching, isSearching, results } = useChannelWallSearch("MultiviewPick");
  useEffect(() => {
    if (Platform.isTV) void warmLiveTvSearch();
  }, []);
  const openResult = useOpenShelfItem();
  const crumbs = useMemo<FolderStackEntry[]>(() => [{ id: "multiview-pick", name: t("liveTv.multiviewChange"), type: "livetv" }], []);
  const choose = useCallback(
    (item: JellyfinItem) => {
      const program = item.Type === "Program" && item.ChannelId ? item : null;
      if (program) {
        const { startMs, endMs } = programTimes(program);
        const nowMs = Date.now();
        if (!(startMs <= nowMs && nowMs < endMs)) return openResult(program);
      }
      const { multiview } = getLiveTvPreferences();
      updateLiveTvPreferences({ multiview: placeChannel(multiview, Number.isInteger(index) && index >= 0 ? index : 0, program?.ChannelId ?? item.Id) });
      router.back();
    },
    [index, router, openResult],
  );
  return (
    <View style={styles.container}>
      <LibraryGrid
        items={searching ? (results as JellyfinItem[]) : wall}
        liveChannels
        liveFramesEnabled={!searching && preferences.autoUpdate}
        headerTrailing={Platform.isTV ? (nextFocusDown) => <HeaderSearchReveal value={query} onChangeText={setQuery} placeholder={t("liveTv.searchLive")} nextFocusDown={nextFocusDown} /> : undefined}
        isLoading={searching ? isSearching : isLoading}
        isLoadingMore={!searching && isLoadingMore}
        hasMoreResults={!searching && hasMore}
        error={searching ? null : error}
        onItemPress={choose}
        onLoadMore={loadMore}
        onRetry={retry}
        crumbs={crumbs}
        homeAsBack
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
