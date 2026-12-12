import { GlassButton } from "@/components/glass-button";
import { useCardPalette } from "@/hooks/useCardPalette";
import { Ionicons } from "@expo/vector-icons";
import { Platform, StyleSheet, View } from "react-native";

const IS_TV = Platform.isTV;

interface DurationChipsProps<V extends number> {
  options: readonly { value: V; label: string }[];
  selected: V;
  onSelect: (value: V) => void;
  /** TV: the chosen pill takes focus when the screen opens; off when a row above should. */
  focusSelected?: boolean;
}

/** One row of glass duration pills inside a section card; the chosen one is ringed and ticked in the accent. */
export function DurationChips<V extends number>({ options, selected, onSelect, focusSelected = false }: DurationChipsProps<V>) {
  const { accent } = useCardPalette();
  return (
    <View style={styles.row} collapsable={false}>
      {options.map((option) => {
        const isSelected = option.value === selected;
        return (
          <GlassButton
            key={option.value}
            title={option.label}
            selected={isSelected}
            icon={isSelected ? <Ionicons name="checkmark" size={IS_TV ? 26 : 15} color={accent} /> : undefined}
            accessibilityState={{ selected: isSelected }}
            hasTVPreferredFocus={focusSelected && isSelected}
            onPress={() => onSelect(option.value)}
            style={IS_TV ? undefined : styles.phonePill}
            textStyle={IS_TV ? undefined : styles.phoneText}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: IS_TV ? 12 : 4,
    paddingHorizontal: IS_TV ? 32 : 8,
    paddingVertical: IS_TV ? 28 : 14,
  },
  // The channel wall's phone pill metrics (ShowAllChannels).
  phonePill: {
    minHeight: 36,
    paddingVertical: 4,
    paddingHorizontal: 12,
  },
  // The link variant's phone size; GlassButton's 22 is the TV pill scale.
  phoneText: {
    fontSize: 15,
  },
});
