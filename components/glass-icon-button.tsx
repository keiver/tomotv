import { GlassSurface, LIQUID_GLASS } from "@/components/glass-surface";
import { SystemGlassButton, type SystemSymbol } from "@/components/system-glass-button";
import { COLORS } from "@/constants/colors";
import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Platform, Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from "react-native";

const SIZE = 44;

type IconName = React.ComponentProps<typeof Ionicons>["name"];

/** The SF Symbol the system button draws for each glyph; a glyph with none keeps the glass view. */
const SYSTEM_SYMBOL: Partial<Record<IconName, SystemSymbol>> = {
  close: "xmark",
  "close-circle-outline": "xmark.circle",
  "contract-outline": "arrow.down.right.and.arrow.up.left",
  "expand-outline": "arrow.up.left.and.arrow.down.right",
  "radio-button-on": "record.circle",
  stop: "stop.fill",
  "volume-high-outline": "speaker.wave.2",
  "volume-mute-outline": "speaker.slash",
};

/**
 * Light enough that the photo still reads through the material. GlassSurface's default floor is
 * built for cards over a dark canvas; a control sitting on arbitrary artwork needs the glass to
 * stay glass, and the glyph carries its own contrast from the tint plus the material's dimming.
 */
export const CONTROL_TINT = "rgba(18, 18, 20, 0.30)";

interface GlassIconButtonProps {
  icon: IconName;
  onPress: () => void;
  accessibilityLabel: string;
  accessibilityHint?: string;
  /** Placement only (position/top/left/right). The circle itself is this component's. */
  style?: StyleProp<ViewStyle>;
  iconSize?: number;
  /** The circle's diameter; 44 by default. A smaller one keeps the hit slop's reach. */
  size?: number;
  /** The glyph's colour; the primary text colour by default. */
  color?: string;
  /** Words beside the glyph, in its colour: the circle becomes a capsule of the same height. */
  label?: string;
}

/**
 * Circular glass control for floating over full-screen media. On iOS 26 it is the system's
 * glass button with an SF Symbol; elsewhere GlassSurface draws it with the Ionicons glyph.
 */
export function GlassIconButton({ icon, onPress, accessibilityLabel, accessibilityHint, style, iconSize = 24, size = SIZE, color = COLORS.TEXT_PRIMARY, label }: GlassIconButtonProps) {
  const symbol = LIQUID_GLASS && !Platform.isTV ? SYSTEM_SYMBOL[icon] : undefined;
  if (symbol) {
    return <SystemGlassButton symbol={symbol} onPress={onPress} accessibilityLabel={accessibilityLabel} accessibilityHint={accessibilityHint} style={style} size={size} color={color} label={label} />;
  }
  const shape = label ? [styles.capsule, { height: size, paddingHorizontal: Math.round(size * 0.36) }] : [styles.circle, { width: size, height: size }];
  return (
    <Pressable style={style} onPress={onPress} accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityHint={accessibilityHint} hitSlop={10 + (SIZE - size) / 2}>
      <GlassSurface style={shape} radius={size / 2} tintColor={CONTROL_TINT} interactive>
        <Ionicons name={icon} size={iconSize} color={color} />
        {label ? (
          <Text style={[styles.label, { color, fontSize: Math.round(size * 0.4) }]} numberOfLines={1}>
            {label}
          </Text>
        ) : null}
      </GlassSurface>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Shape comes from GlassSurface's radius prop, not from here: a borderRadius or an overflow
  // in style masks the material instead of shaping it.
  circle: {
    justifyContent: "center",
    alignItems: "center",
  },
  capsule: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 6,
  },
  label: {
    fontWeight: "600",
  },
});
