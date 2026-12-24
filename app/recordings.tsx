import { AmbientBackground } from "@/components/ambient-background";
import { EmptyCard } from "@/components/empty-card";
import { settingsStyles, sideInsets } from "@/components/settings/styles";
import { FocusableButton } from "@/components/FocusableButton";
import { LibraryGrid } from "@/components/library-grid";
import { RecordingSchedule } from "@/components/live-tv/recording-schedule";
import { TVFocusHolder } from "@/components/tv-focus-holder";
import { COLORS } from "@/constants/colors";
import { useLibraryFilters } from "@/contexts/LibraryFiltersContext";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useItemLongPress } from "@/hooks/useItemLongPress";
import { useOpenShelfItem } from "@/hooks/useOpenShelfItem";
import { useRecordingSchedule } from "@/hooks/useRecordingSchedule";
import { useUserDataUpdates } from "@/hooks/useUserDataUpdates";
import { t } from "@/services/i18n";
import { fetchFilteredVideos, fetchRecordingFolderIds, fetchRecordings, subscribeRecordingsChange } from "@/services/jellyfinApi";
import { countActiveFilters, EMPTY_FILTERS, type FolderStackEntry, type JellyfinItem } from "@/types/jellyfin";
import { compareItems } from "@/utils/librarySort";
import { logger } from "@/utils/logger";
import { Ionicons } from "@expo/vector-icons";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import type { NativeStackNavigationOptions } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const IS_TV = Platform.isTV;

// A short recording can contain video. Exclude only files Jellyfin reports as empty across every source.
function hasRecordingFile(item: JellyfinItem): boolean {
  return !item.MediaSources?.length || item.MediaSources.some((source) => source.Size !== 0);
}

/**
 * The guide's recordings: what records now, what is set to record and the series rules above the finished recordings.
 * A root route: TV crossfades it, phone pushes it under a native bar.
 */
export default function RecordingsScreen() {
  const router = useRouter();
  const { accent } = useCardPalette();
  const isScreenFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  // "Show in folder" on a recording lands here with the card to mark.
  const { focusId } = useLocalSearchParams<{ focusId?: string }>();
  const openItem = useOpenShelfItem();
  const onItemLongPress = useItemLongPress();
  const [recordings, setRecordings] = useState<{ items: JellyfinItem[]; isLoading: boolean; error: string | null }>({ items: [], isLoading: true, error: null });
  useUserDataUpdates(
    useCallback((patch: (items: JellyfinItem[]) => JellyfinItem[]) => {
      setRecordings((current) => {
        const items = patch(current.items);
        return items === current.items ? current : { ...current, items };
      });
    }, []),
  );
  const [reloadKey, setReloadKey] = useState(0);
  const loadedFilterKey = useRef("");

  // A server can hold several recordings libraries; a filter searches all of them and keys on the first.
  const [folderIds, setFolderIds] = useState<string[]>([]);
  const folderId = folderIds[0] ?? null;
  // reloadKey also re-runs this lookup: a timer write fires the bus below and a first-ever
  // recording creates the folder this screen filters by.
  useEffect(() => {
    let cancelled = false;
    fetchRecordingFolderIds()
      .then((ids) => !cancelled && setFolderIds((current) => (current.join(",") === ids.join(",") ? current : ids)))
      .catch((err) => logger.warn("Recordings folder lookup failed", err, { screen: "Recordings" }));
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);
  useEffect(() => subscribeRecordingsChange(() => setReloadKey((n) => n + 1)), []);
  const { getFilters } = useLibraryFilters();
  const filters = folderId ? getFilters(folderId) : EMPTY_FILTERS;
  const activeFilterCount = countActiveFilters(filters);
  const filterKey = activeFilterCount > 0 ? JSON.stringify(filters) : "";

  // Reloads whenever the screen comes back on top: a recording played or deleted from here changes the list.
  useEffect(() => {
    if (!isScreenFocused) return;
    let cancelled = false;
    // A changed selection shows the loading state; a plain return keeps the list up while it refetches.
    if (loadedFilterKey.current !== filterKey) setRecordings((current) => ({ ...current, isLoading: true }));
    loadedFilterKey.current = filterKey;
    const load =
      filterKey && folderId ? Promise.all(folderIds.map((id) => fetchFilteredVideos(id, filters))).then((pages) => ({ items: pages.flat().sort(compareItems(filters)) })) : fetchRecordings();
    load
      .then(({ items }) => !cancelled && setRecordings({ items: items.filter(hasRecordingFile), isLoading: false, error: null }))
      .catch((err) => {
        logger.warn("Recordings load failed", err, { screen: "Recordings" });
        if (!cancelled) setRecordings((current) => ({ ...current, isLoading: false, error: err instanceof Error ? err.message : String(err) }));
      });
    return () => {
      cancelled = true;
    };
    // filterKey stands in for the filters object, so a same-selection rerender does not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isScreenFocused, reloadKey, filterKey, folderIds]);
  const reload = useCallback(() => setReloadKey((n) => n + 1), []);

  // A flat list of episodes from many series: the card names the series, its badge the episode.
  const recordingCards = useMemo(() => recordings.items.map((item) => (item.SeriesName ? { ...item, Name: item.SeriesName } : item)), [recordings.items]);
  const recordingById = useCallback((card: JellyfinItem) => recordings.items.find((item) => item.Id === card.Id) ?? card, [recordings.items]);
  const handlePress = useCallback((card: JellyfinItem) => openItem(recordingById(card)), [openItem, recordingById]);
  const handleLongPress = useCallback((card: JellyfinItem) => onItemLongPress(recordingById(card)), [onItemLongPress, recordingById]);

  const title = t("liveTv.recordings");
  const crumbs = useMemo<FolderStackEntry[] | undefined>(() => (folderId ? [{ id: folderId, name: title, type: "folder" }] : undefined), [folderId, title]);
  const handleOpenFilters = useCallback(() => {
    if (!folderId) return;
    router.push({ pathname: "/filters", params: { folderId, name: title, libraryId: folderId, libraryName: title, flatOnly: "true" } });
  }, [router, folderId, title]);

  // The schedule above the recordings, and Stop All, only for an account that may manage recordings.
  const schedule = useRecordingSchedule(reloadKey);
  const scheduleShown = !!schedule.error || (schedule.canManage && schedule.entries.length > 0);
  const canStopAll = schedule.canManage && schedule.running.length > 0;
  const { stopping, confirmStopAll } = schedule;

  // Phone: Filters and, while something records, Stop All ride the native bar, as on a folder level. TV draws its own bar in the grid.
  const screenOptions = useMemo<NativeStackNavigationOptions>(
    () =>
      IS_TV || (!folderId && !canStopAll)
        ? {}
        : {
            unstable_headerRightItems: () => [
              ...(folderId
                ? [
                    {
                      type: "custom" as const,
                      element: (
                        <FocusableButton
                          title={activeFilterCount > 0 ? t("filters.titleCount").replace("{count}", String(activeFilterCount)) : t("filters.title")}
                          variant="link"
                          icon={<Ionicons name="funnel-outline" size={18} color={accent} />}
                          onPress={handleOpenFilters}
                          accessibilityLabel={t("filters.title")}
                        />
                      ),
                    },
                  ]
                : []),
              ...(canStopAll
                ? [
                    {
                      type: "button" as const,
                      label: t("liveTv.stopAllRecordings"),
                      icon: { type: "sfSymbol" as const, name: "stop.circle" as const },
                      tintColor: COLORS.DESTRUCTIVE,
                      disabled: stopping,
                      onPress: confirmStopAll,
                    },
                  ]
                : []),
            ],
          },
    [folderId, activeFilterCount, handleOpenFilters, accent, canStopAll, stopping, confirmStopAll],
  );

  const emptyCard = <EmptyCard icon="recording-outline" text={t("liveTv.noRecordings")} note={t("liveTv.noRecordingsHint")} noteIcon="lock-closed-outline" />;
  const scheduleCard = scheduleShown ? (
    <RecordingSchedule
      entries={schedule.entries}
      nowMs={schedule.nowMs}
      onTimerPress={schedule.onTimerPress}
      stopAll={IS_TV && canStopAll ? { disabled: stopping, onPress: confirmStopAll } : null}
      error={schedule.error}
      onRetry={schedule.reload}
    />
  ) : null;

  if (!scheduleShown && !recordings.isLoading && !recordings.error && recordings.items.length === 0 && activeFilterCount === 0) {
    return (
      <View style={styles.container}>
        <Stack.Screen options={screenOptions} />
        <AmbientBackground />
        <View style={[styles.emptyPage, sideInsets(insets)]}>
          <View style={settingsStyles.contentContainer}>{emptyCard}</View>
        </View>
        <TVFocusHolder preferred={isScreenFocused} />
      </View>
    );
  }
  return (
    <>
      <Stack.Screen options={screenOptions} />
      <LibraryGrid
        items={recordingCards}
        recordings
        isLoading={recordings.isLoading}
        isLoadingMore={false}
        hasMoreResults={false}
        error={recordings.error}
        onItemPress={handlePress}
        onItemLongPress={handleLongPress}
        onLoadMore={() => {}}
        onRetry={reload}
        focusItemId={focusId}
        crumbs={crumbs}
        homeAsBack
        onOpenFilters={folderId ? handleOpenFilters : undefined}
        activeFilterCount={activeFilterCount}
        leadContent={scheduleCard}
        emptyContent={activeFilterCount === 0 ? emptyCard : undefined}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  // The card at the content width the Downloads section uses, centred in the page.
  emptyPage: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
});
