import { GlassSurface } from "@/components/glass-surface";
import { INFO_PILL_RADIUS, pageViewerStyles } from "@/components/page-viewer";
import { SfSymbolIcon } from "@/components/sf-symbol-icon";
import { useCardPalette } from "@/hooks/useCardPalette";
import React from "react";
import { StyleSheet, Text, type StyleProp, type ViewStyle } from "react-native";

/** Darker than the photo viewer's material: book pages are white paper, and the pill has to read on them. */
export const READER_CHROME_TINT = "rgba(18, 18, 20, 0.55)";

interface RemoteHintPillProps {
  /** SF Symbol of the remote button. */
  symbol: string;
  label: string;
  /** The setting's current value, drawn after the label. */
  value?: string;
  tintColor: string;
  /** Where the pill sits, in place of the top of the screen. */
  style?: StyleProp<ViewStyle>;
}

/** The viewer's info pill, at the top of the screen unless placed: a remote button and what it does. */
export function RemoteHintPill({ symbol, label, value, tintColor, style }: RemoteHintPillProps) {
  const { accent } = useCardPalette();
  return (
    <GlassSurface style={[pageViewerStyles.infoPill, styles.top, style]} radius={INFO_PILL_RADIUS} tintColor={tintColor} pointerEvents="none">
      <SfSymbolIcon name={symbol} size={22} color={accent} />
      <Text style={pageViewerStyles.infoName}>{label}</Text>
      {!!value && <Text style={pageViewerStyles.infoCounter}>{value}</Text>}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  top: {
    bottom: "auto",
    top: 16,
  },
});
