import { FocusableButton } from "@/components/FocusableButton";
import { LoadingRow } from "@/components/loading-row";
import { GRID_LINE } from "@/components/live-tv/guide-cell";
import { GuideChannelColumn, PIN_SHIFT } from "@/components/live-tv/guide-channel-column";
import { HUD_BAR_HEIGHT } from "@/components/live-tv/guide-hud";
import { GuideColumnDivider, useColumnResize } from "@/components/live-tv/guide-column-divider";
import { GuideDayStrip } from "@/components/live-tv/guide-day-strip";
import { GuidePinnedBand } from "@/components/live-tv/guide-pinned-band";
import { GuideRow, rowCells, type FocusTargetsFor } from "@/components/live-tv/guide-row";
import { GuideSeamMark } from "@/components/live-tv/guide-seam-mark";
import { GuideTimeRuler, useRulerScrub } from "@/components/live-tv/guide-time-ruler";
import { sideInsets } from "@/components/settings/styles";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import type { GuideRow as GuideRowData, GuideState } from "@/hooks/useGuide";
import type { ViewToken } from "@/hooks/useLiveFrameViewport";
import { miniPlayerPadding, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";
import type { useLivePreview } from "@/hooks/useLivePreview";
import { selectionFeedback } from "@/services/haptics";
import { t } from "@/services/i18n";
import type { JellyfinItem, JellyfinProgram } from "@/types/jellyfin";
import {
  cellAtEdge,
  cellGeometry,
  type ColumnStop,
  exitsToCard,
  GUIDE_SPAN_MINUTES,
  guideMetrics,
  guideRowHeight,
  isAiring,
  leftLeavesRow,
  MINUTE_MS,
  mountSpanFor,
  programTimes,
  restoreFocusNode,
  revealOffset,
  rowSnap,
  wideColumnWidth,
} from "@/utils/guide";
import { Ionicons } from "@expo/vector-icons";
import { useIsFocused } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { LayoutChangeEvent, Platform, Animated as RNAnimated, StyleSheet, Text, TVFocusGuideView, useAnimatedValue, useTVEventHandler, View, type ViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { runOnJS, runOnUI, scrollTo, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useDerivedValue, useSharedValue } from "react-native-reanimated";

import { setFocusedGuideRow } from "@/services/guideChannelFocus";
import { setLiveFrameFocus } from "@/services/liveFrames";
import { getLiveTvPreferences, updateLiveTvPreferences, type ChannelFilter } from "@/services/liveTvPreferences";
import { claimMacEscape } from "@/services/macKeyCommands";
import { IS_MAC } from "@/utils/hostEnvironment";

const IS_TV = Platform.isTV;
const METRICS = guideMetrics(IS_TV);
/** Phone: clear the tab bar so the last channel is never tucked under it. */
const LIST_BOTTOM_PAD = 200;
/** The floating tab bar the phone list scrolls under; matches home-shelves. */
const TAB_BAR_HEIGHT = 49;
/** Public in Animated's Flow exports (AnimatedExports.js.flow), missing from its TypeScript types. */
const attachNativeEvent = (RNAnimated as unknown as { attachNativeEvent: (view: unknown, eventName: string, mapping: unknown[]) => { detach: () => void } }).attachNativeEvent;
/** The grid reaches this far under the channel column, the width of the grid line on the seam. */
const SEAM_REACH = 1;
/** A page or row must hold this long before its posters load. */
const ART_SETTLE_MS = 150;
const ART_ROW_VIEWABILITY = { itemVisiblePercentThreshold: 1, minimumViewTime: ART_SETTLE_MS };
const NO_ROWS: ReadonlySet<string> = new Set();
/** The pinned band names its channel and programme only with this much width beside the player. */
const PINNED_INFO_MIN_WIDTH = 160;
interface GuideCanvasProps {
  guide: GuideState;
  /** The picked channel group: a change rewinds the rows to the top. */
  filter: ChannelFilter;
  /** Native node the top row's Up lands on: the screen's first action above the guide. */
  topFocusHandle?: number;
  /** TV: reports the first channel card's node, the way down into the guide from above. */
  onEntryHandle?: (handle: number | undefined) => void;
  /** The HUD band between the ruler and the rows: corner actions, group cells, guide status. */
  hudRow?: React.ReactNode;
  onProgramPress: (program: JellyfinProgram, channel: JellyfinItem) => void;
  onProgramLongPress: (program: JellyfinProgram, channel: JellyfinItem) => void;
  onChannelPress: (channel: JellyfinItem) => void;
  onChannelLongPress: (channel: JellyfinItem) => void;
  /** Phone: the pinned channel, played in a band above the two lists. */
  pinned?: ReturnType<typeof useLivePreview>;
}

/**
 * The guide: a horizontal scroll view holding the ruler and a virtualized list of channel rows,
 * with the channel column beside it kept level with the rows. Cells and channels are the
 * focusables; the focus engine scrolls both axes to reveal the one it lands on.
 */
export function GuideCanvas({ guide, filter, topFocusHandle, onEntryHandle, hudRow, onProgramPress, onProgramLongPress, onChannelPress, onChannelLongPress, pinned }: GuideCanvasProps) {
  const { rows, windowStartMs, windowEndMs, nowMs, timersByProgramId, recordingChannelIds, isLoading, error, retry, holdWindow, loadMoreRows } = guide;
  const isScreenFocused = useIsFocused();
  const { onAccent } = useCardPalette();

  const insets = useSafeAreaInsets();
  const miniPlayerInset = useMiniPlayerInset();
  // Phone: the column reopens at the stop it was last left on.
  const [columnStop, setColumnStop] = useState<ColumnStop>(() => (IS_TV ? "default" : getLiveTvPreferences().columnStop));
  const compact = columnStop === "closed";

  const scrollX = useSharedValue(0);
  const columnRef = useAnimatedRef<Animated.FlatList<JellyfinItem>>();
  const rowsRef = useAnimatedRef<Animated.FlatList<GuideRowData>>();
  const gridRef = useAnimatedRef<Animated.ScrollView>();
  // The pins, ruler and seam mark ride this: the native driver moves them inside the grid's own scroll event.
  const nativeScrollX = useAnimatedValue(0);
  const rulerShift = useMemo(() => ({ transform: [{ translateX: RNAnimated.multiply(nativeScrollX, -1) }] }), [nativeScrollX]);
  // The channel column's live width and the whole guide's width, both driven from the UI thread
  // so the resize drag never re-renders the two lists.
  const columnW = useSharedValue(compact ? METRICS.compactColumnWidth : METRICS.channelColumnWidth);
  const canvasW = useSharedValue(0);
  const scrollY = useSharedValue(0);
  // The width the rows are laid out for; the rows take a new height only once a drag has sprung to rest.
  const [committedWidth, setCommittedWidth] = useState(compact ? METRICS.compactColumnWidth : METRICS.channelColumnWidth);
  const committedW = useSharedValue(committedWidth);
  // Past the default stop the card grows with the column and the row with the card; below it the card keeps its size.
  const cardWidth = Math.max(committedWidth, METRICS.channelColumnWidth);
  const sized = useMemo(() => (IS_TV ? METRICS : { ...METRICS, channelColumnWidth: cardWidth, rowHeight: guideRowHeight(cardWidth) }), [cardWidth]);
  // While dragging wider, each card grows from its left edge, cropped by its row; dragging narrower crops it at the seam.
  const cardScale = useDerivedValue(() => Math.max(1, Math.max(columnW.get(), METRICS.channelColumnWidth) / Math.max(committedW.get(), METRICS.channelColumnWidth)));
  // The pinned player parks, still playing, from the drag until the band is measured at the new width.
  const [resizing, setResizing] = useState(false);
  const handleResizeStart = useCallback(() => setResizing(true), []);
  // The player draws above every screen, so the column's grip travels only below the pinned band.
  const [pinnedBandHeight, setPinnedBandHeight] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  // The window never holds less than GUIDE_SPAN_MINUTES, so this density keeps every state of the
  // grid, loading and no-listings rows included, at least as wide as the viewport.
  const metrics = useMemo(() => {
    const fill = viewportWidth / GUIDE_SPAN_MINUTES;
    return fill > sized.pxPerMinute ? { ...sized, pxPerMinute: fill } : sized;
  }, [viewportWidth, sized]);
  const spanPx = ((windowEndMs - windowStartMs) / MINUTE_MS) * metrics.pxPerMinute;
  // The top row before a stop change, so the lists open on it again at the new row height.
  const keepRowRef = useRef<number | null>(null);
  const commitWidth = useCallback(
    (width: number) => {
      keepRowRef.current = Math.round(scrollY.get() / sized.rowHeight);
      committedW.set(width);
      setCommittedWidth(width);
      setResizing(false);
      setViewportWidth(canvasW.get() - width + SEAM_REACH);
    },
    [canvasW, committedW, scrollY, sized.rowHeight],
  );
  const handleColumnSettle = useCallback(
    (stop: ColumnStop) => {
      // VoiceOver's step moves the column with no drag to say so.
      setResizing(true);
      if (stop !== columnStop) {
        setColumnStop(stop);
        updateLiveTvPreferences({ columnStop: stop });
      }
    },
    [columnStop],
  );
  const handleDetent = useCallback(() => void selectionFeedback(), []);
  const resize = useColumnResize({
    columnW,
    canvasW,
    minWidth: METRICS.compactColumnWidth,
    defaultWidth: METRICS.channelColumnWidth,
    onSettle: handleColumnSettle,
    onRest: commitWidth,
    onResizeStart: handleResizeStart,
    onDetent: handleDetent,
  });
  const [canvasHeight, setCanvasHeight] = useState(0);
  const handleCanvasLayout = useCallback((event: LayoutChangeEvent) => {
    setViewportWidth(event.nativeEvent.layout.width);
    setCanvasHeight(event.nativeEvent.layout.height);
  }, []);
  // The wide stop shrinks on a guide narrower than it, so it is set once the guide's width is known, and again on rotation.
  const handleGuideLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = event.nativeEvent.layout.width;
      canvasW.set(width);
      if (columnStop !== "wide") return;
      const wide = wideColumnWidth(width, METRICS.channelColumnWidth);
      columnW.set(wide);
      commitWidth(wide);
    },
    [canvasW, columnStop, columnW, commitWidth],
  );
  // The corner tracks the column's live width.
  const cornerWidthStyle = useAnimatedStyle(() => ({ width: columnW.get() }));
  const { gesture: scrubGesture, stop: stopScrub } = useRulerScrub(gridRef, scrollX, Math.max(0, spanPx + SEAM_REACH - viewportWidth));

  // The page steps once per viewport scrolled.
  const [mountPage, setMountPage] = useState(0);
  const mountPageUi = useSharedValue(0);
  const mountSpan = useMemo(() => (viewportWidth > 0 ? mountSpanFor(mountPage, viewportWidth) : undefined), [mountPage, viewportWidth]);
  // Reels load only for the cells and rows in view, once the scroll rests there; a fling past loads none.
  const [artPage, setArtPage] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setArtPage(mountPage), ART_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [mountPage]);
  const artSpan = useMemo(() => (viewportWidth > 0 ? { fromPx: artPage * viewportWidth, toPx: (artPage + 2) * viewportWidth } : undefined), [artPage, viewportWidth]);
  const [artRows, setArtRows] = useState<ReadonlySet<string>>(NO_ROWS);
  const handleRowsViewable = useCallback(({ viewableItems }: { viewableItems: ViewToken<GuideRowData>[] }) => {
    setArtRows(new Set(viewableItems.map((token) => token.item.channel.Id)));
  }, []);

  const horizontalHandler = useAnimatedScrollHandler({
    onBeginDrag: () => {
      stopScrub();
    },
    onScroll: (event) => {
      scrollX.set(event.contentOffset.x);
      const page = viewportWidth > 0 ? Math.floor(event.contentOffset.x / viewportWidth) : 0;
      if (page !== mountPageUi.get()) {
        mountPageUi.set(page);
        runOnJS(setMountPage)(page);
      }
    },
  });
  // Feeds nativeScrollX while the grid is mounted; the listener keeps its JS value current for re-renders.
  const gridShown = rows.length > 0 || (isLoading && !error);
  useEffect(() => {
    const grid = gridRef.current;
    if (!gridShown || !grid) return;
    const event = attachNativeEvent(grid, "onScroll", [{ nativeEvent: { contentOffset: { x: nativeScrollX } } }]);
    const listener = nativeScrollX.addListener(() => undefined);
    return () => {
      nativeScrollX.removeListener(listener);
      event.detach();
    };
  }, [gridShown, gridRef, nativeScrollX]);
  // The window covers two viewports before the page and three from it, the cells' mount span and a lead.
  // Asked again as rows land and each minute: a load refused or failed is retried.
  useEffect(() => {
    if (isLoading || viewportWidth <= 0) return;
    const at = (px: number) => windowStartMs + (px / metrics.pxPerMinute) * MINUTE_MS;
    holdWindow(at((mountPage - 2) * viewportWidth), at((mountPage + 3) * viewportWidth));
  }, [isLoading, rows, nowMs, mountPage, viewportWidth, windowStartMs, metrics, holdWindow]);
  // Only the list the viewer is moving scrolls the other, so the two never chase each other.
  // A drag picks it on phone; on TV focus picks it, since a focus scroll fires no drag.
  const driver = useSharedValue<"grid" | "column">("grid");
  const verticalHandler = useAnimatedScrollHandler({
    onBeginDrag: () => {
      driver.value = "grid";
    },
    onScroll: (event) => {
      scrollY.set(event.contentOffset.y);
      if (driver.value === "grid") scrollTo(columnRef, 0, event.contentOffset.y, false);
    },
  });
  const columnHandler = useAnimatedScrollHandler({
    onBeginDrag: () => {
      driver.value = "column";
    },
    onScroll: (event) => {
      if (driver.value === "column") scrollTo(rowsRef, 0, event.contentOffset.y, false);
    },
  });
  const rewindToTop = useCallback(
    (animated: boolean) => {
      driver.set("grid");
      runOnUI(() => {
        "worklet";
        scrollTo(rowsRef, 0, 0, animated);
      })();
    },
    [driver, rowsRef],
  );
  // A stop change lays the rows out at a new height: the row that was on top stays on top.
  useEffect(() => {
    const row = keepRowRef.current;
    if (row === null) return;
    keepRowRef.current = null;
    const offset = row * sized.rowHeight;
    driver.set("grid");
    runOnUI(() => {
      "worklet";
      scrollTo(rowsRef, 0, offset, false);
    })();
  }, [sized.rowHeight, driver, rowsRef]);
  // Another group, or another day, opens at its first channel and the window's start; the old rows hold until its first page replaces them.
  const rewindKey = `${filter}|${windowStartMs}`;
  const lastRewindRef = useRef(rewindKey);
  useEffect(() => {
    if (lastRewindRef.current === rewindKey) return;
    lastRewindRef.current = rewindKey;
    if (!gridShown) return;
    rewindToTop(false);
    runOnUI(() => {
      "worklet";
      stopScrub();
      scrollTo(gridRef, 0, 0, false);
      // The window reopens at its start with the group: the page follows whether or not the rewind fires a scroll event.
      mountPageUi.set(0);
      runOnJS(setMountPage)(0);
    })();
  }, [rewindKey, gridShown, rewindToTop, stopScrub, gridRef, mountPageUi]);

  // Mac: Escape from a scrolled guide rewinds it to the top; the next press pops as usual.
  useEffect(() => {
    if (!IS_MAC || !isScreenFocused) return;
    return claimMacEscape("guide", () => {
      if (scrollY.get() < 1) return false;
      rewindToTop(true);
      return true;
    });
  }, [isScreenFocused, scrollY, rewindToTop]);

  // Up and Down from a cell land on the neighbouring row's cell under its visible left edge,
  // named by handle: left to geometry, the focus engine picks the wide cell's far end.
  const handlesRef = useRef(new Map<string, number>());
  // The first row's airing cell doubles as the HUD band's way into the grid: the entry focus
  // guide names it, so Down from a group cell lands on a programme, never on the channel column.
  const entryProgramIdRef = useRef<string | undefined>(undefined);
  const [entryHandle, setEntryHandle] = useState<number | undefined>(undefined);
  const cellNodesRef = useRef(new Map<string, unknown>());
  const handleCellHandle = useCallback((programId: string, handle: number | undefined, node: ViewInstance | null) => {
    if (handle === undefined) handlesRef.current.delete(programId);
    else handlesRef.current.set(programId, handle);
    if (node) cellNodesRef.current.set(programId, node);
    else cellNodesRef.current.delete(programId);
    if (programId === entryProgramIdRef.current) setEntryHandle(handle);
  }, []);
  // The first row's airing cell, else its first: the way in from the HUD.
  const entryProgramId = useMemo(() => {
    const first = rows[0];
    if (!IS_TV || !first) return undefined;
    const cells = rowCells(first.channel, first.programs, windowStartMs, windowEndMs, metrics);
    return (cells.find((program) => isAiring(program, nowMs)) ?? cells[0])?.Id;
  }, [rows, nowMs, windowStartMs, windowEndMs, metrics]);
  useEffect(() => {
    entryProgramIdRef.current = entryProgramId;
    setEntryHandle(entryProgramId ? handlesRef.current.get(entryProgramId) : undefined);
  }, [entryProgramId]);
  // Read at focus time through a ref: the lookup stays one function for the rows' whole life.
  const rowDataRef = useRef(rows);
  useEffect(() => {
    rowDataRef.current = rows;
  }, [rows]);
  const neighbourHandle = useCallback(
    (row: GuideRowData | undefined, edgeMs: number) => {
      if (!row) return undefined;
      const target = cellAtEdge(rowCells(row.channel, row.programs, windowStartMs, windowEndMs, metrics), edgeMs);
      return target?.Id ? handlesRef.current.get(target.Id) : undefined;
    },
    [windowStartMs, windowEndMs, metrics],
  );
  const targetsFor = useCallback<FocusTargetsFor>(
    (rowIndex, program) => {
      const { startMs, endMs } = programTimes(program);
      const left = cellGeometry(startMs, endMs, windowStartMs, windowEndMs, metrics)?.left ?? 0;
      // get(), never .value: the React Compiler hoists a `.value` read into its render-time
      // memo comparison, which is a shared-value read during render.
      const edgeMs = windowStartMs + (Math.max(left, scrollX.get()) / metrics.pxPerMinute) * MINUTE_MS;
      return { up: neighbourHandle(rowDataRef.current[rowIndex - 1], edgeMs), down: neighbourHandle(rowDataRef.current[rowIndex + 1], edgeMs) };
    },
    [windowStartMs, windowEndMs, metrics, scrollX, neighbourHandle],
  );
  // The row the last focused cell sat in: a focus in that same row came from Left or Right.
  const lastCellRowRef = useRef<string | null>(null);
  // The focused cell and its channel, read when Left is pressed.
  const focusedCellRef = useRef<{ program: JellyfinProgram; channelId: string } | null>(null);
  const mountSpanRef = useRef(mountSpan);
  useEffect(() => {
    mountSpanRef.current = mountSpan;
  }, [mountSpan]);
  const cardNodesRef = useRef(new Map<string, unknown>());
  const handleCardNode = useCallback((channelId: string, node: unknown) => {
    if (node) cardNodesRef.current.set(channelId, node);
    else cardNodesRef.current.delete(channelId);
  }, []);
  const handleCellFocus = useCallback(
    (program: JellyfinProgram, channel: JellyfinItem) => {
      if (!IS_TV) return;
      // The focusable is the cell's stretch on screen, so a Left move never scrolls back to the cell's start by itself.
      if (lastCellRowRef.current === channel.Id) {
        const { startMs, endMs } = programTimes(program);
        const geometry = cellGeometry(startMs, endMs, windowStartMs, windowEndMs, metrics);
        const target = geometry ? revealOffset(geometry, scrollX.get()) : undefined;
        if (target !== undefined) {
          runOnUI(() => {
            "worklet";
            scrollTo(gridRef, target, 0, true);
          })();
        }
      }
      lastCellRowRef.current = channel.Id;
      focusedCellRef.current = { program, channelId: channel.Id };
      driver.set("grid");
      // A dwell on the row promotes its channel to the sampler's front; its card plays its clip.
      setLiveFrameFocus(channel.Id);
      setFocusedGuideRow(channel.Id);
    },
    [driver, windowStartMs, windowEndMs, metrics, scrollX, gridRef],
  );
  // The scrolled grid refuses Left out of a cell with no mounted cell before it, so the press rewinds it and hands focus to the row's card.
  useTVEventHandler(
    useCallback(
      (event: { eventType: string }) => {
        const focused = focusedCellRef.current;
        // Remote events reach every mounted screen: a press on the player over this one is not the guide's.
        if (!focused || !isScreenFocused) return;
        const { program, channelId } = focused;
        const row = rowDataRef.current.find((candidate) => candidate.channel.Id === channelId);
        const leavesRow = !!row && leftLeavesRow(rowCells(row.channel, row.programs, windowStartMs, windowEndMs, metrics), program, windowStartMs, windowEndMs, metrics, mountSpanRef.current);
        if (!exitsToCard(event.eventType, leavesRow, scrollX.get())) return;
        const focusCard = () => (cardNodesRef.current.get(channelId) as { requestTVFocus?: () => void } | undefined)?.requestTVFocus?.();
        // Instant, then the card: the focus request lands on a grid already at offset 0.
        runOnUI(() => {
          "worklet";
          scrollTo(gridRef, 0, 0, false);
          runOnJS(focusCard)();
        })();
      },
      [isScreenFocused, scrollX, gridRef, windowStartMs, windowEndMs, metrics],
    ),
  );
  // While focus sits in the cells region the entry guide points back up at the HUD, so both
  // guides on row 0's top edge name the same target and Up never redirects to the focused cell.
  const [cellsFocused, setCellsFocused] = useState(false);
  const handleCellsEnter = useCallback(() => setCellsFocused(true), []);
  const handleCellsLeave = useCallback(() => {
    lastCellRowRef.current = null;
    focusedCellRef.current = null;
    setCellsFocused(false);
    setLiveFrameFocus(null);
    setFocusedGuideRow(null);
  }, []);
  useEffect(() => () => setFocusedGuideRow(null), []);
  const handleChannelFocus = useCallback(() => {
    if (!IS_TV) return;
    driver.set("column");
  }, [driver]);

  // A press that covers the guide (info panel, player) names its cell or card; the reveal hands focus
  // back to it, since UIKit's pop restoration can drop it on the tab bar. A tab switch arms nothing.
  const restoreRef = useRef<{ programId?: string; channelId: string } | null>(null);
  const programPress = useCallback(
    (program: JellyfinProgram, channel: JellyfinItem) => {
      restoreRef.current = { programId: program.Id, channelId: channel.Id };
      onProgramPress(program, channel);
    },
    [onProgramPress],
  );
  const programLongPress = useCallback(
    (program: JellyfinProgram, channel: JellyfinItem) => {
      restoreRef.current = { programId: program.Id, channelId: channel.Id };
      onProgramLongPress(program, channel);
    },
    [onProgramLongPress],
  );
  const channelLongPress = useCallback(
    (channel: JellyfinItem) => {
      restoreRef.current = { channelId: channel.Id };
      onChannelLongPress(channel);
    },
    [onChannelLongPress],
  );
  useEffect(() => {
    const source = restoreRef.current;
    if (!IS_TV || !isScreenFocused || !source) return;
    restoreRef.current = null;
    (restoreFocusNode(source, cellNodesRef.current, cardNodesRef.current) as { requestTVFocus?: () => void } | undefined)?.requestTVFocus?.();
  }, [isScreenFocused]);

  // The pinned channel moves out of both lists into the band above them, so it is never listed twice.
  const pinnedId = pinned?.channel?.Id ?? null;
  const listRows = useMemo(() => (pinnedId ? rows.filter((row) => row.channel.Id !== pinnedId) : rows), [rows, pinnedId]);
  const channels = useMemo(() => listRows.map((row) => row.channel), [listRows]);
  // TV: the focused row lands as the lowest whole row, so every focus scroll rests on a row edge, the last row's too.
  const snap = rowSnap(canvasHeight, METRICS.rowHeight);
  const rowSnapOffset = IS_TV ? snap.offset : undefined;
  const listBottomPad = IS_TV ? snap.bottomPad : miniPlayerPadding(LIST_BOTTOM_PAD, miniPlayerInset, insets.bottom);

  const renderRow = useCallback(
    ({ item, index }: { item: GuideRowData; index: number }) => (
      <GuideRow
        channel={item.channel}
        programs={item.programs}
        windowStartMs={windowStartMs}
        windowEndMs={windowEndMs}
        metrics={metrics}
        spanPx={spanPx}
        nowMs={nowMs}
        timersByProgramId={timersByProgramId}
        scrollX={nativeScrollX}
        viewportWidth={viewportWidth}
        mountSpan={mountSpan}
        artSpan={artRows.has(item.channel.Id) ? artSpan : undefined}
        rowIndex={index}
        snapOffset={rowSnapOffset}
        nextFocusUp={index === 0 ? topFocusHandle : undefined}
        targetsFor={IS_TV ? targetsFor : undefined}
        onProgramPress={programPress}
        onProgramLongPress={programLongPress}
        onCellFocus={handleCellFocus}
        onCellHandle={handleCellHandle}
      />
    ),
    [
      windowStartMs,
      windowEndMs,
      metrics,
      spanPx,
      nowMs,
      timersByProgramId,
      nativeScrollX,
      viewportWidth,
      mountSpan,
      artSpan,
      artRows,
      rowSnapOffset,
      topFocusHandle,
      targetsFor,
      programPress,
      programLongPress,
      handleCellFocus,
      handleCellHandle,
    ],
  );
  const rowHeight = sized.rowHeight;
  const getItemLayout = useCallback((_data: ArrayLike<GuideRowData> | null | undefined, index: number) => ({ length: rowHeight, offset: rowHeight * index, index }), [rowHeight]);
  // The pinned channel's airing programme, for its band.
  const pinnedProgram = useMemo(() => {
    if (!pinnedId) return undefined;
    return rows.find((row) => row.channel.Id === pinnedId)?.programs.find((program) => isAiring(program, nowMs));
  }, [rows, pinnedId, nowMs]);
  const keyExtractor = useCallback((row: GuideRowData) => row.channel.Id, []);

  // The day strip fills the corner; the column's seam grip is the phone's one resize handle.
  const corner = (
    <Animated.View style={[styles.corner, { height: METRICS.rulerHeight }, cornerWidthStyle]}>
      <GuideDayStrip days={guide.days} selectedMs={guide.selectedDayMs} nowMs={nowMs} onSelect={guide.selectDay} />
    </Animated.View>
  );
  const rulerClip = (
    <View style={styles.rulerClip}>
      <RNAnimated.View style={[{ width: spanPx + SEAM_REACH, marginLeft: SEAM_REACH }, rulerShift]}>
        <GuideTimeRuler windowStartMs={windowStartMs} windowEndMs={windowEndMs} metrics={metrics} spanPx={spanPx} nowMs={nowMs} mountSpan={mountSpan} />
      </RNAnimated.View>
    </View>
  );
  // The ruler band: the corner cell, then the ruler mirroring the rows' horizontal scroll.
  const rulerRow = (
    <View style={[styles.topRow, { height: METRICS.rulerHeight }]}>
      {corner}
      {IS_TV ? (
        rulerClip
      ) : (
        <GestureHandlerRootView style={styles.rulerClip}>
          <GestureDetector gesture={scrubGesture}>{rulerClip}</GestureDetector>
        </GestureHandlerRootView>
      )}
    </View>
  );
  const seamMark = <GuideSeamMark columnW={columnW} scrollX={nativeScrollX} isHour={new Date(windowStartMs).getMinutes() === 0} height={METRICS.rulerHeight - 1} />;

  // The ruler and HUD stay mounted through every branch: an empty pick must keep the group cells (and
  // the focus sitting on one) so the viewer can pick their way back out, and the band must not reflow.
  if (error && rows.length === 0) {
    return (
      <View style={styles.canvas}>
        {rulerRow}
        {hudRow}
        <View style={styles.center}>
          <Ionicons name="alert-circle-outline" size={64} color={COLORS.DESTRUCTIVE} />
          <Text style={styles.errorText}>{error}</Text>
          <FocusableButton title={t("common.retry")} variant="primary" onPress={retry} hasTVPreferredFocus icon={<Ionicons name="refresh-outline" size={IS_TV ? 24 : 20} color={onAccent} />} />
        </View>
        {seamMark}
      </View>
    );
  }
  // While loading, the empty grid renders as the skeleton the arriving rows fill in.
  if (!isLoading && rows.length === 0) {
    return (
      <View style={styles.canvas}>
        {rulerRow}
        {hudRow}
        <View style={styles.center}>
          <Ionicons name="tv-outline" size={64} color={COLORS.TEXT_SECONDARY} />
          <Text style={styles.emptyText}>{t("liveTv.noChannels")}</Text>
        </View>
        {seamMark}
      </View>
    );
  }

  const listHeight = Math.max(0, canvasHeight);
  return (
    <View style={styles.canvas} onLayout={handleGuideLayout}>
      {rulerRow}
      {hudRow}
      {/* Only over the cells, so Up from the channel column still reaches the corner actions;
          only with a destination, an empty guide would catch presses and trap them. */}
      {IS_TV && entryHandle !== undefined ? (
        <View style={styles.entryRow}>
          <Animated.View style={cornerWidthStyle} />
          <TVFocusGuideView style={styles.entryGuide} destinations={cellsFocused && topFocusHandle !== undefined ? [topFocusHandle] : [entryHandle]} />
        </View>
      ) : null}
      {pinned?.channel ? (
        <GuidePinnedBand
          channel={pinned.channel}
          program={pinnedProgram}
          metrics={sized}
          compact={compact}
          bare={viewportWidth > 0 && viewportWidth < PINNED_INFO_MIN_WIDTH}
          columnWidth={columnW}
          cardScale={cardScale}
          resizing={resizing}
          opening={pinned.opening}
          playing={pinned.playing}
          playsRecording={pinned.playsRecording}
          nowMs={nowMs}
          onSlot={pinned.setSlot}
          onOpen={pinned.open}
          onClose={pinned.close}
          onRecordStart={pinned.expectRecording}
          onRecordSettled={pinned.recordingSettled}
          onHeight={setPinnedBandHeight}
        />
      ) : null}
      <View style={styles.bandRow}>
        <GuideChannelColumn
          channels={channels}
          recordingChannelIds={recordingChannelIds}
          metrics={sized}
          listRef={columnRef}
          onScroll={columnHandler}
          listHeight={listHeight}
          rowSnapOffset={rowSnapOffset}
          contentBottomPad={listBottomPad}
          columnWidth={columnW}
          compact={compact}
          onChannelPress={onChannelPress}
          onChannelLongPress={channelLongPress}
          onChannelFocus={handleChannelFocus}
          onFirstHandle={onEntryHandle}
          onCardNode={IS_TV ? handleCardNode : undefined}
          cardScale={IS_TV ? undefined : cardScale}
          dimmed={pinnedId !== null}
          onEndReached={loadMoreRows}
        />
        <TVFocusGuideView style={styles.scrollHost} onLayout={handleCanvasLayout} onFocusEnter={IS_TV ? handleCellsEnter : undefined} onFocusLeave={IS_TV ? handleCellsLeave : undefined}>
          <Animated.ScrollView
            ref={gridRef}
            horizontal
            onScroll={horizontalHandler}
            scrollEventThrottle={16}
            showsHorizontalScrollIndicator={false}
            bounces={false}
            style={styles.scroll}
            contentContainerStyle={{ width: spanPx + SEAM_REACH }}>
            <Animated.FlatList
              ref={rowsRef}
              data={listRows}
              renderItem={renderRow}
              itemLayoutAnimation={IS_TV ? undefined : PIN_SHIFT}
              keyExtractor={keyExtractor}
              getItemLayout={getItemLayout}
              snapToAlignment={IS_TV ? "item" : undefined}
              snapToInterval={IS_TV ? METRICS.rowHeight : undefined}
              scrollToOverflowEnabled={IS_TV}
              onScroll={verticalHandler}
              scrollEventThrottle={16}
              onEndReached={loadMoreRows}
              onEndReachedThreshold={1}
              viewabilityConfig={ART_ROW_VIEWABILITY}
              onViewableItemsChanged={handleRowsViewable}
              showsVerticalScrollIndicator={false}
              removeClippedSubviews={!IS_TV}
              // Two viewports each side mounted ahead of a held press, in small batches so rows
              // paint one after another instead of as a block.
              initialNumToRender={12}
              maxToRenderPerBatch={4}
              updateCellsBatchingPeriod={16}
              windowSize={5}
              style={{ height: listHeight, width: spanPx + SEAM_REACH }}
              contentContainerStyle={{ paddingBottom: listBottomPad, paddingLeft: SEAM_REACH }}
            />
          </Animated.ScrollView>
        </TVFocusGuideView>
        {/* Shown only while the band is empty, so it never sits over a focusable (tvOS rule). */}
        {isLoading && rows.length === 0 ? (
          // Right inset only: the guide's body already clears the left one (app/live-tv.tsx).
          <View style={[StyleSheet.absoluteFill, styles.loadingOverlay, sideInsets({ left: 0, right: insets.right })]} pointerEvents="none">
            <LoadingRow label={t("liveTv.loadingGuide")} hideLabel={!IS_TV} />
          </View>
        ) : null}
      </View>
      {IS_TV ? <View style={[styles.seam, { left: METRICS.channelColumnWidth - 1 }]} pointerEvents="none" /> : null}
      {IS_TV ? null : (
        <GuideColumnDivider
          columnW={columnW}
          topInset={METRICS.rulerHeight + HUD_BAR_HEIGHT + (pinned?.channel ? pinnedBandHeight : 0)}
          bottomInset={TAB_BAR_HEIGHT + insets.bottom}
          gesture={resize.seam}
          gripY={resize.gripY}
          bandH={resize.bandH}
          stop={columnStop}
          onStep={resize.step}
        />
      )}
      {/* After the divider: the red mark sits on top of the seam line. */}
      {seamMark}
    </View>
  );
}

const styles = StyleSheet.create({
  canvas: {
    flex: 1,
  },
  topRow: {
    flexDirection: "row",
  },
  // The ruler is a passive mirror of the rows' scroll: clipped here, shifted by -scrollX.
  rulerClip: {
    flex: 1,
    overflow: "hidden",
  },
  corner: {
    borderBottomWidth: 1,
    borderBottomColor: GRID_LINE,
  },
  bandRow: {
    flex: 1,
    flexDirection: "row",
  },
  loadingOverlay: {
    alignItems: "center",
    justifyContent: "center",
  },
  entryRow: {
    flexDirection: "row",
    height: 1,
  },
  entryGuide: {
    flex: 1,
    height: 1,
  },
  // Reaches back over the seam so a cell's focus ring can cover it; the content pads the same back.
  scrollHost: {
    flex: 1,
    marginLeft: -SEAM_REACH,
  },
  scroll: {
    flex: 1,
  },
  seam: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 1,
    backgroundColor: GRID_LINE,
  },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 40,
    gap: 18,
  },
  errorText: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: IS_TV ? 22 : 16,
    textAlign: "center",
  },
  emptyText: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: IS_TV ? 24 : 18,
    textAlign: "center",
  },
});
