import { GlassSurface } from "@/components/glass-surface";
import { RecordingPulse } from "@/components/live-tv/recording-pulse";
import { INFO_PILL_RADIUS, pageViewerStyles } from "@/components/page-viewer";
import { READER_CHROME_TINT, RemoteHintPill } from "@/components/remote-hint-pill";
import { CARD_FOCUS, RAISED_EDGE } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useLiveClip, useLiveFrame } from "@/hooks/useLiveFrame";
import { useChannelRecording } from "@/hooks/useRecordingStatus";
import { t } from "@/services/i18n";
import { posterSource } from "@/services/itemArtwork";
import { LIVE_FRAME_TRANSITION_MS } from "@/services/liveFrames";
import type { JellyfinItem, JellyfinProgram } from "@/types/jellyfin";
import { cleanLabel } from "@/utils/cleanLabel";
import { durationLabel, programTimes } from "@/utils/guide";
import { Ionicons } from "@expo/vector-icons";
import { LiveClipView, type MultiviewRect } from "@keiver/tomo-live";
import { Image } from "expo-image";
import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, StyleSheet, Text, TouchableOpacity, View, type NativeSyntheticEvent } from "react-native";

const IS_TV = Platform.isTV;
/** The title's glyphs, as tall as its text. */
const TITLE_TEXT = IS_TV ? 22 : 15;
/** The title's distance from the spot's top and left edges, the Play/Pause hint's from its corner. */
const TITLE_INSET = 12;

interface MultiviewTileProps {
  channel: JellyfinItem;
  rect: MultiviewRect;
  /** The tile plays with sound. */
  main: boolean;
  /** The tile's live session, null while it shows its clip or picture. */
  liveUrl: string | null;
  /** The channel could not be opened live: the tile says so softly over its picture. */
  failed?: boolean;
  /** False while the screen is covered: the tile lets its player go. */
  visible: boolean;
  /** The programme airing, for the label; past its end it is not shown. */
  program?: Pick<JellyfinProgram, "Name" | "StartDate" | "EndDate"> | null;
  nowMs: number;
  hasTVPreferredFocus?: boolean;
  onSelect: (channelId: string) => void;
  /** The tile's player failed, or none was free for its live session. */
  onFailed: (channelId: string) => void;
  onLongPress?: (channelId: string) => void;
  /** The app's player plays this spot over it: no player of its own, and the label's speaker follows that player. */
  inPlayer?: { playing: boolean };
  /** Drawn over the app's player instead: the label, ring and buttons on a clear tile, no picture of its own. */
  overlay?: { actions: React.ReactNode };
  /** Apple TV: the focused spot names the Play/Pause key's action in its corner. */
  hint?: string | null;
  /** False hides the title. */
  titled?: boolean;
  /** Apple TV: the spot takes focus each time this changes to a number above 0. */
  focusToken?: number;
}

/** A programme's name and time left while it airs, the time left alone when it is named as `channelName`; null outside it. */
export function airingLine(program: Pick<JellyfinProgram, "Name" | "StartDate" | "EndDate"> | null | undefined, nowMs: number, channelName?: string): string | null {
  if (!program?.Name) return null;
  const { startMs, endMs } = programTimes(program);
  if (!(startMs <= nowMs && nowMs < endMs)) return null;
  const name = cleanLabel(program.Name);
  const left = t("liveTv.timeLeft").replace("{time}", durationLabel(endMs - nowMs));
  return channelName !== undefined && name.trim().toLowerCase() === channelName.trim().toLowerCase() ? left : `${name} · ${left}`;
}

/** One multiview spot: its live session when it has one, else its clip, else its picture, else the channel's logo, under its name and programme. */
function MultiviewTileComponent({
  channel,
  rect,
  main,
  liveUrl,
  failed,
  visible,
  program,
  nowMs,
  hasTVPreferredFocus,
  onSelect,
  onFailed,
  onLongPress,
  inPlayer,
  overlay,
  hint,
  titled = true,
  focusToken = 0,
}: MultiviewTileProps) {
  const { accent } = useCardPalette();
  const frame = useLiveFrame(channel.Id);
  const clip = useLiveClip(channel.Id);
  const [focused, setFocused] = useState(false);
  const touchable = useRef<React.ComponentRef<typeof TouchableOpacity>>(null);
  useEffect(() => {
    if (focusToken > 0) (touchable.current as unknown as { requestTVFocus?: () => void } | null)?.requestTVFocus?.();
  }, [focusToken]);
  const handlePress = useCallback(() => onSelect(channel.Id), [onSelect, channel.Id]);
  const handleLongPress = useCallback(() => onLongPress?.(channel.Id), [onLongPress, channel.Id]);
  const handleFailed = useCallback(() => onFailed(channel.Id), [onFailed, channel.Id]);
  const recording = useChannelRecording(channel.Id);
  const played = !!inPlayer || !!overlay;
  const live = !!liveUrl || played;
  // The app's player draws this spot: the tile keeps its picture under it for the moments the player is parked.
  const uri = visible && !played ? (liveUrl ?? clip?.uri ?? null) : visible && inPlayer && !inPlayer.playing ? (clip?.uri ?? null) : null;
  // The session its player reported playing; the sound spot shows a spinner until its own session plays.
  const [playingUri, setPlayingUri] = useState<string | null>(null);
  const handlePlaying = useCallback((event: NativeSyntheticEvent<{ playing: boolean }>) => setPlayingUri(event.nativeEvent.playing ? uri : null), [uri]);
  const sounding = main && live && (played ? !!inPlayer?.playing || !!overlay : playingUri === uri);
  // The tile is on its looping preview clip, not a live session: its picture is stale.
  const looping = uri !== null && uri === clip?.uri;
  const name = cleanLabel(channel.Name ?? "");
  const airing = airingLine(program, nowMs, name);
  // Touch screens have no focus: the spot with the sound wears the ring Apple TV gives the focused spot.
  const ringed = focused || (!IS_TV && main);
  const logo = frame ? undefined : posterSource(channel, 300);
  const titleColor = main ? accent : COLORS.TEXT_PRIMARY;
  return (
    <TouchableOpacity
      ref={touchable}
      onPress={handlePress}
      onLongPress={onLongPress ? handleLongPress : undefined}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      activeOpacity={0.95}
      hasTVPreferredFocus={hasTVPreferredFocus}
      accessibilityRole="button"
      accessibilityLabel={[name, airing].filter(Boolean).join(", ")}
      style={[styles.tile, overlay && styles.clear, { left: rect.x, top: rect.y, width: rect.width, height: rect.height }]}>
      {overlay ? null : frame ? null : logo ? (
        <Image source={logo} style={styles.logo} contentFit="contain" cachePolicy="memory-disk" />
      ) : (
        <View style={[styles.logo, styles.glyph]} pointerEvents="none">
          <Ionicons name="tv-outline" size={IS_TV ? 64 : 28} color={COLORS.TEXT_SECONDARY} />
        </View>
      )}
      {frame && !overlay ? <Image source={frame} style={StyleSheet.absoluteFill} contentFit="cover" transition={LIVE_FRAME_TRANSITION_MS} cachePolicy="none" /> : null}
      {uri !== null ? <LiveClipView uri={uri} live={!played && live} muted={!main || played} onFailed={handleFailed} onPlaying={handlePlaying} style={StyleSheet.absoluteFill} /> : null}
      {overlay ? overlay.actions : null}
      {failed && !live ? (
        <View style={styles.warn} pointerEvents="none" testID="multiview-tile-warn">
          <View style={styles.warnNote}>
            <Ionicons name="alert-circle-outline" size={IS_TV ? 26 : 16} color={COLORS.ACCENT_DIM} />
            <Text style={styles.warnText} numberOfLines={2}>
              {t("liveTv.multiviewCannotPlay")}
            </Text>
          </View>
        </View>
      ) : null}
      <View style={[styles.edge, ringed && styles.edgeFocused]} pointerEvents="none" />
      {ringed ? <View style={[styles.focusRing, { borderColor: accent }]} pointerEvents="none" /> : null}
      {titled ? (
        <GlassSurface style={[pageViewerStyles.infoPill, styles.title, { maxWidth: rect.width - 2 * TITLE_INSET }]} radius={INFO_PILL_RADIUS} tintColor={READER_CHROME_TINT} pointerEvents="none">
          {sounding ? (
            <Ionicons name="volume-high" size={TITLE_TEXT} color={titleColor} />
          ) : main && live ? (
            <View style={styles.loading} testID="multiview-tile-loading">
              <ActivityIndicator size="small" color={titleColor} style={styles.spinner} />
            </View>
          ) : looping ? (
            <Ionicons name="repeat" size={TITLE_TEXT} color={COLORS.TEXT_SECONDARY} testID="multiview-tile-loop" />
          ) : null}
          {recording ? (
            <RecordingPulse active>
              <View style={styles.recordingDot} testID="multiview-tile-recording" />
            </RecordingPulse>
          ) : null}
          <Text style={[pageViewerStyles.infoName, { color: titleColor }]} numberOfLines={1}>
            {[name, main ? airing : null].filter(Boolean).join(" · ")}
          </Text>
        </GlassSurface>
      ) : null}
      {hint && focused ? <RemoteHintPill symbol="playpause.fill" label={hint} tintColor={READER_CHROME_TINT} style={styles.hint} /> : null}
    </TouchableOpacity>
  );
}

export const MultiviewTile = memo(MultiviewTileComponent);

const styles = StyleSheet.create({
  tile: {
    position: "absolute",
    overflow: "hidden",
    backgroundColor: COLORS.MEDIA_BACKGROUND,
  },
  clear: {
    backgroundColor: "transparent",
  },
  recordingDot: {
    width: TITLE_TEXT * 0.75,
    height: TITLE_TEXT * 0.75,
    borderRadius: TITLE_TEXT * 0.375,
    backgroundColor: COLORS.DESTRUCTIVE,
  },
  // Over the picture, inside the spot: focus takes no space, so the lines between spots stay 2 pt.
  // The Live TV grid card's lit edge, square; under the focus ring it would read as a second ring.
  edge: {
    ...StyleSheet.absoluteFill,
    boxShadow: RAISED_EDGE,
  },
  edgeFocused: {
    boxShadow: "none",
  },
  title: {
    top: TITLE_INSET,
    left: TITLE_INSET,
    bottom: "auto",
    alignSelf: "flex-start",
  },
  // The speaker icon's slot; the spinner is drawn inside it.
  loading: {
    width: TITLE_TEXT,
    height: TITLE_TEXT,
    alignItems: "center",
    justifyContent: "center",
  },
  spinner: {
    transform: [{ scale: IS_TV ? 0.5 : 0.7 }],
  },
  focusRing: {
    ...StyleSheet.absoluteFill,
    borderWidth: CARD_FOCUS.BORDER_WIDTH_FOCUSED,
  },
  logo: {
    position: "absolute",
    left: "25%",
    right: "25%",
    top: "20%",
    bottom: "35%",
  },
  warn: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "flex-end",
    paddingBottom: IS_TV ? 24 : 10,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  warnNote: {
    maxWidth: "90%",
    flexDirection: "row",
    alignItems: "center",
    gap: IS_TV ? 10 : 6,
  },
  warnText: {
    flexShrink: 1,
    color: COLORS.TEXT_BRIGHT,
    fontSize: IS_TV ? 22 : 12,
  },
  hint: {
    top: "auto",
    right: 12,
    bottom: 12,
  },
  glyph: {
    alignItems: "center",
    justifyContent: "center",
  },
});
