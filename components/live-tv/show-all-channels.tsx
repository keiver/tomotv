import { GlassButton } from "@/components/glass-button";
import { SfSymbolIcon } from "@/components/sf-symbol-icon";
import { useCardPalette } from "@/hooks/useCardPalette";
import { t } from "@/services/i18n";
import { updateLiveTvPreferences } from "@/services/liveTvPreferences";
import React, { forwardRef, useCallback } from "react";
import { Platform, StyleSheet, View, type ViewInstance } from "react-native";

const IS_TV = Platform.isTV;

interface ShowAllChannelsProps {
  hasTVPreferredFocus?: boolean;
  /** TV: the native node Up from the button goes to. */
  nextFocusUp?: number;
}

/** The wall's empty filtered state: the filled filter symbol, one press lifts the filter. */
export const ShowAllChannels = forwardRef<ViewInstance, ShowAllChannelsProps>(function ShowAllChannels({ hasTVPreferredFocus = false, nextFocusUp }, ref) {
  const showAll = useCallback(() => updateLiveTvPreferences({ filter: "all" }), []);
  const { accent } = useCardPalette();
  return (
    <View style={styles.row}>
      <GlassButton
        ref={ref}
        accessibilityLabel={t("liveTv.showAll")}
        icon={<SfSymbolIcon name="line.3.horizontal.decrease.circle.fill" size={IS_TV ? 28 : 20} color={accent} />}
        onPress={showAll}
        hasTVPreferredFocus={hasTVPreferredFocus}
        nextFocusUp={nextFocusUp}
        style={IS_TV ? undefined : styles.phonePill}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: IS_TV ? 32 : 20,
  },
  phonePill: {
    minHeight: 36,
    paddingVertical: 4,
    paddingHorizontal: 12,
  },
});
