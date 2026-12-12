import { GlassSurface } from "@/components/glass-surface";
import { CONTROL_TINT } from "@/components/glass-icon-button";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";

interface PageTurnControlsProps {
  previousLabel: string;
  nextLabel: string;
  canGoBack: boolean;
  canGoForward: boolean;
  onPrevious: () => void;
  onNext: () => void;
  left: number;
  right: number;
}

/** Touch buttons and non-focusable TV hints share the viewer's fading chrome layer. */
export function PageTurnControls({ previousLabel, nextLabel, canGoBack, canGoForward, onPrevious, onNext, left, right }: PageTurnControlsProps) {
  const { accent } = useCardPalette();
  const size = Platform.isTV ? 64 : 44;
  const control = (direction: "back" | "forward", label: string, enabled: boolean, onPress: () => void) => {
    const surface = (
      <GlassSurface style={[styles.circle, { width: size, height: size }]} radius={size / 2} tintColor={CONTROL_TINT} interactive={!Platform.isTV && enabled}>
        <Ionicons name={direction === "back" ? "chevron-back" : "chevron-forward"} size={Platform.isTV ? 32 : 24} color={enabled ? accent : COLORS.TEXT_SECONDARY} />
      </GlassSurface>
    );
    return Platform.isTV ? (
      <View accessible={false}>{surface}</View>
    ) : (
      <Pressable onPress={onPress} disabled={!enabled} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !enabled }} hitSlop={10}>
        {surface}
      </Pressable>
    );
  };

  return (
    <View style={[styles.row, { left, right, marginTop: -size / 2 }]} pointerEvents={Platform.isTV ? "none" : "box-none"} accessibilityElementsHidden={Platform.isTV}>
      {control("back", previousLabel, canGoBack, onPrevious)}
      {control("forward", nextLabel, canGoForward, onNext)}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    position: "absolute",
    top: "50%",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  circle: {
    justifyContent: "center",
    alignItems: "center",
  },
});
