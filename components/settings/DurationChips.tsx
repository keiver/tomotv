import { GlassButton } from "@/components/glass-button";
import { useCardPalette } from "@/hooks/useCardPalette";
import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, View } from "react-native";

interface DurationChipsProps<V extends number> {
  options: readonly { value: V; label: string }[];
  selected: V;
  onSelect: (value: V) => void;
  /** The chosen pill takes focus when the screen opens; off when a row above should. */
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
            icon={isSelected ? <Ionicons name="checkmark" size={26} color={accent} /> : undefined}
            accessibilityState={{ selected: isSelected }}
            hasTVPreferredFocus={focusSelected && isSelected}
            onPress={() => onSelect(option.value)}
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
    gap: 12,
    paddingHorizontal: 32,
    paddingVertical: 28,
  },
});
