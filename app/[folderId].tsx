import { FocusableButton } from "@/components/FocusableButton";
import { LibraryGrid } from "@/components/library-grid";
import { useLoadingActions } from "@/contexts/LoadingContext";
import { useLibraryFilters } from "@/contexts/LibraryFiltersContext";
import { usePlayQueue } from "@/contexts/PlayQueueContext";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useFolderBackdrop } from "@/hooks/useFolderBackdrop";
import { useFolderContents } from "@/hooks/useFolderContents";
import { useItemLongPress } from "@/hooks/useItemLongPress";
import { setShuffledListing } from "@/services/folderContentsCache";
import { fetchFilteredVideos, isAudioItem, isBook, isFolder, isPhoto } from "@/services/jellyfinApi";
import { countActiveFilters, FolderStackEntry, JellyfinItem, JellyfinVideoItem } from "@/types/jellyfin";
import { LIBRARY_ROOT_TITLE } from "@/constants/app";
import { cleanLabel } from "@/utils/cleanLabel";
import { logger } from "@/utils/logger";
import { bingeFocusId } from "@/utils/resumeProgress";
import { Ionicons } from "@expo/vector-icons";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import type { NativeStackNavigationOptions } from "expo-router";
import React, { useCallback, useMemo, useState } from "react";
import { Platform } from "react-native";
import { t } from "@/services/i18n";

const IS_TV = Platform.isTV;

/** Fisher-Yates shuffle — a fresh random order on every call (does not mutate the input). */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * A single folder level — a real pushed route. On TV the Menu button pops it natively (no menu
 * handlers, per the e136575 lesson). `crumbs` carries the full path for the header; we append to
 * it on push.
 */
function FolderScreen() {
  const router = useRouter();
  const { accent } = useCardPalette();
  const { showGlobalLoader } = useLoadingActions();
  const { buildQueue, buildQueueFromItems } = usePlayQueue();
  const params = useLocalSearchParams<{ folderId: string; name?: string; type?: string; crumbs?: string; focusId?: string }>();

  const folderId = params.folderId;
  const folderName = cleanLabel(params.name);
  const folderType: "folder" | "playlist" = params.type === "playlist" ? "playlist" : "folder";

  const { getFilters } = useLibraryFilters();

  const crumbs = useMemo<FolderStackEntry[]>(() => {
    try {
      return params.crumbs ? (JSON.parse(params.crumbs) as FolderStackEntry[]) : [{ id: folderId, name: folderName, type: folderType }];
    } catch {
      return [{ id: folderId, name: folderName, type: folderType }];
    }
  }, [params.crumbs, folderId, folderName, folderType]);

  // Filters are scoped to the entered library (crumbs[0]), not the current folder, so a selection
  // persists as you browse down into sub-folders. crumbs[0].id equals folderId at the library root.
  const libraryId = crumbs[0]?.id ?? folderId;
  const libraryName = crumbs[0]?.name ?? folderName;
  const filters = getFilters(libraryId);
  const activeFilterCount = countActiveFilters(filters);

  // "Show In Folder" arrives with the item to focus; the first load reads pages until it holds it.
  const focusId = params.focusId;
  const { items, isLoading, isLoadingMore, hasMoreResults, error, loadMore, refresh } = useFolderContents(folderId, folderType, filters, focusId, IS_TV && !focusId, libraryId);
  // TV: a season opens on its binge episode, picked once from the first listing so a later read never moves focus.
  const [bingeId, setBingeId] = useState<string | null>();
  if (IS_TV && !focusId && bingeId === undefined && !isLoading && items.length > 0) setBingeId(bingeFocusId(items) ?? null);

  // The folder's ambient wash, resolved once on open and held for the whole folder.
  const backdropSource = useFolderBackdrop(folderId);

  const handleItemPress = useCallback(
    (item: JellyfinItem) => {
      if (isFolder(item)) {
        const type = item.Type === "Playlist" ? "playlist" : "folder";
        const childCrumb: FolderStackEntry = { id: item.Id, name: item.Name, type, parentId: item.ParentId };
        router.push({
          pathname: "/[folderId]",
          params: { folderId: item.Id, name: item.Name, type, crumbs: JSON.stringify([...crumbs, childCrumb]) },
        });
      } else if (isPhoto(item)) {
        // libraryId carries the filter scope: with a filter on, the viewer must swipe through the
        // filtered set, not the folder the user happens to be standing in.
        if (filters.shuffle) setShuffledListing(folderId, items);
        router.push({ pathname: "/photo-viewer", params: { folderId, photoId: item.Id, libraryId } });
      } else if (isBook(item)) {
        router.push({ pathname: "/book-reader", params: { itemId: item.Id, name: item.Name } });
      } else if (activeFilterCount > 0) {
        // Filtered play: queue the ENTIRE filtered set (not just the loaded grid pages) fetched
        // fresh, so shuffle covers the whole library and re-randomizes on every play. Shuffle loops.
        showGlobalLoader();
        // Audio routes to the native queue player (gapless, background); the
        // tapped item decides for the whole set.
        const playerRoute = isAudioItem(item) ? ("/audio-player" as const) : ("/player" as const);
        const openPlayer = (queue: JellyfinVideoItem[], startId: string) => {
          buildQueueFromItems(queue, folderId, folderName, startId, filters.shuffle);
          router.push({ pathname: playerRoute, params: { videoId: startId, videoName: item.Name, queueMode: "true" } });
        };
        fetchFilteredVideos(folderId, filters)
          .then((all) => {
            // The filtered set carries photos and books too; neither plays.
            const full = all.filter((v) => !isPhoto(v) && !isBook(v));
            if (filters.shuffle) {
              // Fresh random order; move the tapped item to the front so it plays immediately.
              const order = shuffled(full.filter((v) => v.Id !== item.Id));
              const tapped = full.find((v) => v.Id === item.Id);
              openPlayer(tapped ? [tapped, ...order] : order, item.Id);
            } else {
              openPlayer(full, item.Id);
            }
          })
          .catch((err) => {
            // Fall back to the loaded grid items so playback still works if the full fetch fails.
            logger.warn("Full filtered fetch failed; using loaded items", err, { service: "FolderScreen", folderId });
            const loaded = items.filter((i) => !isFolder(i) && !isPhoto(i) && !isBook(i));
            openPlayer(filters.shuffle ? shuffled(loaded) : loaded, item.Id);
          });
      } else {
        // Inside a folder — build a queue of all videos under this folder.
        // Audio items open the native queue player instead (the audio screen
        // waits out the in-flight buildQueue via the manager's isLoading).
        buildQueue(folderId, folderName, item.Id, folderType);
        // Audio presents its native player only after its queue resolves; the loader covers that
        // gap. Video opens straight to the player's own loading canvas.
        if (isAudioItem(item)) showGlobalLoader();
        router.push({ pathname: isAudioItem(item) ? ("/audio-player" as const) : ("/player" as const), params: { videoId: item.Id, videoName: item.Name, queueMode: "true" } });
      }
    },
    [router, crumbs, buildQueue, buildQueueFromItems, items, activeFilterCount, filters, folderId, folderName, folderType, libraryId, showGlobalLoader],
  );

  const handleOpenFilters = useCallback(() => {
    // Options and filter state both key off the library root (libraryId) so they are shared anywhere
    // inside the library. folderId is the fallback key and the phone header's title.
    router.push({ pathname: "/filters", params: { folderId, name: folderName, libraryId, libraryName } });
  }, [router, folderId, folderName, libraryId, libraryName]);

  const openInfoPanel = useItemLongPress(folderId, libraryId);
  const handleItemLongPress = useCallback(
    (item: JellyfinItem) => {
      if (filters.shuffle && isPhoto(item)) setShuffledListing(folderId, items);
      openInfoPanel(item);
    },
    [filters.shuffle, folderId, items, openInfoPanel],
  );

  // Name the back label instead of letting UIKit read it off the previous screen. configureBackItem
  // only consults `prevItem.title` when backTitle is blank (RNSScreenStackHeaderConfig.mm:692), and
  // that title is exactly what a hidden-header screen publishes unreliably (RNS #1864).
  //
  // A server can return an item with no Name, and a blank back title falls straight back into that
  // path. UIKit's own generic mode is the answer there: it draws the localized "Back".
  const backTitle = crumbs.length > 1 ? cleanLabel(crumbs[crumbs.length - 2].name) : LIBRARY_ROOT_TITLE;
  const hasBackTitle = backTitle.trim().length > 0;

  // Phone only, as a custom item: a UIBarButtonItem shows its image or its title, never both, and
  // the count rides in the title (UIBarButtonItemBadge is iOS 26 and up). TV draws its own bar
  // inside the grid and the native header is hidden there, so this never reaches it.
  // Memoised as one object: Stack.Screen keys its own memo on the identity of `options`.
  const screenOptions = useMemo<NativeStackNavigationOptions>(
    () =>
      IS_TV
        ? {}
        : {
            title: folderName,
            headerBackTitle: hasBackTitle ? backTitle : undefined,
            headerBackButtonDisplayMode: hasBackTitle ? undefined : "generic",
            unstable_headerRightItems: () => [
              {
                type: "custom",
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
            ],
          },
    [folderName, backTitle, hasBackTitle, activeFilterCount, handleOpenFilters, accent],
  );

  return (
    <>
      <Stack.Screen options={screenOptions} />
      <LibraryGrid
        items={items}
        isLoading={isLoading}
        isLoadingMore={isLoadingMore}
        hasMoreResults={hasMoreResults}
        error={error}
        onItemPress={handleItemPress}
        onLoadMore={loadMore}
        onRetry={refresh}
        crumbs={crumbs}
        onOpenFilters={handleOpenFilters}
        activeFilterCount={activeFilterCount}
        onItemLongPress={handleItemLongPress}
        focusItemId={focusId ?? bingeId ?? undefined}
        backdropSource={backdropSource}
      />
    </>
  );
}

export default FolderScreen;
