import { AmbientBackground } from "@/components/ambient-background";
import { CardZoomPinch } from "@/components/card-zoom-pinch";
import { ContinueWatchingRow, type ResumeItem } from "@/components/continue-watching-row";
import { FocusableButton } from "@/components/FocusableButton";
import { LoadingRow } from "@/components/loading-row";
import { FolderGridItem } from "@/components/folder-grid-item";
import { HomeItemRow } from "@/components/home-item-row";
import { MediaShelf, useShortestShelfHeight } from "@/components/media-shelf";
import { VideoGridItem } from "@/components/video-grid-item";
import { sideInsets } from "@/components/settings/styles";
import { ArtworkSlotShape, GRID, gridEdgePadding, itemSlotShape } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { BACKDROP_HEADING_TEXT } from "@/constants/textStyles";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useHomeSetup } from "@/hooks/useHomeSetup";
import { useItemLongPress } from "@/hooks/useItemLongPress";
import { miniPlayerPadding, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";
import { useIsRecording } from "@/hooks/useRecordingStatus";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { getRecoveryStatus, RecoveryStatus, subscribeRecoveryStatus } from "@/services/connectionRecovery";
import { homeRowSeed, readHomeSnapshot, saveHomeRow, saveHomeViews } from "@/services/homeSnapshot";
import { isFolder, signOut } from "@/services/jellyfinApi";
import { JellyfinItem } from "@/types/jellyfin";
import { type HomeRow, homeRows, rowGate, rowKey } from "@/utils/homeRows";
import { createNearRows, nearRowKeys } from "@/utils/nearRows";
import { cardResumeProgress } from "@/utils/resumeProgress";
import { Ionicons } from "@expo/vector-icons";
import { useIsFocused, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, GestureResponderEvent, Platform, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { t } from "@/services/i18n";

const IS_TV = Platform.isTV;
/** Padding around the centred status block, on top of the side insets. */
const CENTER_PAD = 40;

// TV tab bar is at the top and already inside insets.top; phone bar is ~49px at the bottom.
const TAB_BAR_HEIGHT = IS_TV ? 210 : 49;
/** How long a row waits on the rows above it before drawing without them. */
const HOME_ROW_WAIT_MS = 2500;

/** A gliding shelf's scroll events stop here, so the page never takes the touch from the shelf under the finger. */
export function stopShelfScrollClaim(event: GestureResponderEvent): boolean {
  event.stopPropagation();
  return false;
}
const SHELF_SCROLL_CLAIM = { onScrollShouldSetResponder: stopShelfScrollClaim };

interface HomeShelvesProps {
  /** The user's library views, loaded by the host route (useFolderContents(null)). */
  libraries: JellyfinItem[];
  isLoading: boolean;
  error: string | null;
  /** Re-runs the libraries load from the error state's Retry button. */
  onRetry: () => void;
  /** Press on a Libraries-row card: navigation belongs to the route screen. */
  onLibraryPress: (item: JellyfinItem) => void;
}

/**
 * The Home tab body: horizontal shelves over the static ambient canvas, Tomo's own rows or the
 * account's Jellyfin sections. The top row with cards takes the launch focus; empty shelves collapse.
 * The first commit mounts the rows that fit the screen; a row further down mounts, and reads the
 * server, when it comes within a screen, and stays mounted from then on. Rows paint first from the Home kept on the device.
 */
export function HomeShelves({ libraries: loadedLibraries, isLoading, error, onRetry, onLibraryPress }: HomeShelvesProps) {
  const router = useRouter();
  const palette = useCardPalette();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // iPadOS floats the tab bar at the TOP, below insets.top, so a tablet clears it at the top
  // and reserving a bottom bar leaves a dead band under the last shelf.
  const isTablet = !IS_TV && Math.min(windowWidth, windowHeight) >= GRID.PHONE_WIDE_MIN_WIDTH;

  // Gates the first card's mount-time focus claim: a covered screen must never take the
  // app-wide preferred-focus slot (see library-grid.tsx's isScreenFocused notes).
  const isScreenFocused = useIsFocused();

  // One-shot latch: once focus is inside the screen, the first card's mount-time claim is
  // retired: a claim left standing is re-requested by UIKit on later layout passes and
  // would yank focus back on every reveal (e.g. returning from the player).
  const [focusClaimed, setFocusClaimed] = useState(false);

  // Connection recovery runs in the background after a network-classified load failure;
  // while it is looking for the server the error state shows progress instead of dead-end
  // actions. A recovered connection refreshes the load via the auth-change subscription.
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryStatus>(getRecoveryStatus());
  useEffect(() => subscribeRecoveryStatus(setRecoveryStatus), []);
  const hasErrorActions = !!error && !isLoading && recoveryStatus !== "running";
  const [errorFocusLanded, setErrorFocusLanded] = useState(false);
  if (errorFocusLanded && !hasErrorActions) setErrorFocusLanded(false);
  const handleErrorFocus = useCallback(() => setErrorFocusLanded(true), []);

  // Switching servers from the error state is an explicit choice to leave this server, so no
  // extra confirmation. dismissTo, not navigate (see hooks/useFinishLogin.ts).
  const handleSwitchServer = useCallback(async () => {
    await signOut();
    router.dismissTo("/");
  }, [router]);

  const { homeLayout, homeFavorites } = useUiPreferences();
  const setup = useHomeSetup(homeLayout === "jellyfin");
  const waitingForSetup = homeLayout === "jellyfin" && !setup;

  // The libraries kept on the device stand in until this screen's first answer or failure.
  const [stored] = useState(() => readHomeSnapshot(homeLayout));
  const [librariesAnswered, setLibrariesAnswered] = useState(!isLoading);
  if (!isLoading && !librariesAnswered) setLibrariesAnswered(true);
  const libraries = loadedLibraries.length > 0 || librariesAnswered || !stored ? loadedLibraries : stored.views;
  useEffect(() => {
    if (loadedLibraries.length > 0) saveHomeViews(homeLayout, loadedLibraries);
  }, [homeLayout, loadedLibraries]);

  const rows = useMemo(
    () => homeRows({ layout: homeLayout, favorites: homeFavorites, sections: setup?.sections ?? [], views: libraries, latestExcludes: setup?.latestExcludes ?? [] }),
    [homeLayout, homeFavorites, setup, libraries],
  );
  const keyList = rows.map(rowKey).join("\n");
  const keys = useMemo(() => keyList.split("\n"), [keyList]);

  // Each row's first answer: true with cards, false with none. A stored row starts as it was stored.
  const [settled, setSettled] = useState<Record<string, boolean>>(() => Object.fromEntries(Object.entries(stored?.rows ?? {}).map(([key, cards]) => [key, cards.length > 0])));
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [waitOver, setWaitOver] = useState(false);
  // How many rows from the top stay mounted: down to the lowest one that answered.
  const [reachedRows, setReachedRows] = useState(0);
  const [nearRows] = useState(createNearRows);
  const rowsShown = libraries.length > 0 && !waitingForSetup;
  useEffect(() => {
    if (!rowsShown) return;
    const timer = setTimeout(() => setWaitOver(true), HOME_ROW_WAIT_MS);
    return () => clearTimeout(timer);
  }, [rowsShown]);

  // One pair per row, kept while the row list holds: the cards and the shelves compare them by identity.
  // focus retires the launch claim; phone has no focus engine (the same handler is its press-in path).
  const rowHandlers = useMemo(
    () =>
      new Map(
        keys.map((key, index) => [
          key,
          {
            near: nearRows.row(key),
            settle: (hasCards: boolean) => {
              setSettled((prev) => (prev[key] === hasCards ? prev : { ...prev, [key]: hasCards }));
              setReachedRows((prev) => Math.max(prev, index + 1));
            },
            loaded: (cards: readonly unknown[]) => saveHomeRow(homeLayout, key, cards),
            focus: () => {
              if (!IS_TV) return;
              setFocusClaimed(true);
              setFocusedKey(key);
            },
          },
        ]),
      ),
    [keys, homeLayout, nearRows],
  );
  const gates = useMemo(() => rowGate(keys, { ...settled, libraries: true }, waitOver), [keys, settled, waitOver]);
  const librariesIndex = keys.indexOf("libraries");
  const librariesClaim = gates[librariesIndex]?.claims ?? false;
  const handleLibraryFocus = rowHandlers.get("libraries")?.focus;

  // The shared card menu (View Info / Show In Folder / favorite / watched): every home
  // row carries it; on a library root Show In Folder alerts gracefully (no ancestor path).
  const onItemLongPress = useItemLongPress();

  // A recording in progress marks the Libraries heading and the Live TV card.
  const recording = useIsRecording();
  const recordingShelf = recording && libraries.some((item) => item.CollectionType === "livetv");

  const renderLibrary = useCallback(
    (item: JellyfinItem, index: number, cardHeight: number) => {
      const claimsFocusOnMount = index === 0 && isScreenFocused && !focusClaimed && librariesClaim;
      return isFolder(item) ? (
        <FolderGridItem
          folder={item}
          onPress={onLibraryPress}
          onLongPress={onItemLongPress}
          index={index}
          onItemFocus={handleLibraryFocus}
          hasTVPreferredFocus={claimsFocusOnMount}
          cardHeight={cardHeight}
          fitArtwork
          slotOrientation="landscape"
          recording={recording && item.CollectionType === "livetv"}
        />
      ) : (
        <VideoGridItem
          video={item}
          onPress={onLibraryPress}
          onLongPress={onItemLongPress}
          index={index}
          onItemFocus={handleLibraryFocus}
          hasTVPreferredFocus={claimsFocusOnMount}
          cardHeight={cardHeight}
          fitArtwork
          slotOrientation="landscape"
          progressPercent={cardResumeProgress(item)}
          hideAiring
        />
      );
    },
    [onLibraryPress, onItemLongPress, handleLibraryFocus, isScreenFocused, focusClaimed, librariesClaim, recording],
  );

  const keyExtractor = useCallback((item: JellyfinItem) => item.Id, []);

  // Same mapping the cards render with (square no-art fallback), see itemSlotShape.
  const slotShapeFor = useCallback((item: JellyfinItem): ArtworkSlotShape => itemSlotShape(item.PrimaryImageAspectRatio), []);

  // Edge padding subsumes the safe-area inset so shelves fill the safe area; the shelves
  // derive their card widths from the same formula, keeping every row on one column grid.
  // Bottom clearance: the tab bar is at the BOTTOM only on phone: padding the TV scroll
  // by the bar height creates a phantom band of scrollable space below the last shelf.
  const miniPlayerInset = useMiniPlayerInset();
  const scrollContentStyle = useMemo(
    () => ({
      paddingTop: (IS_TV || isTablet ? 20 : 8) + insets.top,
      paddingBottom: miniPlayerPadding((IS_TV || isTablet ? 40 : TAB_BAR_HEIGHT + 20) + insets.bottom, miniPlayerInset, insets.bottom),
      paddingLeft: gridEdgePadding(insets.left, IS_TV),
      paddingRight: gridEdgePadding(insets.right, IS_TV),
    }),
    [insets.top, insets.bottom, insets.left, insets.right, isTablet, miniPlayerInset],
  );

  // Centred in the safe area, not the screen: iPhone Duo's side column is a right inset.
  const centered = useMemo(() => [styles.centerContainer, sideInsets(insets, CENTER_PAD)], [insets]);
  const status = useMemo(() => {
    if (isLoading || (waitingForSetup && !error)) {
      return (
        <View style={centered}>
          <LoadingRow label={t("library.loadingLibraries")} />
        </View>
      );
    }
    if (error) {
      if (recoveryStatus === "running") {
        return (
          <View style={centered}>
            <LoadingRow label={t("common.lookingForServer")} />
            <Text style={styles.errorText}>{t("common.checkingNetwork")}</Text>
          </View>
        );
      }
      return (
        <View style={centered}>
          <Ionicons name="alert-circle-outline" size={64} color={COLORS.DESTRUCTIVE} />
          <Text style={styles.errorTitle}>{t("common.unableToLoad")}</Text>
          <Text style={styles.errorText}>{error}</Text>

          <View style={styles.buttonGroup}>
            <FocusableButton
              title={t("common.retry")}
              variant="primary"
              onPress={onRetry}
              icon={<Ionicons name="refresh-outline" size={IS_TV ? 24 : 20} color={palette.onAccent} />}
              hasTVPreferredFocus={isScreenFocused && !errorFocusLanded}
              onFocus={handleErrorFocus}
            />
            <FocusableButton
              title={t("common.switchServer")}
              variant="secondary"
              onPress={handleSwitchServer}
              icon={<Ionicons name="swap-horizontal-outline" size={IS_TV ? 24 : 20} color={palette.accent} />}
            />
          </View>
        </View>
      );
    }
    return (
      <View style={centered}>
        <Ionicons name="folder-open-outline" size={64} color={COLORS.TEXT_SECONDARY} />
        <Text style={styles.emptyText}>{t("library.noLibraries")}</Text>
      </View>
    );
  }, [centered, isLoading, waitingForSetup, error, recoveryStatus, onRetry, handleSwitchServer, palette, isScreenFocused, errorFocusLanded, handleErrorFocus]);

  // keys.length anchors nothing at the top, so the launch scroll is not frozen under the bar.
  const heldRow = useMemo(() => {
    const index = keys.indexOf(focusedKey ?? "");
    return { minIndexForVisible: index > 0 ? index : keys.length };
  }, [keys, focusedKey]);

  // The shortest shelf decides the count, so the first commit fills the screen whatever shapes the rows hold.
  const shortestShelf = useShortestShelfHeight();
  const firstRows = Math.max(1, Math.ceil(windowHeight / shortestShelf));

  const handleVisibleRows = useCallback(
    ({ viewableItems }: { viewableItems: readonly { key: string }[] }) => {
      const visible = viewableItems.map((token) => token.key);
      if (visible.length > 0) nearRows.set(nearRowKeys(keys, visible, settled, firstRows));
    },
    [keys, settled, firstRows, nearRows],
  );

  const renderRow = useCallback(
    ({ item: row, index }: { item: HomeRow; index: number }) => {
      const key = keys[index];
      const handlers = rowHandlers.get(key);
      const revealed = gates[index]?.revealed ?? false;
      const claims = (gates[index]?.claims ?? false) && isScreenFocused && !focusClaimed;
      return (
        <View collapsable={false} {...SHELF_SCROLL_CLAIM}>
          {row.kind === "libraries" ? (
            revealed ? (
              <MediaShelf title={t("library.libraries")} dot={recordingShelf} data={libraries} slotShapeFor={slotShapeFor} renderItem={renderLibrary} keyExtractor={keyExtractor} />
            ) : null
          ) : row.kind === "continue" ? (
            <ContinueWatchingRow
              onItemFocus={handlers?.focus}
              mediaTypes={row.mediaTypes}
              nextUp={row.nextUp}
              hidden={!revealed}
              claimsFocus={claims}
              onSettled={handlers?.settle}
              initialItems={homeRowSeed<ResumeItem>(homeLayout, key)}
              onLoaded={handlers?.loaded}
            />
          ) : handlers ? (
            <HomeItemRow
              row={row}
              hidden={!revealed}
              claimsFocus={claims}
              onSettled={handlers.settle}
              onItemFocus={handlers.focus}
              initialItems={homeRowSeed<JellyfinItem>(homeLayout, key)}
              onLoaded={handlers.loaded}
              nearRow={handlers.near}
            />
          ) : null}
        </View>
      );
    },
    [keys, rowHandlers, gates, isScreenFocused, focusClaimed, recordingShelf, libraries, slotShapeFor, renderLibrary, keyExtractor, homeLayout],
  );

  return (
    <View style={styles.container}>
      <AmbientBackground />
      {!rowsShown ? (
        <>
          {libraries.length === 0 && !IS_TV && !isLoading ? (
            <View style={{ paddingTop: scrollContentStyle.paddingTop, paddingLeft: scrollContentStyle.paddingLeft, paddingRight: scrollContentStyle.paddingRight }}>
              <ContinueWatchingRow />
            </View>
          ) : null}
          {status}
        </>
      ) : (
        <CardZoomPinch>
          <FlatList
            data={rows}
            keyExtractor={rowKey}
            renderItem={renderRow}
            initialNumToRender={Math.max(firstRows, reachedRows)}
            maxToRenderPerBatch={2}
            windowSize={3}
            contentContainerStyle={scrollContentStyle}
            contentInsetAdjustmentBehavior="never"
            showsVerticalScrollIndicator={false}
            maintainVisibleContentPosition={heldRow}
            onViewableItemsChanged={handleVisibleRows}
          />
        </CardZoomPinch>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  centerContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: CENTER_PAD,
  },
  errorTitle: {
    marginTop: 16,
    fontSize: 24,
    fontWeight: "700",
    ...BACKDROP_HEADING_TEXT,
    textAlign: "center",
  },
  errorText: {
    marginTop: 18,
    fontSize: 17,
    ...BACKDROP_HEADING_TEXT,
    textAlign: "center",
    lineHeight: 24,
  },
  emptyText: {
    marginTop: 16,
    fontSize: 20,
    ...BACKDROP_HEADING_TEXT,
    textAlign: "center",
  },
  buttonGroup: {
    gap: IS_TV ? 16 : 12,
    marginTop: IS_TV ? 32 : 24,
    width: "100%",
    maxWidth: 400,
    alignItems: "center",
  },
});
