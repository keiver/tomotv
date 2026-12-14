import { CloseOverlayButton } from "@/components/close-overlay-button";
import { GlassIconButton } from "@/components/glass-icon-button";
import { CARD_FOCUS } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { t } from "@/services/i18n";
import { withAlpha } from "@/utils/color";
import { THIS_DEVICE, type DeviceName } from "@/utils/hostEnvironment";
import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Platform, StyleSheet, View, type ViewStyle } from "react-native";

export const PINNED_CORNER_BUTTON = 38;

/** A playing channel's button diameter in the guide: 44 on Mac and iPad, 34 on iPhones narrower than 400pt, 38 otherwise. */
export function pinnedButtonSize(windowWidth: number, device: DeviceName = THIS_DEVICE): number {
  if (device !== "iPhone") return 44;
  return windowWidth < 400 ? 34 : PINNED_CORNER_BUTTON;
}

/** The accent glow round one of a playing channel's buttons. */
export function pinnedButtonGlow(accent: string, size: number): ViewStyle {
  return Platform.OS === "ios" ? { borderRadius: size / 2, boxShadow: `0 0 ${CARD_FOCUS.GLOW_RADIUS.phone * 2}px ${withAlpha(accent, CARD_FOCUS.GLOW_OPACITY)}` } : {};
}

export interface PinnedRecordButton {
  icon: React.ComponentProps<typeof Ionicons>["name"];
  label: string;
  /** Shown beside the glyph while a recording runs: Stop Recording. */
  text?: string;
  /** A recording runs on the channel: the glyph is red, and the accent otherwise. */
  recording: boolean;
  onPress: () => void;
}

interface PinnedCornerButtonsProps {
  /** The glyphs, in the theme's accent. */
  accent: string;
  muted: boolean;
  onToggleMute: () => void;
  /** Record or stop, when the account may record this channel. */
  record?: PinnedRecordButton | null;
  /** The picture's size button, where the picture has two sizes. */
  size?: { extended: boolean; onToggle: () => void };
  onClose?: () => void;
  /** From the picture's top and right edges. */
  inset: { top: number; right: number };
  /** The accent glow round the buttons, where nothing around them draws it already. */
  glow?: boolean;
  /** Each button's diameter; PINNED_CORNER_BUTTON by default. */
  buttonSize?: number;
}

/** The buttons in a playing channel's top corner: mute, record, and where the picture has them, its size and close. */
export function PinnedCornerButtons({ accent, muted, onToggleMute, record, size, onClose, inset, glow, buttonSize = PINNED_CORNER_BUTTON }: PinnedCornerButtonsProps) {
  const glowStyle = glow ? pinnedButtonGlow(accent, buttonSize) : undefined;
  const iconSize = Math.round(buttonSize / 2);
  return (
    <View style={[styles.corner, inset]} pointerEvents="box-none">
      <GlassIconButton
        icon={muted ? "volume-mute-outline" : "volume-high-outline"}
        iconSize={iconSize}
        size={buttonSize}
        color={accent}
        style={glowStyle}
        onPress={onToggleMute}
        accessibilityLabel={t(muted ? "liveTv.unmute" : "liveTv.mute")}
      />
      {record ? (
        <View testID="guide-pinned-record">
          <GlassIconButton
            icon={record.icon}
            iconSize={iconSize}
            size={buttonSize}
            color={record.recording ? COLORS.DESTRUCTIVE : accent}
            style={glowStyle}
            onPress={record.onPress}
            accessibilityLabel={record.label}
          />
        </View>
      ) : null}
      {size ? (
        <GlassIconButton
          icon={size.extended ? "contract-outline" : "expand-outline"}
          iconSize={iconSize}
          size={buttonSize}
          color={accent}
          style={glowStyle}
          onPress={size.onToggle}
          accessibilityLabel={t(size.extended ? "liveTv.smallerPicture" : "liveTv.largerPicture")}
        />
      ) : null}
      {onClose ? (
        <View testID="guide-pinned-close">
          <CloseOverlayButton onPress={onClose} color={accent} size={buttonSize} style={glowStyle} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  corner: {
    position: "absolute",
    flexDirection: "row",
    gap: 12,
  },
});
