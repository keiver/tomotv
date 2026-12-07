import { CONTROL_TINT } from "@/components/glass-icon-button";
import { GlassSurface } from "@/components/glass-surface";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import React from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";

const HEIGHT = 44;
const HALF_WIDTH = 50;

interface TextSizePillProps {
  smallerLabel: string;
  biggerLabel: string;
  canSmaller: boolean;
  canBigger: boolean;
  onSmaller: () => void;
  onBigger: () => void;
  /** Placement only. */
  style?: StyleProp<ViewStyle>;
}

/** One glass pill, two halves: a small A steps the text down, a large A steps it up. */
export function TextSizePill({ smallerLabel, biggerLabel, canSmaller, canBigger, onSmaller, onBigger, style }: TextSizePillProps) {
  const { accent } = useCardPalette();
  const half = (label: string, enabled: boolean, onPress: () => void, glyph: typeof styles.small) => (
    <Pressable
      style={styles.half}
      onPress={onPress}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !enabled }}
      hitSlop={{ top: 10, bottom: 10 }}>
      <Text style={[glyph, { color: enabled ? accent : COLORS.TEXT_SECONDARY }]}>A</Text>
    </Pressable>
  );
  return (
    <View style={[styles.pill, style]}>
      <GlassSurface style={StyleSheet.absoluteFill} radius={HEIGHT / 2} tintColor={CONTROL_TINT} pointerEvents="none" />
      {half(smallerLabel, canSmaller, onSmaller, styles.small)}
      {half(biggerLabel, canBigger, onBigger, styles.big)}
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: "row",
    width: HALF_WIDTH * 2,
    height: HEIGHT,
  },
  half: {
    width: HALF_WIDTH,
    height: HEIGHT,
    justifyContent: "center",
    alignItems: "center",
  },
  small: {
    fontSize: 15,
    fontWeight: "600",
  },
  big: {
    fontSize: 22,
    fontWeight: "600",
  },
});
