import { GlassSurface } from "@/components/glass-surface";
import { INFO_PILL_RADIUS, pageViewerStyles } from "@/components/page-viewer";
import { SfSymbolIcon } from "@/components/sf-symbol-icon";
import { useCardPalette } from "@/hooks/useCardPalette";
import React from "react";
import { StyleSheet, Text } from "react-native";

interface RemoteHintPillProps {
  /** SF Symbol of the remote button. */
  symbol: string;
  label: string;
  /** The setting's current value, drawn after the label. */
  value?: string;
  tintColor: string;
}

/** The viewer's info pill at the top of the screen: a remote button and what it does. */
export function RemoteHintPill({ symbol, label, value, tintColor }: RemoteHintPillProps) {
  const { accent } = useCardPalette();
  return (
    <GlassSurface style={[pageViewerStyles.infoPill, styles.top]} radius={INFO_PILL_RADIUS} tintColor={tintColor} pointerEvents="none">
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
