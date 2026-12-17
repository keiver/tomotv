import { AVATAR_CAPTION_LINE, AVATAR_CELL_WIDTH, STRIP_INSET } from "@/components/settings/styles";
import { GRID } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { themedStyles } from "@/hooks/useCardPalette";
import React from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";

const IS_TV = Platform.isTV;
/** A poster card at 100%, in points; every pick scales from it. */
const CARD_H = IS_TV ? 80 : 48;
const RADIUS = IS_TV ? 12 : 7;
/** The base under the art, in the real card's share of its height. */
const STAND_H = IS_TV ? 15 : 9;
const RING = IS_TV ? 4 : 2;
/** TV: air between a card and the frame focus draws around it. */
const FRAME_GAP = 4;

/** The miniature card's box for a size: a poster shape, its corners and stand scaled with it. */
export function previewMetrics(size: number) {
  return {
    width: Math.round(CARD_H * size * GRID.PORTRAIT_RATIO),
    height: Math.round(CARD_H * size),
    borderRadius: RADIUS * size,
    standHeight: Math.round(STAND_H * size),
  };
}

/** How an option draws: the chosen card is ringed and its label takes the accent; TV frames the focused card, and its label turns white unless chosen. */
export function optionLook(chosen: boolean, focused: boolean): { ringed: boolean; framed: boolean; label: "chosen" | "focused" | "resting" } {
  const lit = IS_TV && focused;
  return { ringed: chosen, framed: lit, label: chosen ? "chosen" : lit ? "focused" : "resting" };
}

interface CardSizePickerProps {
  sizes: readonly number[];
  selected: number;
  format: (size: number) => string;
  onSelect: (size: number) => void;
}

/** A row of miniature cards, one per size, standing on a common baseline; a press picks that size. */
export function CardSizePicker({ sizes, selected, format, onSelect }: CardSizePickerProps) {
  const themed = useThemedStyles();
  return (
    <View style={styles.row} accessibilityRole="radiogroup">
      {sizes.map((size) => {
        const chosen = size === selected;
        const metrics = previewMetrics(size);
        return (
          <Pressable
            key={size}
            onPress={() => onSelect(size)}
            isTVSelectable
            tvParallaxProperties={{ enabled: false }}
            accessibilityRole="radio"
            accessibilityLabel={format(size)}
            accessibilityState={{ selected: chosen, checked: chosen }}
            style={styles.option}
            testID={`card-size-${Math.round(size * 100)}`}>
            {({ focused }) => {
              const look = optionLook(chosen, focused);
              return (
                <>
                  <View style={[IS_TV && styles.frame, IS_TV && { borderRadius: metrics.borderRadius + FRAME_GAP + RING }, look.framed && styles.frameFocused]} collapsable={false}>
                    <View style={[styles.card, { width: metrics.width, height: metrics.height, borderRadius: metrics.borderRadius }, look.ringed && [styles.cardChosen, themed.ring]]}>
                      <View style={styles.art} />
                      <View style={[styles.stand, { height: metrics.standHeight }]} />
                    </View>
                  </View>
                  <Text style={[styles.label, look.label !== "resting" && styles.labelStrong, look.label === "chosen" && themed.accent, look.label === "focused" && styles.labelFocused]}>
                    {format(size)}
                  </Text>
                </>
              );
            }}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "flex-end",
    gap: 4,
    paddingHorizontal: STRIP_INSET,
    paddingTop: STRIP_INSET + 8,
    paddingBottom: STRIP_INSET,
  },
  option: {
    width: AVATAR_CELL_WIDTH,
    alignItems: "center",
    gap: IS_TV ? 6 : 8,
  },
  frame: {
    padding: FRAME_GAP,
    borderWidth: RING,
    borderColor: "transparent",
  },
  frameFocused: {
    borderColor: COLORS.BORDER_FOCUSED,
  },
  // The art over its stand, as the real cards draw. The stand is lighter than the real one: the section card is the card surface, which would swallow it.
  card: {
    overflow: "hidden",
  },
  cardChosen: {
    borderWidth: RING,
  },
  art: {
    flex: 1,
    backgroundColor: COLORS.SURFACE_MUTED,
  },
  stand: {
    backgroundColor: COLORS.TEXT_SECONDARY,
  },
  label: {
    width: AVATAR_CELL_WIDTH,
    textAlign: "center",
    fontSize: IS_TV ? 20 : 13,
    lineHeight: AVATAR_CAPTION_LINE,
    fontWeight: "500",
    color: COLORS.TEXT_TERTIARY,
  },
  labelStrong: {
    fontWeight: "700",
  },
  labelFocused: {
    color: COLORS.TEXT_PRIMARY,
  },
});

const useThemedStyles = themedStyles((palette) => ({
  ring: {
    borderColor: palette.accent,
  },
  accent: {
    color: palette.accent,
  },
}));
