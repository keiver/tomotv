import { CardCornerScrim } from "@/components/card-corner-scrim";
import { MultiviewPreviewBadge } from "@/components/live-tv/multiview-preview-badge";
import { CARD_FOCUS, RAISED_EDGE } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useLiveFrame } from "@/hooks/useLiveFrame";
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

interface MultiviewTileProps {
  channel: JellyfinItem;
  rect: MultiviewRect;
  /** The tile plays with sound. */
  main: boolean;
  /** The tile's live session, null while it has none. */
  liveUrl: string | null;
  /** The channel could not be opened live: the tile says so softly over its picture. */
  failed?: boolean;
  /** False while the screen is covered: the tile lets its player go. */
  visible: boolean;
  /** The programme airing, for the accessibility label; past its end it is left out. */
  program?: Pick<JellyfinProgram, "Name" | "StartDate" | "EndDate"> | null;
  nowMs: number;
  hasTVPreferredFocus?: boolean;
  onSelect: (channelId: string) => void;
  /** The tile's player failed, or none was free for its live session. */
  onFailed: (channelId: string) => void;
  onLongPress?: (channelId: string) => void;
  /** The app's player plays this spot over it: no player of its own. */
  inPlayer?: { playing: boolean };
  /** Drawn over the app's player instead: the ring and buttons on a clear tile, no picture of its own. */
  overlay?: { actions: React.ReactNode };
  /** The tile's live session is on its way: a spinner until it arrives. */
  opening?: boolean;
  /** A layout spot: the channel's logo until its live session first plays, a spinner whenever that session is not playing; never a still. */
  spot?: boolean;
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

/** One multiview tile. A spot: its live session, the channel's logo until that plays. A strip card: its picture, else the logo. */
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
  opening = false,
  spot = false,
  focusToken = 0,
}: MultiviewTileProps) {
  const { accent } = useCardPalette();
  const frame = useLiveFrame(channel.Id);
  const [focused, setFocused] = useState(false);
  const touchable = useRef<React.ComponentRef<typeof TouchableOpacity>>(null);
  useEffect(() => {
    if (focusToken > 0) (touchable.current as unknown as { requestTVFocus?: () => void } | null)?.requestTVFocus?.();
  }, [focusToken]);
  const handlePress = useCallback(() => onSelect(channel.Id), [onSelect, channel.Id]);
  const handleLongPress = useCallback(() => onLongPress?.(channel.Id), [onLongPress, channel.Id]);
  const handleFailed = useCallback(() => onFailed(channel.Id), [onFailed, channel.Id]);
  const played = !!inPlayer || !!overlay;
  const live = !!liveUrl || played;
  const uri = !visible || played ? null : liveUrl;
  // The session its player reported playing, and the one that has played at all.
  const [playingUri, setPlayingUri] = useState<string | null>(null);
  const [startedUri, setStartedUri] = useState<string | null>(null);
  const handlePlaying = useCallback(
    (event: NativeSyntheticEvent<{ playing: boolean }>) => {
      setPlayingUri(event.nativeEvent.playing ? uri : null);
      if (event.nativeEvent.playing) setStartedUri(uri);
    },
    [uri],
  );
  const playing = inPlayer ? inPlayer.playing : overlay ? true : uri !== null && playingUri === uri;
  const covered = spot && !overlay && (inPlayer ? !playing : uri === null || startedUri !== uri);
  // This uri has played at least once: the spinner is for the opening, not for a session that already started.
  const startedHere = uri !== null && startedUri === uri;
  const waiting = !failed && !playing && !startedHere && (played || uri !== null || opening);
  const name = cleanLabel(channel.Name ?? "");
  const airing = airingLine(program, nowMs, name);
  // Touch screens have no focus: the spot with the sound wears the ring Apple TV gives the focused spot.
  const ringed = focused || (!IS_TV && main);
  const still = spot ? undefined : frame;
  // A scroll-list card showing a sampled still: its channel logo and a freshness mark sit over the picture.
  const preview = !!still && !overlay;
  const source = posterSource(channel, 300);
  const logo = source ? (
    <Image source={source} style={styles.logo} contentFit="contain" cachePolicy="memory-disk" />
  ) : (
    <View style={[styles.logo, styles.glyph]} pointerEvents="none">
      <Ionicons name="tv-outline" size={IS_TV ? 64 : 28} color={COLORS.TEXT_SECONDARY} />
    </View>
  );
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
      {overlay || spot || still ? null : logo}
      {still && !overlay ? <Image source={still} style={StyleSheet.absoluteFill} contentFit="cover" transition={LIVE_FRAME_TRANSITION_MS} cachePolicy="none" /> : null}
      {uri !== null ? <LiveClipView uri={uri} live={!played && live} muted={!main || played} onFailed={handleFailed} onPlaying={handlePlaying} style={StyleSheet.absoluteFill} /> : null}
      {covered ? (
        <View style={styles.cover} pointerEvents="none" testID="multiview-tile-logo">
          <View style={[StyleSheet.absoluteFill, waiting && styles.dim]}>{logo}</View>
        </View>
      ) : null}
      {waiting ? (
        <View style={styles.waiting} pointerEvents="none" testID="multiview-tile-waiting">
          <ActivityIndicator size={IS_TV ? 28 : 16} color={accent} />
        </View>
      ) : null}
      {preview ? (
        <>
          <View style={styles.previewBadge} pointerEvents="none">
            <MultiviewPreviewBadge channelId={channel.Id} />
          </View>
          {source ? (
            <>
              <CardCornerScrim corner="right" />
              <View style={styles.cornerLogo} pointerEvents="none" testID="multiview-tile-corner-logo">
                <Image source={source} style={styles.cornerLogoImage} contentFit="contain" cachePolicy="memory-disk" />
              </View>
            </>
          ) : null}
        </>
      ) : null}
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
  // Over the picture, inside the spot: focus takes no space, so the lines between spots stay 2 pt.
  // The Live TV grid card's lit edge, square; under the focus ring it would read as a second ring.
  edge: {
    ...StyleSheet.absoluteFill,
    boxShadow: RAISED_EDGE,
  },
  edgeFocused: {
    boxShadow: "none",
  },
  focusRing: {
    ...StyleSheet.absoluteFill,
    borderWidth: CARD_FOCUS.BORDER_WIDTH_FOCUSED,
  },
  cover: {
    ...StyleSheet.absoluteFill,
    backgroundColor: COLORS.MEDIA_BACKGROUND,
  },
  waiting: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
  // Dimmed under the opening spinner.
  dim: {
    opacity: 0.4,
  },
  previewBadge: {
    position: "absolute",
    top: IS_TV ? 10 : 6,
    left: IS_TV ? 10 : 6,
  },
  cornerLogo: {
    position: "absolute",
    top: IS_TV ? 10 : 6,
    right: IS_TV ? 10 : 6,
    width: IS_TV ? 56 : 32,
    height: IS_TV ? 30 : 18,
  },
  cornerLogoImage: {
    width: "100%",
    height: "100%",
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
  glyph: {
    alignItems: "center",
    justifyContent: "center",
  },
});
