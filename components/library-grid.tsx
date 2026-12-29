import { AmbientBackground } from "@/components/ambient-background";
import { FolderBackdrop } from "@/components/folder-backdrop";
import type { FolderBackdropSource } from "@/hooks/useFolderBackdrop";
import { FocusableButton } from "@/components/FocusableButton";
import { CardZoomPinch } from "@/components/card-zoom-pinch";
import { FolderGridItem } from "@/components/folder-grid-item";
import { LoadingRow } from "@/components/loading-row";
// import { FiltersGhostTitle } from "@/components/filters-ghost-title";
import { FolderLoadingBar } from "@/components/folder-loading-bar";
import { LibraryHeader, type HeaderAction } from "@/components/library-header";
import { sideInsets } from "@/components/settings/styles";
import { GuideChannelCard } from "@/components/live-tv/guide-channel-card";
import { VideoGridItem } from "@/components/video-grid-item";
import {
  FOLDER_PAGE_SIZE,
  GRID,
  gridEdgePadding,
  itemSlotRatio,
  itemSlotShape,
  liveRowHeight,
  slotCardPadding,
  slotRatio,
  slotRowHeights,
  STAND_HEIGHT,
  STAND_ROW_ROOM,
  tvGridColumns,
} from "@/constants/app";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useCardZoom } from "@/hooks/useCardZoom";
import { useLiveFrameViewport } from "@/hooks/useLiveFrameViewport";
import { miniPlayerPadding, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";
import { clearLiveFrameFocus, setLiveFrameFocus } from "@/services/liveFrames";
import { COLORS } from "@/constants/colors";
import { BACKDROP_HEADING_TEXT } from "@/constants/textStyles";
import { getRecoveryStatus, RecoveryStatus, subscribeRecoveryStatus } from "@/services/connectionRecovery";
import { isFolder, signOut } from "@/services/jellyfinApi";
import { FolderStackEntry, JellyfinItem } from "@/types/jellyfin";
import { heldLayout, isBarStrandedAboveRows, isStrandedAboveLastRow, packArtworkRows, packColumnRows, PackedRow } from "@/utils/artworkRows";
import { cleanLabel } from "@/utils/cleanLabel";
import { logger } from "@/utils/logger";
import { cardResumeProgress } from "@/utils/resumeProgress";
import { Ionicons } from "@expo/vector-icons";
import { useIsFocused, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { findNodeHandle, FlatList, LayoutChangeEvent, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View, type ViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { t } from "@/services/i18n";

const IS_TV = Platform.isTV;
const IS_PAD = !IS_TV && Platform.OS === "ios" && Platform.isPad;

/** Row wrapper padding, shared by the style and the row geometry the list scrolls with. */
const ROW_VERTICAL_PADDING = IS_TV ? 24 : 6;
/** Padding around the centred empty, loading and error block, on top of the side insets. */
const CENTER_PAD = 40;

/** TV: what an empty body's button takes so Down from the bar's trailing capsule reaches it and Up returns there. */
export interface GridEmptyFocus {
  ref: (node: ViewInstance | null) => void;
  nextFocusUp?: number;
}

/**
 * Native node handle for TV directional focus (nextFocusUp). findNodeHandle is deprecated under
 * Fabric but is still the only way to target a specific view for nextFocus* in react-native-tvos.
 * Mirrors the helper in app/(tabs)/search.tsx.
 */
function getNativeHandle(node: ViewInstance | null): number | undefined {
  if (!node || !Platform.isTV) return undefined;
  const handle = findNodeHandle(node);
  return handle ?? undefined;
}

// When any grid or Filters button last lost tvOS focus, across every mounted instance. A reveal
// following a recent loss is a pop whose native focus restoration is being watched; a tab-bar
// return has no recent loss, so deliberate tab browsing is never fought (see the reveal watch).
let lastFocusLossAt = 0;
const CARD_PADDING = slotCardPadding(IS_TV);
const rowChannelIds = (row: PackedRow<JellyfinItem>) => row.cards.map((card) => card.item.Id);

interface LibraryGridProps {
  items: JellyfinItem[];
  isLoading: boolean;
  isLoadingMore: boolean;
  hasMoreResults: boolean;
  error: string | null;
  onItemPress: (item: JellyfinItem) => void;
  onLoadMore: () => void;
  /** Folder path for the header, innermost last. */
  crumbs?: FolderStackEntry[];
  /** The header's leading button wears a back chevron instead of the home mark. */
  homeAsBack?: boolean;
  /** Opens the Filters panel. Renders the header Filters button only when provided ("folder" variant). */
  onOpenFilters?: () => void;
  /** Number of active filter selections, shown on the Filters button. */
  activeFilterCount?: number;
  /** Long-press on any card, folder cards included, opens the info panel. */
  onItemLongPress?: (item: JellyfinItem) => void;
  /** Re-runs the load from the error state's Retry button. */
  onRetry?: () => void;
  /**
   * Item to scroll to and focus once it has loaded, instead of the first card — how "Show In
   * Folder" lands the user on the card they came for. Until it turns up (the folder screen
   * pages forward to find it) the first card keeps the focus, so focus is never left nowhere.
   */
  focusItemId?: string;
  /** Space above the first row. Defaults to clearing the tvOS tab bar; a host whose own header already sits below it passes 0. */
  topClearance?: number;
  /** The folder's ambient wash (resolved once on open); layered over the baked ambient background. */
  backdropSource?: FolderBackdropSource | null;
  /** The Live TV recordings list: every video card wears the camera mark. */
  recordings?: boolean;
  /** The channel wall: landscape channel cards wearing their live frames, the rows in view sampled. */
  liveChannels?: boolean;
  /** Channel wall: the sampler runs while true; off, the cards keep the frames they have. */
  liveFramesEnabled?: boolean;
  /** Channel wall: a favorite's heart, worn in the card's badge row. */
  titleIconFor?: (item: JellyfinItem) => keyof typeof Ionicons.glyphMap | undefined;
  /** Channel wall: whether a timer is recording the card's channel (a REC pill). */
  recordingFor?: (item: JellyfinItem) => boolean;
  /** TV: the header's trailing capsule when the grid has no Filters (the wall's Settings). */
  headerAction?: HeaderAction;
  /** TV: a capsule left of headerAction (the wall's favorites filter toggle). */
  headerSecondaryAction?: HeaderAction;
  /** TV: controls leading the bar's right cluster (the wall's Live TV search reveal). A function takes the native node Down from them goes to. */
  headerTrailing?: React.ReactNode | ((nextFocusDown: number | undefined) => React.ReactNode);
  /** The host screen paints the ambient canvas itself (the wall's phone search head sits on it). */
  noAmbient?: boolean;
  /** The loaded-empty body in place of the folder's own, under the same bar (the wall's no-channels state). A function takes the focus wiring for the body's button. */
  emptyContent?: React.ReactNode | ((focus: GridEmptyFocus) => React.ReactNode);
  /** Above the cards, inside the list's header: the Recordings screen's schedule. */
  leadContent?: React.ReactNode;
}

/**
 * Presentational folder grid — the inside of a library, playlist or series (the Home tab's
 * shelf layout is components/home-shelves.tsx). Pure UI: it receives items + callbacks and
 * renders the grid, header, and empty/error states. Navigation and data loading live in the
 * route screens that use it.
 */
export function LibraryGrid({
  items,
  isLoading,
  isLoadingMore,
  hasMoreResults,
  error,
  onItemPress,
  onLoadMore,
  crumbs,
  homeAsBack,
  onOpenFilters,
  activeFilterCount = 0,
  onItemLongPress,
  onRetry,
  focusItemId,
  topClearance: topClearanceProp,
  backdropSource,
  recordings = false,
  liveChannels = false,
  liveFramesEnabled = true,
  titleIconFor,
  recordingFor,
  headerAction,
  headerSecondaryAction,
  headerTrailing,
  noAmbient = false,
  emptyContent,
  leadContent,
}: LibraryGridProps) {
  const router = useRouter();
  const palette = useCardPalette();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  /**
   * Whether this grid's screen is the one on top. Load-bearing on tvOS, because focus here is
   * NOT screen-scoped: both `requestTVFocus` and `hasTVPreferredFocus` end at
   * RCTViewComponentView's `focusSelf`, which writes the single app-wide
   * `rootView.reactPreferredFocusedView` slot and forces a focus update on the whole surface
   * (react-native/React/Fabric/Mounting/ComponentViews/View/RCTViewComponentView.mm:200 and
   * :1118). `updateLayoutMetrics` (:1253) then RE-requests it on every layout pass for as long
   * as the view holds the prop and isn't the current preferred view.
   *
   * "Show In Folder" pushes a whole path at once, so two covered folder screens mount, load and
   * lay out alongside the visible one. Left ungated they keep claiming that global slot for a
   * view UIKit cannot focus, and the resulting focus update lands on whatever else is focusable
   * on screen — the Filters button, which is the only always-mounted focusable outside the
   * virtualized list. So a covered grid claims nothing, and the live value re-arms the claim the
   * moment the screen is revealed.
   */
  const isScreenFocused = useIsFocused();
  // Live mirror for the recovery timers, which fire outside the render that read the value.
  const isScreenFocusedRef = useRef(isScreenFocused);
  useEffect(() => {
    isScreenFocusedRef.current = isScreenFocused;
  }, [isScreenFocused]);

  // Connection recovery runs in the background after a network-classified load
  // failure; while it is looking for the server the error state shows progress
  // instead of dead-end actions. A recovered connection refreshes the load via
  // the auth-change subscription, which clears `error` and leaves this branch.
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryStatus>(getRecoveryStatus());
  useEffect(() => subscribeRecoveryStatus(setRecoveryStatus), []);

  // Switching servers from the error state is an explicit choice to leave this
  // server, so no extra confirmation. Sign-out flips isConnected and the
  // Library root swaps to the connect screen; pop home so a pushed folder
  // route doesn't linger on a dead grid.
  //
  // dismissTo, not navigate: from inside a folder, navigate pushed a duplicate root onto the
  // (library) stack and left the dead folder route underneath it, one Menu press away. Same
  // router behaviour as the login unwind — see hooks/useFinishLogin.ts.
  const handleSwitchServer = useCallback(async () => {
    await signOut();
    router.dismissTo("/");
  }, [router]);

  // Home jump for viewers who don't reach for the Menu key. Folder routes are root-level and cover
  // the tabs, so dismissing the whole folder stack reveals the home shelves underneath — one press,
  // no per-level refocus a back button would force.
  const handleGoHome = useCallback(() => {
    router.dismissAll();
  }, [router]);

  // Handle of the header's Filters button, so pressing Up from a top-row card jumps straight to it
  // (deterministic nextFocusUp, not the fragile geometry/guide redirect). The header sets the node
  // via onFiltersButtonRef once it mounts. Targeting by native handle is the search.tsx pattern,
  // and it is what makes the bar work as a list header: it does not depend on the bar's position,
  // only on the top row being the row that asks for it, which is the row the bar is next to.
  const [filtersButtonHandle, setFiltersButtonHandle] = useState<number | undefined>(undefined);
  // The node itself too: the focus recovery's fallback target when no card is mounted.
  const filtersNodeRef = useRef<ViewInstance | null>(null);
  const handleFiltersButtonRef = useCallback((node: ViewInstance | null) => {
    filtersNodeRef.current = node;
    setFiltersButtonHandle(getNativeHandle(node));
  }, []);
  const [leadingButtonHandle, setLeadingButtonHandle] = useState<number | undefined>(undefined);
  const handleLeadingButtonRef = useCallback((node: ViewInstance | null) => setLeadingButtonHandle(getNativeHandle(node)), []);

  // Native node of the card the post-load focus handoff targets (TV folder variant only): the
  // first card, or `focusItemId`'s card once that item has loaded.
  const focusCellRef = useRef<ViewInstance | null>(null);
  const handleFocusCellRef = useCallback((node: ViewInstance | null) => {
    focusCellRef.current = node;
  }, []);
  // Last card's native node, so the cards stranded above a PARTIAL last row have a Down target.
  // UIKit only moves focus to a candidate intersecting the projection of the focused frame, so a
  // card with empty space beneath it dead-ends; UICollectionView solves this for Apple's own grids,
  // a FlatList has to name the target itself. Same deterministic-handle approach as nextFocusUp.
  const [lastCardHandle, setLastCardHandle] = useState<number | undefined>(undefined);
  const handleLastCellRef = useCallback((node: ViewInstance | null) => setLastCardHandle(getNativeHandle(node)), []);
  // A card can be both the focus target and the last card; each role needs its own node.
  const handleFocusAndLastCellRef = useCallback(
    (node: ViewInstance | null) => {
      focusCellRef.current = node;
      handleLastCellRef(node);
    },
    [handleLastCellRef],
  );
  // One-shot latch: once focus is inside this grid, later renders (favorites re-annotation,
  // pagination, filter changes, foreground refresh, and every screen reveal) must never re-run the
  // handoff or re-raise a card's mount-time claim and yank focus from the viewer. Set by the
  // handoff below, and by any card reporting focus — including the first card's own mount claim.
  //
  // STATE, not a ref: the latch has to reach the cards. A ref flip renders nothing, so the first
  // card kept `hasTVPreferredFocus` set natively long after the handoff, and UIKit re-requests a
  // claim like that on every layout pass once the view stops being the app-wide preferred one
  // (RCTViewComponentView.mm:1253). Coming back from the player is exactly that: the overlay took
  // the preferred slot, and the folder's first card grabbed focus back on the reveal's layout.
  const [handoffDone, setHandoffDone] = useState(false);
  // Whether the invisible focus holder is mounted. Starts true only for a cache-miss folder load
  // on TV; a cache-hit seeds items synchronously, so the first card's mount-time preferred focus
  // handles it and no holder is needed. Released by the latch — EXCEPT for a loaded-empty folder
  // with no Filters button, which never latches and keeps the holder as its only focusable
  // (without one the focus engine bounces to the tab bar and pops the route).
  const [holderArmed, setHolderArmed] = useState(() => IS_TV && isLoading && items.length === 0);
  const isErrorState = !!error && !isLoading && items.length === 0;
  const hasErrorActions = isErrorState && recoveryStatus !== "running";
  const [errorFocusLanded, setErrorFocusLanded] = useState(false);
  if (errorFocusLanded && !hasErrorActions) setErrorFocusLanded(false);
  const handleErrorFocus = useCallback(() => setErrorFocusLanded(true), []);
  // TV: a load out of the error state renders nothing focusable, so the holder returns for it.
  const [wasErrorState, setWasErrorState] = useState(false);
  if (IS_TV && wasErrorState !== isErrorState) {
    setWasErrorState(isErrorState);
    if (wasErrorState && isLoading && items.length === 0) {
      setHandoffDone(false);
      setHolderArmed(true);
    }
  }
  const holderActive = holderArmed && !handoffDone;

  // Which card holds tvOS focus right now (null = none), the last card that ever held it, and
  // whether the header's Filters button holds it. Focus fires before the outgoing card's blur,
  // so a blur only clears the holder when it names the holder itself.
  const focusHolderIdRef = useRef<string | null>(null);
  const lastFocusedIdRef = useRef<string | null>(null);
  const headerFocusedRef = useRef(false);
  // Focus recovery target: the card focus is re-anchored to after being lost involuntarily.
  // Feeds focusTargetId, whose card ref re-fires into focusCellRef one commit later.
  const [recoverToId, setRecoverToId] = useState<string | null>(null);
  // Phone only: the card wearing the focus treatment with no touch on it, the "Show In Folder"
  // target, marked on arrival and dropped the moment the viewer scrolls the grid.
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const clearHighlight = useCallback(() => setHighlightId((current) => (current === null ? current : null)), []);

  // The Menu key is deliberately NOT handled here (no BackHandler, no enableTVMenuKey, no
  // usePreventRemove): the nested Stack pops it natively. Any handler dual-fires with the
  // native delivery (double pop / visible pop-start) — see memories/CLAUDE-lessons-learned.md,
  // the e136575 Menu lesson and its August 2026 confirmations.

  // insets.top ALREADY clears the tvOS top tab bar — measured on an Apple TV 4K: the bar's bottom
  // edge sits at 105pt and the inset is 157pt. Phone takes no manual vertical inset at all: its
  // navigation bar is native and transparent, so UIKit's adjusted content inset clears both it and
  // the tab bar (contentInsetAdjustmentBehavior below). Left/right insets keep the grid clear of
  // the notch in landscape on both.
  //
  // TV bottom clearance is a design gap, never the tab bar height: the tab bar is at the TOP
  // there, and padding the list by 210px created a phantom band of scrollable space below the last
  // row, which the focus engine then scrolled to reveal.
  const topClearance = topClearanceProp ?? (IS_TV ? 40 + insets.top : IS_PAD ? 28 : 16);
  const miniPlayerInset = useMiniPlayerInset();
  const bottomClearance = IS_TV ? 40 + insets.bottom : miniPlayerPadding(20, miniPlayerInset);
  // Edge padding subsumes the safe-area inset instead of stacking on top of it, so cards fill the
  // safe area (see gridEdgePadding). The home shelves derive their card widths the same way,
  // which is what keeps every screen on identical column boundaries.
  const edgeLeft = gridEdgePadding(insets.left, IS_TV);
  const edgeRight = gridEdgePadding(insets.right, IS_TV);

  // Mixed-shape JUSTIFIED rows, same card system as the home shelves: each card sized by its
  // artwork's snapped shape (posters taller than wide thumbs), each full row scaled uniformly
  // to exactly fill the width (no trailing gap). The FlatList virtualizes ROWS — its index
  // space is rows from here on.
  const zoom = useCardZoom();
  const rowHeights = useMemo(() => slotRowHeights(windowWidth, windowHeight, insets.left, insets.right, IS_TV, "grid", zoom), [windowWidth, windowHeight, insets.left, insets.right, zoom]);
  // TV folders mixing posters with wide cards on their first page sit on fixed columns: a wide card spans two, its art cropped to fill.
  const mixedShapes = useMemo(() => {
    if (!IS_TV || liveChannels) return false;
    const shapes = new Set(items.slice(0, FOLDER_PAGE_SIZE).map((item) => (item.Type === "Episode" ? "landscape" : itemSlotShape(item.PrimaryImageAspectRatio))));
    return shapes.has("portrait") && shapes.size > 1;
  }, [items, liveChannels]);
  const [heldColumnGrid, setHeldColumnGrid] = useState<boolean | null>(null);
  const nextColumnGrid = heldLayout(heldColumnGrid, items.length, mixedShapes);
  if (nextColumnGrid !== heldColumnGrid) setHeldColumnGrid(nextColumnGrid);
  const columnGrid = nextColumnGrid ?? false;
  const packedRows = useMemo(
    () =>
      columnGrid
        ? packColumnRows(
            items,
            windowWidth - edgeLeft - edgeRight,
            tvGridColumns(zoom),
            (item) => (item.Type === "Episode" || itemSlotShape(item.PrimaryImageAspectRatio) === "landscape" ? 2 : 1),
            GRID.PORTRAIT_RATIO,
            CARD_PADDING,
          )
        : packArtworkRows(
            items,
            windowWidth - edgeLeft - edgeRight,
            // itemSlotShape is the same mapping the cards render with (see cardSlotRatio) — the
            // packer and the cards MUST agree or justified rows misalign around no-art items.
            // A channel card is 16:9 whatever its logo's shape: its live frame is.
            (item) => {
              if (liveChannels) return { ratio: GRID.LIVE_RATIO, height: liveRowHeight(rowHeights.landscape, CARD_PADDING) };
              // An episode card is landscape whatever its still's shape: a portrait still is a
              // scraper anomaly, and honoring it shrinks the card below legibility on phones.
              if (item.Type === "Episode") return { ratio: slotRatio("landscape"), height: rowHeights.landscape };
              const shape = itemSlotShape(item.PrimaryImageAspectRatio);
              return { ratio: itemSlotRatio(item.PrimaryImageAspectRatio), height: rowHeights[shape] };
            },
            CARD_PADDING,
          ),
    [items, windowWidth, edgeLeft, edgeRight, rowHeights, liveChannels, columnGrid, zoom],
  );
  const { viewabilityPairs, visibleChannelIds } = useLiveFrameViewport("wall", liveChannels && liveFramesEnabled, packedRows, rowChannelIds);
  const lastRowWidth = packedRows.length > 0 ? packedRows[packedRows.length - 1].width : 0;
  // Global item index of each row's first card (drives image-priority for the first cards).
  const rowStartIndices = useMemo(() => {
    const starts: number[] = [];
    let acc = 0;
    for (const row of packedRows) {
      starts.push(acc);
      acc += row.cards.length;
    }
    return starts;
  }, [packedRows]);

  // Where the focus handoff points: the recovery target when one is set (see recoverFocus), else
  // the "Show In Folder" target once it has loaded, else the first card — the behaviour every
  // screen but "Show In Folder" gets. Recovery wins: it is set after the one-shot walk consumed
  // focusItemId, and it names the card the viewer was actually on.
  const focusTargetId = useMemo(() => {
    if (recoverToId && items.some((item) => item.Id === recoverToId)) return recoverToId;
    return focusItemId && items.some((item) => item.Id === focusItemId) ? focusItemId : items[0]?.Id;
  }, [recoverToId, focusItemId, items]);
  // The row holding focusItemId, for scrollToIndex. -1 while its page hasn't loaded.
  const targetRowIndex = useMemo(() => (focusItemId ? packedRows.findIndex((row) => row.cards.some((card) => card.item.Id === focusItemId)) : -1), [focusItemId, packedRows]);

  const isFolderLoading = isLoading && items.length === 0;
  // TV renders the breadcrumb bar as the list's own header, ahead of row 0. The list takes
  // getItemLayout offsets as given, so the bar's measured height has to ride in them.
  const hasFolderHeader = IS_TV && !isFolderLoading;
  // The lead content above the cards rides in the same measured header, on every platform.
  const hasListHeader = (hasFolderHeader || !!leadContent) && !isFolderLoading;
  const [headerHeight, setHeaderHeight] = useState<number | null>(null);
  const handleHeaderLayout = useCallback((event: LayoutChangeEvent) => setHeaderHeight(event.nativeEvent.layout.height), []);
  const headerLength = hasListHeader ? (headerHeight ?? 0) : 0;

  // Exact row geometry, off the same pack math the cards render with: cardHeight is the row's
  // unified OUTER card height (container padding included) and every label rides an absolutely
  // positioned overlay, so a row occupies exactly that plus its wrapper padding. The first
  // offset carries the content container's own top padding and the header, which sit ahead of
  // every row.
  // TV channel wall: shorter 16:9 rows, so three rows sit with room under them and the fourth stays off screen.
  const rowPadding = IS_TV && liveChannels ? 16 : ROW_VERTICAL_PADDING;
  // Every card's base sits under it inside the card's own frame; a media card's overhangs on TV, so its row keeps STAND_ROW_ROOM.
  const standHeight = (liveChannels ? STAND_HEIGHT : STAND_ROW_ROOM) * zoom;
  const rowLayout = useMemo(() => {
    const lengths: number[] = [];
    const offsets: number[] = [];
    let offset = topClearance + headerLength;
    for (const row of packedRows) {
      const length = (row.cards[0]?.cardHeight ?? 0) + standHeight + 2 * rowPadding;
      lengths.push(length);
      offsets.push(offset);
      offset += length;
    }
    return { lengths, offsets };
  }, [packedRows, topClearance, headerLength, rowPadding, standHeight]);
  const contentLength = (rowLayout.offsets[rowLayout.offsets.length - 1] ?? 0) + (rowLayout.lengths[rowLayout.lengths.length - 1] ?? 0) + bottomClearance;

  const getItemLayout = useCallback(
    (_data: ArrayLike<PackedRow<JellyfinItem>> | null | undefined, index: number) => ({
      length: rowLayout.lengths[index] ?? 0,
      offset: rowLayout.offsets[index] ?? 0,
      index,
    }),
    [rowLayout],
  );

  // On TV a folder opens at the offset the Filters bar sits at: the bar is this list's header, so
  // the padding is the list's own and it scrolls away with the first row.
  const folderGridContentStyle = useMemo(
    () => ({
      ...styles.gridContent,
      paddingTop: topClearance,
      paddingBottom: bottomClearance,
      paddingLeft: edgeLeft,
      paddingRight: edgeRight,
    }),
    [topClearance, bottomClearance, edgeLeft, edgeRight],
  );

  // The same insets for the empty state, which has no list to carry them.
  const folderHeaderInFlowStyle = useMemo(
    () => ({
      paddingTop: topClearance,
      paddingLeft: edgeLeft,
      paddingRight: edgeRight,
    }),
    [topClearance, edgeLeft, edgeRight],
  );

  // TV only: the latch exists to retire mount-time focus claims, which phone doesn't have.
  // On phone this same handler is the press-in path, where a state flip would re-render the
  // grid under the finger of a press that is about to navigate.
  const handleItemFocus = useCallback(
    (item: JellyfinItem) => {
      if (!IS_TV) return;
      focusHolderIdRef.current = item.Id;
      lastFocusedIdRef.current = item.Id;
      setHandoffDone(true);
      // A channel card focused past the dwell is promoted, as in the guide's column.
      if (liveChannels) setLiveFrameFocus(item.Id);
    },
    [liveChannels],
  );

  // TV only, like the latch above: holder bookkeeping for the focus recovery. The loss timestamp
  // is what tells a watched pop-reveal apart from a deliberate tab-bar return.
  const handleItemBlur = useCallback(
    (item: JellyfinItem) => {
      if (!IS_TV) return;
      if (focusHolderIdRef.current === item.Id) focusHolderIdRef.current = null;
      lastFocusLossAt = Date.now();
      if (liveChannels) clearLiveFrameFocus(item.Id);
    },
    [liveChannels],
  );

  const handleFiltersFocusChange = useCallback((focused: boolean) => {
    if (!IS_TV) return;
    headerFocusedRef.current = focused;
    if (!focused) lastFocusLossAt = Date.now();
  }, []);

  // Focus the handoff target on the tvOS focus engine's own terms. Split out because the same
  // call serves the initial handoff, the later "Show In Folder" arrival, and the focus recovery.
  // Reports whether the request could be MADE (the target card is only mounted once
  // virtualization has rendered its row) — not that focus landed; UIKit resolves the request on
  // its own schedule. A caller that unmounts the focus holder on a no-op would leave focus
  // nowhere — the exact failure the two-phase handoff below exists to prevent.
  const focusTargetCard = useCallback(() => {
    const tvNode = focusCellRef.current as unknown as { requestTVFocus?: () => void } | null;
    if (!tvNode?.requestTVFocus) return false;
    tvNode.requestTVFocus();
    return true;
  }, []);

  // Every deferred scroll/focus step, so popping the route mid-walk can't fire one into a dead list.
  const focusTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const schedule = useCallback((fn: () => void, ms: number) => {
    focusTimersRef.current.push(setTimeout(fn, ms));
  }, []);
  useEffect(() => () => focusTimersRef.current.forEach(clearTimeout), []);

  /**
   * Re-anchor focus inside this screen after it was lost involuntarily — the focused card's
   * native view was destroyed (a changed listing re-keys packed rows and remounts their cards),
   * or a pop-reveal's native focus restoration failed because the remembered view is gone. UIKit
   * pops the stack on Menu only while focus sits inside the top screen; focus fallen to the tab
   * bar turns the back key into tab-bar navigation instead. Guarded so it can never yank focus:
   * a no-op whenever anything in this screen (card or Filters button) already holds it.
   */
  const recoverFocus = useCallback(() => {
    if (!IS_TV || !isScreenFocusedRef.current) return;
    if (focusHolderIdRef.current !== null || headerFocusedRef.current) return;
    logger.debug("Focus recovery firing", { component: "LibraryGrid", target: lastFocusedIdRef.current });
    if (lastFocusedIdRef.current) setRecoverToId(lastFocusedIdRef.current);
    // One commit later the recovery target owns focusCellRef (the target ref re-fires when
    // focusTargetId changes); a grid with no mounted cards falls back to the Filters button.
    schedule(() => {
      if (!isScreenFocusedRef.current || focusHolderIdRef.current !== null || headerFocusedRef.current) return;
      if (focusTargetCard()) return;
      logger.debug("Focus recovery fell back to the Filters button", { component: "LibraryGrid" });
      const filtersNode = filtersNodeRef.current as unknown as { requestTVFocus?: () => void } | null;
      filtersNode?.requestTVFocus?.();
    }, 60);
  }, [focusTargetCard, schedule]);

  // A card that unmounts while focused died under the viewer. The recovery runs after the
  // remounted card's commit; a popping screen never fires it — the grid's own unmount clears
  // every scheduled timer above.
  const handleFocusedCardGone = useCallback(() => {
    if (!IS_TV) return;
    schedule(recoverFocus, 120);
  }, [recoverFocus, schedule]);

  // Reveal watch: a pop's focus restoration fails when the remembered view is gone, and focus
  // falls to the tab bar with nothing here regaining it. Armed only when the reveal follows a
  // recent in-app focus loss (a pop under restoration); a tab-bar return has none, so deliberate
  // tab browsing keeps the tab bar's focus untouched.
  useEffect(() => {
    if (!IS_TV || !isScreenFocused || !handoffDone) return;
    if (Date.now() - lastFocusLossAt > 2000) return;
    schedule(recoverFocus, 500);
  }, [isScreenFocused, handoffDone, recoverFocus, schedule]);

  const renderRow = useCallback(
    ({ item: row, index: rowIndex }: { item: PackedRow<JellyfinItem>; index: number }) => {
      // Top row only: pressing Up jumps to the Filters button. Lower rows keep normal up traversal.
      const nextFocusUpForRow = rowIndex === 0 ? filtersButtonHandle : undefined;
      const isSecondToLastRow = rowIndex === packedRows.length - 2;
      const isLastRow = rowIndex === packedRows.length - 1;
      const rowStart = rowStartIndices[rowIndex] ?? 0;
      return (
        <View style={[styles.rowWrapper, { paddingVertical: rowPadding }]}>
          {row.cards.map((card, cardIndex) => {
            const item = card.item;
            // Down out of a ragged last row: a card in the row above starting past the last
            // row's right edge has no candidate beneath it (UIKit needs frame overlap), so it
            // names the final card as its Down target.
            const nextFocusDown = isSecondToLastRow && isStrandedAboveLastRow(card, lastRowWidth) ? lastCardHandle : undefined;
            // Mount-time focus claim. Gated on the live screen focus so a covered screen never
            // takes the global slot, and dropped the moment the latch is set: a claim left
            // standing is re-requested by UIKit on later layout passes, and a false→true flip
            // re-requests it too, either of which yanks focus off the card the viewer left it on.
            const isFocusTarget = item.Id === focusTargetId;
            const isHighlighted = item.Id === highlightId;
            const claimsFocusOnMount = isFocusTarget && isScreenFocused && !handoffDone;
            const isLastCard = isLastRow && cardIndex === row.cards.length - 1;
            // Stable callback refs — not in the deps, so they don't re-render memoized cards
            // (refs aren't props to arePropsEqual). Only the handoff target and the last card
            // get one; a card that is both takes the composed ref.
            const cardRef = !IS_TV ? undefined : isFocusTarget && isLastCard ? handleFocusAndLastCellRef : isFocusTarget ? handleFocusCellRef : isLastCard ? handleLastCellRef : undefined;
            if (isFolder(item)) {
              return (
                <FolderGridItem
                  key={item.Id}
                  ref={cardRef}
                  folder={item}
                  onPress={onItemPress}
                  onLongPress={onItemLongPress}
                  index={rowStart + cardIndex}
                  onItemFocus={handleItemFocus}
                  onItemBlur={handleItemBlur}
                  onFocusedGone={handleFocusedCardGone}
                  hasTVPreferredFocus={claimsFocusOnMount}
                  highlighted={isHighlighted}
                  nextFocusUp={nextFocusUpForRow}
                  nextFocusDown={nextFocusDown}
                  cardWidth={columnGrid ? card.width : undefined}
                  cardHeight={card.cardHeight}
                  fitArtwork
                />
              );
            }
            if (liveChannels) {
              return (
                <GuideChannelCard
                  key={item.Id}
                  ref={cardRef}
                  channel={item}
                  onPress={onItemPress}
                  onLongPress={onItemLongPress}
                  index={rowStart + cardIndex}
                  onItemFocus={handleItemFocus}
                  onItemBlur={handleItemBlur}
                  onFocusedGone={handleFocusedCardGone}
                  hasTVPreferredFocus={claimsFocusOnMount}
                  highlighted={isHighlighted}
                  nextFocusUp={nextFocusUpForRow}
                  nextFocusDown={nextFocusDown}
                  cardHeight={card.cardHeight}
                  titleIcon={titleIconFor?.(item)}
                  hideAiring
                  stand
                  recording={recordingFor?.(item)}
                  playsClipInView
                  inView={visibleChannelIds.has(item.Id)}
                />
              );
            }
            return (
              <VideoGridItem
                key={item.Id}
                ref={cardRef}
                video={item}
                onPress={onItemPress}
                onLongPress={onItemLongPress}
                index={rowStart + cardIndex}
                onItemFocus={handleItemFocus}
                onItemBlur={handleItemBlur}
                onFocusedGone={handleFocusedCardGone}
                hasTVPreferredFocus={claimsFocusOnMount}
                highlighted={isHighlighted}
                nextFocusUp={nextFocusUpForRow}
                nextFocusDown={nextFocusDown}
                cardWidth={columnGrid ? card.width : undefined}
                cardHeight={card.cardHeight}
                // Episodes take the uniform landscape slot the packer allocated them above.
                fitArtwork={item.Type !== "Episode"}
                slotOrientation="landscape"
                progressPercent={cardResumeProgress(item)}
                titleIcon={recordings ? "videocam-outline" : undefined}
              />
            );
          })}
        </View>
      );
    },
    [
      onItemPress,
      handleItemFocus,
      handleItemBlur,
      handleFocusedCardGone,
      onItemLongPress,
      filtersButtonHandle,
      lastCardHandle,
      packedRows.length,
      rowStartIndices,
      lastRowWidth,
      focusTargetId,
      highlightId,
      isScreenFocused,
      handoffDone,
      handleFocusCellRef,
      handleLastCellRef,
      handleFocusAndLastCellRef,
      recordings,
      liveChannels,
      columnGrid,
      visibleChannelIds,
      titleIconFor,
      recordingFor,
      rowPadding,
    ],
  );

  const renderFooter = useCallback(() => {
    if (!isLoadingMore) return null;
    return (
      <View style={styles.footerLoading}>
        <LoadingRow label={t("library.loadingMore")} />
      </View>
    );
  }, [isLoadingMore]);

  const handleLoadMore = useCallback(() => {
    if (hasMoreResults && !isLoadingMore && !isLoading) {
      onLoadMore();
    }
  }, [hasMoreResults, isLoadingMore, isLoading, onLoadMore]);

  // Initial folder load: content isn't known yet, so neither the Filters CTA nor the cards exist.
  const listRef = useRef<FlatList<PackedRow<JellyfinItem>> | null>(null);

  // Backstop only: rowLayout gives the list every row's offset, so a scrollToIndex reaches an
  // unrendered row in one exact jump. This is what used to run instead: a guessed offset, then
  // a second scroll 120ms later, which is the two-stage lurch the viewer saw on arrival.
  const scrollFailuresRef = useRef(0);
  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      if (scrollFailuresRef.current >= 3) return;
      scrollFailuresRef.current += 1;
      listRef.current?.scrollToOffset({ offset: rowLayout.offsets[info.index] ?? info.averageItemLength * info.index, animated: false });
      schedule(() => listRef.current?.scrollToIndex({ index: info.index, animated: false, viewPosition: 0.5 }), 120);
    },
    [schedule, rowLayout],
  );

  // A viewer who has already started scrolling owns the viewport. The reveal still highlights its
  // card, but nothing drags the list out from under them.
  const userScrolledRef = useRef(false);
  const handleScrollBeginDrag = useCallback(() => {
    userScrolledRef.current = true;
    clearHighlight();
  }, [clearHighlight]);

  // "Show In Folder" target. One-shot per id: after this the user owns the focus, and later renders
  // (pagination, favorites re-annotation, a foreground refresh) must never yank it back.
  // The list's data IS rows, so targetRowIndex feeds scrollToIndex directly.
  const focusedTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusItemId || targetRowIndex < 0 || focusedTargetRef.current === focusItemId) return;
    if (IS_TV && !isScreenFocused) return; // covered screen — see isScreenFocused
    // Scrolling before the header has measured lands the row short by its height.
    if (hasListHeader && headerHeight === null) return;
    focusedTargetRef.current = focusItemId;
    scrollFailuresRef.current = 0;
    // Phone: the list rests under the transparent bar at a negative offset, and scrollToIndex floors
    // at 0. A folder that fits the screen, or a row that centres at or above the top, keeps the
    // resting offset: scrolled to 0 the first row sits under the bar with no way back.
    const rowOffset = rowLayout.offsets[targetRowIndex] ?? 0;
    const rowLength = rowLayout.lengths[targetRowIndex] ?? 0;
    const restsAtTop = !IS_TV && (contentLength <= windowHeight || rowOffset - 0.5 * (windowHeight - rowLength) <= 0);
    if (!userScrolledRef.current && !restsAtTop) listRef.current?.scrollToIndex({ index: targetRowIndex, animated: false, viewPosition: 0.5 });
    if (!IS_TV) {
      // Phone has no focus engine to land on the card, so the scroll carries a highlight instead.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHighlightId(focusItemId);
      return;
    }
    // The card mounts only once that scroll pulls its row into the render window, so poll for the
    // ref instead of assuming it is already attached.
    let attempts = 0;
    const tryFocus = () => {
      if (focusCellRef.current) {
        focusTargetCard();
        return;
      }
      if (++attempts >= 6) return;
      schedule(tryFocus, 100);
    };
    schedule(tryFocus, 60);
  }, [focusItemId, targetRowIndex, isScreenFocused, focusTargetCard, schedule, hasListHeader, headerHeight, rowLayout, contentLength, windowHeight]);

  // Two-phase focus handoff. Removing the FOCUSED holder in the SAME commit that first mounts the
  // grid made the focus engine race the native layout of 15 fresh cells; when it lost, focus sat
  // nowhere until some unrelated later event (header onLayout, filtersButtonHandle update,
  // favorites re-annotation) happened to trigger another focus pass — the "content shown, focus
  // arrives much later" bug. Instead the holder SURVIVES that commit (it's invisible and already
  // holds focus, so nothing is racy), and this post-commit effect — by which point Fabric has
  // mounted and laid out the cells — explicitly hands focus to the first card, then unmounts the
  // holder (now a non-focused view, whose removal UIKit ignores).
  //
  // Gated on isScreenFocused (see above): a covered screen must not hand focus to its own card,
  // and the gate doubles as the trigger that runs the handoff when a pushed path is walked back
  // down to — a screen that has never held focus hands it to its first card the moment it is on
  // top. A screen that HAS held focus is latched and skips this: the effect re-runs on every
  // reveal, and coming back from the player is a reveal, where the card the viewer left must keep
  // the focus UIKit just restored to it.
  useEffect(() => {
    if (!IS_TV || handoffDone || isLoading || !isScreenFocused) return;
    if (items.length > 0) {
      // Only latch once focus has actually landed: the target card may not be mounted yet, and
      // unmounting a FOCUSED holder without a destination is the original bug.
      if (!focusTargetCard()) return;
      // Deliberate second phase: the holder must unmount one commit AFTER the grid mounts (post
      // native layout), which is exactly a synchronous setState in this effect. The same commit
      // drops the first card's mount-time claim.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHandoffDone(true);
    } else if (onOpenFilters || headerAction || error) {
      // Loaded-empty with a Filters button, or error state with the Configure button: removing
      // the FOCUSED holder triggers UIKit's automatic focus update, which resolves to that
      // button's mount-time hasTVPreferredFocus.
      setHandoffDone(true);
    }
    // else: loaded-empty with no Filters button — the holder stays as the permanent anchor.
  }, [isLoading, items.length, onOpenFilters, headerAction, error, isScreenFocused, handoffDone, focusTargetCard]);

  // On tvOS the focus engine must always have a target, and the outer trapFocusUp keeps it on the
  // screen. During the initial folder load nothing focusable is rendered — the header (and its
  // focusable Filters CTA) waits for the content, because an early Filters button would claim
  // focus before the first card exists and keep it. The invisible holder anchors focus through
  // that window and through the commit that mounts the grid; the handoff effect above then moves
  // focus onto the first card and dismisses it. Rendered as a stable sibling of {inner} (NOT
  // inside renderEmpty) so the loading→loaded branch switch never remounts it — a remount would
  // re-fire its hasTVPreferredFocus and race the cards. Root never bounces (bottom of the stack),
  // so it gets no holder.
  //
  // It stays MOUNTED on a covered screen (it is the anchor for when that screen is revealed) but
  // only CLAIMS focus while the screen is on top — an unfocusable claim on the app-wide slot is
  // what pushed focus onto the visible screen's Filters button. See isScreenFocused.
  const focusHolder = useMemo(
    () =>
      IS_TV && holderActive ? (
        <Pressable isTVSelectable hasTVPreferredFocus={isScreenFocused} onPress={() => {}} style={styles.focusHolder} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
      ) : null,
    [holderActive, isScreenFocused],
  );

  // Centred in the safe area, not the screen: iPhone Duo's side column is a right inset.
  const centered = useMemo(() => [styles.centerContainer, sideInsets(insets, CENTER_PAD)], [insets]);
  const renderEmpty = useCallback(() => {
    if (isLoading) {
      // No spinner — the FolderLoadingBar at the bottom is the progress indicator; a faded
      // hourglass anchors the center of the screen so eyes landing there see a wait, not a void.
      return (
        <View style={centered} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Ionicons name="hourglass-outline" size={64} color={COLORS.TEXT_SECONDARY} style={styles.loadingGlyph} />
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
            {onRetry ? (
              <FocusableButton
                ref={handleLastCellRef}
                nextFocusUp={leadingButtonHandle}
                title={t("common.retry")}
                variant="primary"
                onPress={onRetry}
                icon={<Ionicons name="refresh-outline" size={Platform.isTV ? 24 : 20} color={palette.onAccent} />}
                hasTVPreferredFocus={isScreenFocused && !errorFocusLanded}
                onFocus={handleErrorFocus}
              />
            ) : null}
            <FocusableButton
              ref={onRetry ? undefined : handleLastCellRef}
              nextFocusUp={onRetry ? undefined : leadingButtonHandle}
              title={t("common.switchServer")}
              variant="secondary"
              onPress={handleSwitchServer}
              icon={<Ionicons name="swap-horizontal-outline" size={Platform.isTV ? 24 : 20} color={palette.accent} />}
              hasTVPreferredFocus={!onRetry && isScreenFocused && !errorFocusLanded}
              onFocus={handleErrorFocus}
            />
          </View>
        </View>
      );
    }

    if (emptyContent) return <View style={centered}>{typeof emptyContent === "function" ? emptyContent({ ref: handleLastCellRef, nextFocusUp: filtersButtonHandle }) : emptyContent}</View>;
    return (
      <View style={centered}>
        <Ionicons name="folder-open-outline" size={64} color={COLORS.TEXT_SECONDARY} />
        <Text style={styles.emptyText}>{activeFilterCount > 0 ? t("library.emptyNoMatch") : t("library.emptyFolder")}</Text>
      </View>
    );
  }, [
    centered,
    isLoading,
    error,
    activeFilterCount,
    recoveryStatus,
    onRetry,
    handleSwitchServer,
    emptyContent,
    palette,
    handleLastCellRef,
    filtersButtonHandle,
    leadingButtonHandle,
    isScreenFocused,
    errorFocusLanded,
    handleErrorFocus,
  ]);

  // TV only: the breadcrumb bar with the Filters suffix action. Phone gets the screen's native
  // navigation bar instead (app/(tabs)/(library)/[folderId].tsx). Rendered in the loaded-empty
  // branch too: a filter selection that matches nothing must still leave a way back into the panel.
  // The bar waits for the folder content (hidden while isFolderLoading) because rendering it early
  // would flicker when the CTA lands and let Filters claim focus before the first card exists.
  const barNextFocusDown = (items.length === 0 || isBarStrandedAboveRows(packedRows.length)) && !leadContent ? lastCardHandle : undefined;
  const folderHeader = hasListHeader ? (
    <View onLayout={handleHeaderLayout}>
      {hasFolderHeader ? (
        <LibraryHeader
          stack={crumbs ?? []}
          onGoHome={handleGoHome}
          homeAsBack={homeAsBack}
          onOpenFilters={isErrorState && activeFilterCount === 0 ? undefined : onOpenFilters}
          action={isErrorState ? undefined : headerAction}
          secondaryAction={isErrorState ? undefined : headerSecondaryAction}
          trailing={isErrorState ? undefined : typeof headerTrailing === "function" ? headerTrailing(barNextFocusDown) : headerTrailing}
          activeFilterCount={activeFilterCount}
          onFiltersButtonRef={handleFiltersButtonRef}
          onFiltersFocusChange={handleFiltersFocusChange}
          filtersNextFocusDown={barNextFocusDown}
          // Loaded-empty only (the bar doesn't render while loading): keeps focus on a visible
          // control when there is no card to take it. Never from a covered screen: that claim is
          // app-wide, not screen-local (see isScreenFocused).
          filtersButtonHasPreferredFocus={items.length === 0 && isScreenFocused && !isErrorState}
          onLeadingButtonRef={handleLeadingButtonRef}
          leadingNextFocusDown={hasErrorActions ? barNextFocusDown : undefined}
          leadingHasPreferredFocus={isErrorState && !hasErrorActions && isScreenFocused}
        />
      ) : null}
      {leadContent}
    </View>
  ) : undefined;

  const grid = (
    <CardZoomPinch>
      <FlatList
        ref={listRef}
        testID="library-list"
        data={packedRows}
        renderItem={renderRow}
        keyExtractor={(row) => row.cards[0].item.Id}
        contentContainerStyle={folderGridContentStyle}
        ListHeaderComponent={folderHeader}
        showsVerticalScrollIndicator={false}
        updateCellsBatchingPeriod={50}
        // List items are packed ROWS of ~3-4 cards, so the render counts are rows.
        initialNumToRender={Platform.isTV ? 8 : 6}
        maxToRenderPerBatch={Platform.isTV ? 8 : 6}
        windowSize={5}
        // Phone: UIKit owns the vertical insets, because the transparent native header means the
        // screen extends under it. TV pads by hand, its bar is this list's own header.
        contentInsetAdjustmentBehavior={IS_TV ? "never" : "automatic"}
        // Phone: detach off-screen cells so a long-scrolled grid doesn't unmount hundreds of
        // native views in one commit on pop (same setting as the search results list).
        // TV must keep everything mounted: the focus engine needs live cells to traverse.
        removeClippedSubviews={!IS_TV}
        onEndReached={handleLoadMore}
        onEndReachedThreshold={0.5}
        getItemLayout={getItemLayout}
        // Known at mount whenever the target's page is already in hand (a cached folder, or a
        // remount): the list opens ON the card instead of painting the top and scrolling off it.
        initialScrollIndex={targetRowIndex >= 0 ? targetRowIndex : undefined}
        onScrollToIndexFailed={handleScrollToIndexFailed}
        onScrollBeginDrag={handleScrollBeginDrag}
        ListFooterComponent={renderFooter}
        viewabilityConfigCallbackPairs={liveChannels ? viewabilityPairs : undefined}
      />
    </CardZoomPinch>
  );

  const inner =
    items.length === 0 ? (
      // An empty folder renders no list, so the bar it would have headed goes in flow here — it is
      // the only control on the screen, and the one the focus claim above expects to find. Padded
      // to the list's own content insets so it does not move when the folder fills.
      <View style={styles.container}>
        {folderHeader ? <View style={folderHeaderInFlowStyle}>{folderHeader}</View> : null}
        {renderEmpty()}
      </View>
    ) : (
      grid
    );

  return (
    <View style={styles.container}>
      {noAmbient ? null : <AmbientBackground />}
      {backdropSource !== undefined ? <FolderBackdrop source={backdropSource} /> : null}
      {/* The brand mark, in the bottom-right corner on every platform and orientation. Screen-level
          and out of flow, so it holds that corner while the grid scrolls under it. Before the
          list, like every other ghost — on tvOS a view above a focusable occludes it, and this
          file serves both platforms. */}
      {/* <FiltersGhostTitle name={BRAND_NAME} variant="brand" /> */}
      {/* No trapFocusUp: react-native-screens' repeated-tab-selection pop is off for this tab
          (see app/(tabs)/_layout.tsx), so the Up escape is harmless. The ladder is top row →
          Filters bar (via nextFocusUp) → tab bar, and a scrolled grid keeps Up inside itself
          via the native scroll-view containment check. */}
      {inner}
      {focusHolder}
      {/* Bottom loading bar: mounted for the whole folder lifetime (outside the empty/grid branch
          switch) so its complete-then-fade handoff plays over the arriving grid. */}
      <FolderLoadingBar active={isFolderLoading} title={cleanLabel(crumbs?.[crumbs.length - 1]?.name)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  // Horizontal padding is applied in the content-style memos (side padding + safe-area insets).
  gridContent: {},
  // One justified row of mixed-shape cards, all at the row's unified height.
  rowWrapper: {
    flexDirection: "row",
    justifyContent: "flex-start",
    paddingVertical: ROW_VERTICAL_PADDING,
  },
  // Phone matches the Search tab's 28pt title header so every tab opens the same way:
  // title at inset+8 from the top, 10pt of visible space below (4 here + the first
  // row's 6pt rowWrapper padding).
  centerContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    // Symmetric about the safe area, not aligned to the grid's left column.
    padding: CENTER_PAD,
  },
  // Invisible TV focus anchor (see focusHolder above). Fills the area so the focus engine has a
  // reliable target; transparent and non-interactive so the user only sees the spinner/empty text.
  focusHolder: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  // Center-screen anchor while a folder loads: the empty state's folder glyph, dimmed. It brightens
  // in place if the folder turns out to be empty (same icon, same position).
  loadingGlyph: {
    opacity: 0.4,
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
  footerLoading: {
    justifyContent: "center",
    paddingVertical: 30,
  },
  buttonGroup: {
    gap: Platform.isTV ? 16 : 12,
    marginTop: Platform.isTV ? 32 : 24,
    width: "100%",
    maxWidth: 400,
    alignItems: "center",
  },
});
