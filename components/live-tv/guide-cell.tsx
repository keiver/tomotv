import { GuideFocusReel } from "@/components/live-tv/guide-focus-reel";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useGuideChannelFocus } from "@/hooks/useGuideChannelFocus";
import { GuideCellQuietLine } from "@/components/live-tv/guide-cell-quiet-line";
import { DESIGN } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import type { JellyfinProgram } from "@/types/jellyfin";
import { cleanLabel } from "@/utils/cleanLabel";
import { namedAction } from "@/utils/namedAction";
import { pinOffset, visibleSpan } from "@/components/live-tv/guide-pin";
import { formatClock, formatClockRange, movedPastTap, programCategory, standInChannelId } from "@/utils/guide";
import { liveFrameReel, subscribeLiveFrame } from "@/services/liveFrames";
import { t } from "@/services/i18n";
import { Ionicons } from "@expo/vector-icons";
import React, { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { findNodeHandle, type GestureResponderEvent, LayoutChangeEvent, Platform, Pressable, Animated as RNAnimated, StyleSheet, Text, useAnimatedValue, View, type ViewInstance } from "react-native";

const IS_TV = Platform.isTV;
const NO_INFO = /^\s*no info(rmation)?( available)?\s*$/i;
/** The grid's line, the same the ruler and the channel column draw. */
export const GRID_LINE = "rgba(255, 255, 255, 0.14)";

const AnimatedPressable = RNAnimated.createAnimatedComponent(Pressable);
/** The cell's own floor, so the label reads on its floor over the poster and the fade ends in the same grey. */
const SCRIM_FADE = "linear-gradient(to right, " + COLORS.SURFACE + " 0%, rgba(44, 44, 46, 0) 100%)";
const LABEL_PAD_LEFT = IS_TV ? 16 : 10;
const LABEL_PAD_RIGHT = IS_TV ? 14 : 8;
const RING_WIDTH = IS_TV ? 2 : 1;
export type RecordingMark = "single" | "series" | null;

interface GuideCellProps {
  program: JellyfinProgram;
  /** The row's channel: the first line names it, since the channel card carries no name. */
  channelName: string;
  favorite?: boolean;
  left: number;
  width: number;
  height: number;
  /** The slot, parsed once by the row. */
  startMs: number;
  endMs: number;
  /** Where the clock stands against the slot, not the clock itself: a passing minute re-renders only the cells it moves. */
  past: boolean;
  airing: boolean;
  recording: RecordingMark;
  /** The canvas's native-driven horizontal offset; the label rides it so it stays on the visible edge. */
  scrollX: RNAnimated.Value;
  viewportWidth?: number;
  /** The reel and its seen time show only while this holds; the canvas sets it for the cells in view once scrolling settles. */
  showArt?: boolean;
  onPress: (program: JellyfinProgram) => void;
  onLongPress: (program: JellyfinProgram) => void;
  onFocus?: (program: JellyfinProgram) => void;
  onBlur?: (program: JellyfinProgram) => void;
  /** Reports the native node, so a neighbouring row can name this cell as its focus target. */
  onHandle?: (programId: string, handle: number | undefined, node: ViewInstance | null) => void;
  nextFocusUp?: number;
  nextFocusDown?: number;
}

/**
 * One program on the guide canvas. The label is the focusable, not the cell: a cell can be wider
 * than the screen, and the focus engine moves and scrolls by the focused frame. Focus is a gold
 * wash, no scale (grid rule); a past cell dims its text.
 */
function GuideCellComponent({
  program,
  channelName: channelLabel,
  favorite = false,
  left,
  width,
  height,
  startMs,
  endMs,
  past,
  airing,
  recording,
  scrollX,
  viewportWidth,
  showArt = true,
  onPress,
  onLongPress,
  onFocus,
  onBlur,
  onHandle,
  nextFocusUp,
  nextFocusDown,
}: GuideCellProps) {
  const programName = cleanLabel(program.Name);
  const episodeTitle = cleanLabel(program.EpisodeTitle);
  const channelName = cleanLabel(channelLabel);
  // A guide that titles its blocks with the channel name shows the name once.
  const sameAsChannel = (title: string) => title.toLowerCase() === channelName.toLowerCase();
  const title = episodeTitle || programName;
  const lead = title && !sameAsChannel(title) ? `${channelName}  ·  ${title}` : channelName;
  // The stand-in of a channel without listings: a quiet band, one dim line, no slot times.
  const standInChannel = standInChannelId(program.Id);
  const standIn = standInChannel !== null;
  // One line under the titles: the slot, then whatever the guide source filled in.
  // A guide's "no info available" placeholder gets no slot of its own.
  const slot = formatClockRange(startMs, endMs);
  const meta = [`${slot.start} – ${slot.end}`, programCategory(program), program.OfficialRating, program.Genres?.[0]].filter((part) => part && !NO_INFO.test(part)).join("  ·  ");
  // A node, not state: a measured width that re-rendered the cell doubled every mount.
  const labelWidth = useAnimatedValue(0);
  const [focused, setFocused] = useState(false);
  const { accent } = useCardPalette();
  const reelChannel = !standIn && program.ChannelId && airing ? program.ChannelId : null;
  // Only a cell in view wears its reel: one off screen would hold a burst's frames for nothing.
  const seenChannel = showArt ? (standInChannel ?? reelChannel) : null;
  // The reel also unrolls while the row's channel card holds focus over in the column.
  const cardFocused = useGuideChannelFocus(seenChannel ?? undefined);
  const subscribeReel = useCallback((listener: () => void) => (seenChannel ? subscribeLiveFrame(seenChannel, listener) : () => undefined), [seenChannel]);
  // When this device grabbed the shown frames, 0 while none show; the guide carries no such time.
  const readReel = useCallback(() => {
    const reel = seenChannel ? liveFrameReel(seenChannel) : undefined;
    return reel && reel.frames.length > 0 ? reel.at : 0;
  }, [seenChannel]);
  const seenAt = useSyncExternalStore(subscribeReel, readReel);
  const reelShown = seenAt > 0;
  const [seenLead, seenTail] = t("liveTv.lastSeen").split("{time}");
  const seenClock = seenTail === undefined ? null : <Text style={{ color: accent }}>{formatClock(seenAt)}</Text>;
  const handleLabelLayout = useCallback((event: LayoutChangeEvent) => labelWidth.setValue(event.nativeEvent.layout.width), [labelWidth]);
  const pin = useMemo(() => pinOffset(scrollX, left, width, labelWidth), [scrollX, left, width, labelWidth]);
  const pinStyle = useMemo(() => ({ transform: [{ translateX: pin }] }), [pin]);
  // TV: the focusable is the cell's stretch on screen, so the focus engine reveals a cell cut by the right edge
  // in its own scroll and never scrolls for a cell cut by the left one.
  const spanStyle = useMemo(() => {
    if (!IS_TV) return undefined;
    const { translateX, scaleX } = visibleSpan(scrollX, left, width, viewportWidth || width);
    return { transform: [{ translateX }, { scaleX }] };
  }, [scrollX, left, width, viewportWidth]);
  // A playing cell's scrim sits under its reel, outside the label: the label's width reaches it as a scale on a 1pt body.
  const reelScrimStyles = useMemo(
    () =>
      reelShown && !standIn
        ? {
            body: { transform: [{ translateX: RNAnimated.add(pin, RNAnimated.multiply(labelWidth, 0.5)) }, { scaleX: labelWidth }] },
            tail: { transform: [{ translateX: RNAnimated.add(pin, labelWidth) }] },
          }
        : undefined,
    [reelShown, standIn, pin, labelWidth],
  );
  // A no-listings cell runs the whole window: its ring frames the stretch on screen and rides the scroll like the label.
  const ringStyle = useMemo(() => {
    if (!focused || !standIn || !viewportWidth) return undefined;
    const ringWidth = Math.min(width + 2, viewportWidth);
    return { right: "auto" as const, width: ringWidth, transform: [{ translateX: pinOffset(scrollX, left, width, new RNAnimated.Value(ringWidth - 2)) }] };
  }, [focused, standIn, viewportWidth, scrollX, left, width]);
  const programId = program.Id;
  const handleRef = useCallback(
    (node: ViewInstance | null) => {
      if (!IS_TV || !onHandle || !programId) return;
      onHandle(programId, node ? (findNodeHandle(node) ?? undefined) : undefined, node);
    },
    [onHandle, programId],
  );
  const handleFocus = useCallback(() => {
    setFocused(true);
    onFocus?.(program);
  }, [onFocus, program]);
  const handleBlur = useCallback(() => {
    setFocused(false);
    onBlur?.(program);
  }, [onBlur, program]);
  // Phone: a touch that travels before it lifts is a drag or a palm, not a tap.
  const pressStartRef = useRef<{ pageX: number; pageY: number } | null>(null);
  const pressIn = useCallback((event: GestureResponderEvent) => {
    pressStartRef.current = { pageX: event.nativeEvent.pageX, pageY: event.nativeEvent.pageY };
  }, []);
  const press = useCallback(
    (event?: GestureResponderEvent) => {
      const start = pressStartRef.current;
      pressStartRef.current = null;
      if (!IS_TV && movedPastTap(start, event?.nativeEvent)) return;
      onPress(program);
    },
    [onPress, program],
  );
  const longPress = useCallback(() => onLongPress(program), [onLongPress, program]);
  const detailsAction = useMemo(() => namedAction("details", t("info.details"), longPress), [longPress]);

  const cellStyle = [styles.cell, standIn && styles.cellQuiet, { left, width, height }];
  const accessibilityLabel = episodeTitle ? `${episodeTitle}, ${programName}` : programName;
  const lines = (
    <>
      {/* Moves with the label, so it costs no animated node of its own. A playing cell's lies under its reel instead. */}
      {!standIn && !reelShown ? (
        <View style={styles.scrim} pointerEvents="none" testID="guide-cell-scrim">
          <View style={[styles.scrimTail, { width }]} testID="guide-cell-scrim-tail" />
        </View>
      ) : null}
      {standInChannel ? (
        <GuideCellQuietLine channelId={standInChannel} channelName={channelName} favorite={favorite} programName={programName} episodeTitle={episodeTitle} focused={focused} seenAt={seenAt} />
      ) : (
        <View style={styles.text}>
          <View style={styles.titleRow}>
            {recording ? <View style={styles.recordingDot} testID="guide-cell-recording" /> : null}
            {recording === "series" ? <Ionicons name="repeat" size={IS_TV ? 20 : 13} color={COLORS.DESTRUCTIVE_SOFT} testID="guide-cell-series" /> : null}
            {favorite ? <Ionicons name="heart" size={IS_TV ? 20 : 13} color={accent} testID="guide-cell-favorite" /> : null}
            {/* One title row: the channel, then the episode, the show name trailing dim. */}
            <Text style={[styles.title, past && styles.textPast]} numberOfLines={1}>
              {lead}
              {episodeTitle && !sameAsChannel(programName) ? <Text style={styles.titleTrail}>{`  ·  ${programName}`}</Text> : null}
            </Text>
          </View>
          {/* Grabbed frames lead the slot line with their clock time; the slot follows unchanged. */}
          {reelShown ? (
            <Text style={styles.meta} numberOfLines={1}>
              {seenLead}
              {seenClock}
              {seenTail}
              {meta ? "  ·  " : null}
              {meta}
            </Text>
          ) : (
            <Text style={styles.meta} numberOfLines={1}>
              {meta}
            </Text>
          )}
        </View>
      )}
    </>
  );
  const body = (
    <>
      {/* Inside the focus ring's band, so focus only recolours a frame every cell already leaves clear. */}
      <View style={styles.band} pointerEvents="none" testID="guide-cell-band">
        {reelScrimStyles ? (
          <View style={styles.reelScrimClip} pointerEvents="none" testID="guide-cell-reel-scrim-clip">
            <RNAnimated.View style={[styles.reelScrim, reelScrimStyles.body]} testID="guide-cell-reel-scrim" />
            <RNAnimated.View style={[styles.reelScrimTail, { width }, reelScrimStyles.tail]} />
          </View>
        ) : null}
        {/* A row in view wears its reel whenever a burst exists, resting faded and brightening on the row's
            focus. A programme gets the compact strip only while it airs: history under a future slot would lie. */}
        {seenChannel ? (
          <View style={styles.reelClip} pointerEvents="none">
            <GuideFocusReel channelId={seenChannel} left={left} width={width} cellHeight={height} scrollX={scrollX} viewportWidth={viewportWidth} active={focused || cardFocused} compact={!standIn} />
          </View>
        ) : null}
      </View>
      {/* Before the label in the tree, so it never sits over the focusable (tvOS occlusion). */}
      {focused ? <RNAnimated.View style={[styles.focusRing, { borderColor: accent }, ringStyle]} pointerEvents="none" testID="guide-cell-ring" /> : null}
      {/* Clipped inside the border: a one-sided border draws behind the cell's children, and the scrim's fade runs past the label. */}
      <View style={styles.labelClip} pointerEvents="box-none" testID="guide-cell-label-clip">
        {IS_TV ? (
          <RNAnimated.View onLayout={handleLabelLayout} style={[styles.label, pinStyle]} pointerEvents="none" testID="guide-cell-label">
            {lines}
          </RNAnimated.View>
        ) : (
          <AnimatedPressable
            ref={handleRef}
            onPressIn={pressIn}
            onPress={press}
            onLongPress={longPress}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onLayout={handleLabelLayout}
            isTVSelectable
            nextFocusUp={nextFocusUp}
            nextFocusDown={nextFocusDown}
            tvParallaxProperties={{ enabled: false }}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            style={[styles.label, pinStyle]}>
            {lines}
          </AnimatedPressable>
        )}
        {/* Last in the clip, so nothing sits over it (tvOS occlusion). An empty body: the label under it reads. */}
        {IS_TV ? (
          <AnimatedPressable
            ref={handleRef}
            onPress={press}
            onLongPress={longPress}
            onFocus={handleFocus}
            onBlur={handleBlur}
            isTVSelectable
            nextFocusUp={nextFocusUp}
            nextFocusDown={nextFocusDown}
            tvParallaxProperties={{ enabled: false }}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            {...detailsAction}
            style={[styles.focusable, spanStyle]}
            testID="guide-cell-focusable"
          />
        ) : null}
      </View>
    </>
  );
  // TV: the body over the label is the only focusable, so no press can reach the cell itself.
  return IS_TV ? (
    <View collapsable={false} style={cellStyle}>
      {body}
    </View>
  ) : (
    <Pressable
      isTVSelectable={false}
      onPressIn={pressIn}
      onPress={press}
      onLongPress={longPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      {...detailsAction}
      style={cellStyle}>
      {body}
    </Pressable>
  );
}

export const GuideCell = React.memo(GuideCellComponent);

const styles = StyleSheet.create({
  // The right line is the cell's own; the bottom line is the row's, in the 1px strip below the
  // cell, so the focus guide nextFocusDown places there has it to itself.
  cell: {
    position: "absolute",
    top: 0,
    backgroundColor: COLORS.SURFACE,
    borderRightWidth: 1,
    borderColor: GRID_LINE,
  },
  // Its own view, not the cell's border (that would nudge the label), spanning both grid lines so it
  // meets the ruler's marks; the cell leaves it unclipped for the previous cell's line.
  focusRing: {
    position: "absolute",
    top: 0,
    left: -1,
    right: -1,
    bottom: 0,
    borderWidth: RING_WIDTH,
  },
  labelClip: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: "hidden",
  },
  // The focus body: a point wide, scaled out to the cell's stretch on screen.
  focusable: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: -0.5,
    width: 1,
  },
  // Full cell height so a vertical move reveals the whole row; only as wide as its text.
  label: {
    alignSelf: "flex-start",
    height: "100%",
    maxWidth: "100%",
    paddingLeft: LABEL_PAD_LEFT,
    paddingRight: LABEL_PAD_RIGHT,
    // The same band above the title on every row, so the text lines up.
    paddingTop: IS_TV ? 18 : 11,
  },
  text: {
    gap: IS_TV ? 4 : 2,
  },
  // The cell inside the focus ring's lines: its paint stays here, focused or not.
  band: {
    position: "absolute",
    top: RING_WIDTH,
    bottom: RING_WIDTH,
    left: RING_WIDTH - 1,
    right: 0,
    overflow: "hidden",
  },
  // The floor under the label inside the ring's band, trailing off across a cell's width.
  scrim: {
    position: "absolute",
    top: RING_WIDTH,
    bottom: RING_WIDTH,
    left: RING_WIDTH - 1,
    right: 0,
    backgroundColor: COLORS.SURFACE,
  },
  scrimTail: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: "100%",
    experimental_backgroundImage: SCRIM_FADE,
  },
  reelScrimClip: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: "hidden",
  },
  // A 1pt body centred on the cell's left edge, scaled to the label's width and slid right by half of it.
  reelScrim: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: -0.5,
    width: 1,
    backgroundColor: COLORS.SURFACE,
  },
  reelScrimTail: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    experimental_backgroundImage: SCRIM_FADE,
  },
  meta: {
    color: COLORS.TEXT_TERTIARY,
    fontSize: IS_TV ? 17 : 10,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: IS_TV ? 8 : 5,
  },
  title: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: IS_TV ? 24 : 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  titleTrail: {
    color: COLORS.TEXT_TERTIARY,
    fontSize: IS_TV ? 17 : 10,
    fontWeight: "400",
  },
  // A colour, not an opacity: the trailing show name keeps its own 4.5:1 grey.
  textPast: {
    color: COLORS.TEXT_SECONDARY,
  },
  cellQuiet: {
    backgroundColor: COLORS.SURFACE_SUNKEN,
  },
  reelClip: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: "hidden",
  },
  recordingDot: {
    width: IS_TV ? 12 : 8,
    height: IS_TV ? 12 : 8,
    borderRadius: DESIGN.BORDER_RADIUS_ROUND,
    backgroundColor: COLORS.DESTRUCTIVE,
  },
});
