import { GROUP_CELL_HEIGHT, HUD_CELL_BACKGROUND } from "@/components/live-tv/guide-group-cell";
import { RecordingPulse } from "@/components/live-tv/recording-pulse";
import { SfSymbolIcon } from "@/components/sf-symbol-icon";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { t } from "@/services/i18n";
import React, { useState } from "react";
import type { NativeStackHeaderItemButton } from "expo-router";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View, type ViewInstance } from "react-native";

const IS_TV = Platform.isTV;
/** The symbol names the phone's native bar items accept; the TV cells draw the same names. */
type HeaderSymbolName = Extract<NonNullable<NativeStackHeaderItemButton["icon"]>, { type: "sfSymbol" }>["name"];
export const HUD_ACTION_ICON = IS_TV ? 32 : 23;
const ICON = HUD_ACTION_ICON;
const WEIGHT = "bold";
/** Recordings, and Multiview, in the phone's native bar and the TV corner alike. */
export const RECORDINGS_SYMBOL: HeaderSymbolName = "recordingtape";
export const MULTIVIEW_SYMBOL: HeaderSymbolName = "rectangle.3.group";

interface HudActionProps {
  icon: React.ReactNode;
  label: string;
  onPress: () => void;
  /** Stays focusable so TV focus is never ejected; presses drop. */
  disabled?: boolean;
  forwardedRef?: (node: ViewInstance | null) => void;
  /** Draws the label beside the icon, as a group cell draws its name. */
  titled?: boolean;
  /** Rounds the bottom-left corner to the card's it sits in; the focus ring follows. */
  bottomLeftRadius?: number;
  /** TV: the node Up lands on when nothing sits straight above the cell. */
  nextFocusUp?: number;
  hasTVPreferredFocus?: boolean;
}

/** One frosted-black cell of the band's corner, square-cornered and band-tall; focus draws the cells' accent ring. */
export function HudAction({ icon, label, onPress, disabled, forwardedRef, titled, bottomLeftRadius, nextFocusUp, hasTVPreferredFocus }: HudActionProps) {
  const [focused, setFocused] = useState(false);
  const { accent } = useCardPalette();
  const rounded = bottomLeftRadius !== undefined && { borderBottomLeftRadius: bottomLeftRadius };
  return (
    <View style={[styles.tile, rounded, rounded && styles.tileClip]}>
      <Pressable
        ref={forwardedRef}
        onPress={disabled ? undefined : onPress}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        isTVSelectable
        nextFocusUp={nextFocusUp}
        hasTVPreferredFocus={hasTVPreferredFocus}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled: disabled === true }}
        tvParallaxProperties={{ enabled: false }}
        style={[styles.hit, titled && styles.hitTitled]}>
        {focused ? <View style={[styles.focusRing, rounded, { borderColor: accent }]} pointerEvents="none" /> : null}
        {icon}
        {titled ? (
          <Text style={styles.title} numberOfLines={1}>
            {label}
          </Text>
        ) : null}
      </Pressable>
    </View>
  );
}

interface GuideCornerActionsProps {
  /** The Channels cell wears the filled filter mark while a filter holds the channels. */
  filtered: boolean;
  onChannels: () => void;
  /** Absent with fewer than two channels: there is no Multiview to open. */
  onMultiview?: () => void;
  onRecordings: () => void;
  /** Reloads the server's listings and re-downloads the external guides. */
  onRefreshGuide: () => void;
  /** True while the guide is already working: the refresh cell drops presses and spins. */
  refreshing?: boolean;
  /** A recording is in progress: the Recordings glyph turns red and breathes. */
  recording?: boolean;
  /** The first cell's node, the guide cells' fallback Up target. */
  onFirstRef?: (node: ViewInstance | null) => void;
  /** TV: the Channels cell claims focus as the screen opens. */
  claimFocus?: boolean;
}

/** Channels, Multiview, Recordings and the guide refresh: equal frosted cells spanning the band's corner. */
export function GuideCornerActions({ filtered, onChannels, onMultiview, onRecordings, onRefreshGuide, refreshing, recording, onFirstRef, claimFocus }: GuideCornerActionsProps) {
  const { accent } = useCardPalette();
  return (
    <View style={styles.row}>
      <HudAction
        forwardedRef={onFirstRef}
        hasTVPreferredFocus={claimFocus}
        label={t("liveTv.channels")}
        onPress={onChannels}
        icon={<SfSymbolIcon name={filtered ? "line.3.horizontal.decrease.circle.fill" : "square.grid.2x2"} size={ICON} color={accent} weight={WEIGHT} />}
      />
      {onMultiview ? <HudAction label={t("liveTv.multiview")} onPress={onMultiview} icon={<SfSymbolIcon name={MULTIVIEW_SYMBOL} size={ICON} color={accent} weight={WEIGHT} />} /> : null}
      <HudAction
        label={t("liveTv.recordings")}
        onPress={onRecordings}
        icon={
          <RecordingPulse active={!!recording}>
            <SfSymbolIcon name={RECORDINGS_SYMBOL} size={ICON} color={recording ? COLORS.DESTRUCTIVE : accent} weight={WEIGHT} />
          </RecordingPulse>
        }
      />
      <HudAction
        label={t("liveTv.guideRefresh")}
        onPress={onRefreshGuide}
        disabled={refreshing}
        icon={refreshing ? <ActivityIndicator size="small" color={accent} /> : <SfSymbolIcon name="arrow.clockwise" size={ICON} color={accent} weight={WEIGHT} />}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  // The corner's cells split its width evenly and meet edge to edge: one surface with the groups.
  row: {
    flexDirection: "row",
    alignSelf: "stretch",
  },
  tile: {
    flex: 1,
    height: GROUP_CELL_HEIGHT,
    backgroundColor: HUD_CELL_BACKGROUND,
  },
  hit: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  // A group cell's padding and gap, so the titled action reads as one more cell.
  hitTitled: {
    flexDirection: "row",
    gap: IS_TV ? 10 : 6,
    paddingHorizontal: IS_TV ? 26 : 14,
  },
  tileClip: {
    overflow: "hidden",
  },
  title: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: IS_TV ? 24 : 14,
    fontWeight: "600",
  },
  // The program cells' focus mark.
  focusRing: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderWidth: IS_TV ? 2 : 1,
  },
});
