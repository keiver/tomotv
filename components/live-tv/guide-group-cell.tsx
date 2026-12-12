import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { Ionicons } from "@expo/vector-icons";
import React, { forwardRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewInstance } from "react-native";

const IS_TV = Platform.isTV;
/** The HUD band's height: the group tiles and the corner tiles share it. */
export const GROUP_CELL_HEIGHT = IS_TV ? 56 : 40;
/** The band's frosted-black floor, shared by the group and corner tiles. */
export const HUD_CELL_BACKGROUND = "rgba(0, 0, 0, 0.4)";
/** The pick's green wash over the black floor; focus rings it in the accent like any cell. */
const WASH_SELECTED = "rgba(52, 199, 89, 0.2)";

interface GuideGroupCellProps {
  label: string;
  selected: boolean;
  onPress: () => void;
  /** Leads the label with the guide cards' favorite heart. */
  favorite?: boolean;
  /** Rounds the bottom-right corner to the card's it ends in; the focus ring follows. */
  bottomRightRadius?: number;
}

/**
 * One channel group on the guide's HUD band: a frosted-black cell filling the band, square-cornered
 * so the row reads as one surface split by the grid's lines. The picked group wears a green wash and a checkmark;
 * focus draws the program cells' accent ring.
 */
export const GuideGroupCell = forwardRef<ViewInstance, GuideGroupCellProps>(function GuideGroupCell({ label, selected, onPress, favorite, bottomRightRadius }, ref) {
  const [focused, setFocused] = useState(false);
  const { accent } = useCardPalette();
  const rounded = bottomRightRadius !== undefined && { borderBottomRightRadius: bottomRightRadius };
  return (
    <View style={[styles.tile, selected && styles.tileSelected, rounded, rounded && styles.tileClip]}>
      <Pressable
        ref={ref}
        onPress={onPress}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        isTVSelectable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: selected }}
        accessibilityLabel={label}
        tvParallaxProperties={{ enabled: false }}
        style={styles.hit}>
        {focused ? <View style={[styles.focusRing, rounded, { borderColor: accent }]} pointerEvents="none" /> : null}
        {/* Kept in the native tree: flattened, the optional checkmark renumbers the focusable's children. */}
        <View style={styles.content} collapsable={false}>
          {favorite ? <Ionicons name="heart" size={IS_TV ? 20 : 13} color={accent} testID="guide-group-favorite" /> : null}
          <Text style={styles.label} numberOfLines={1}>
            {label}
          </Text>
          {selected ? <Ionicons name="checkmark" size={IS_TV ? 24 : 15} color={COLORS.TEXT_PRIMARY} /> : null}
        </View>
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  // Borderless, natural width; the band's floor fills the space beyond the last tile.
  tile: {
    height: GROUP_CELL_HEIGHT,
    justifyContent: "center",
    backgroundColor: HUD_CELL_BACKGROUND,
  },
  tileSelected: {
    backgroundColor: WASH_SELECTED,
  },
  tileClip: {
    overflow: "hidden",
  },
  hit: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: IS_TV ? 26 : 14,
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
  content: {
    flexDirection: "row",
    alignItems: "center",
    gap: IS_TV ? 10 : 6,
  },
  label: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: IS_TV ? 24 : 14,
    fontWeight: "600",
  },
});
