import React from "react";
import { Platform, StyleSheet, View } from "react-native";

const IS_TV = Platform.isTV;

// The gradient reaches zero at the box's own edges, so it fades out instead of cutting a line across the picture.
const CORNER_STOPS = "rgba(0, 0, 0, 0.9) 0%, rgba(0, 0, 0, 0.84) 30%, rgba(0, 0, 0, 0.62) 60%, rgba(0, 0, 0, 0.2) 82%, rgba(0, 0, 0, 0) 100%";
const CORNER_WASH = `radial-gradient(ellipse 100% 100% at 0% 0%, ${CORNER_STOPS})`;
const CORNER_WASH_RIGHT = `radial-gradient(ellipse 100% 100% at 100% 0%, ${CORNER_STOPS})`;

/** A radial wash in a top corner, under the channel logo, so it reads over bright artwork. */
export function CardCornerScrim({ corner = "left" }: { corner?: "left" | "right" }) {
  return <View style={[styles.cornerScrim, corner === "right" && styles.cornerScrimRight]} pointerEvents="none" />;
}

const styles = StyleSheet.create({
  // Proportional so a small card gets a small wash, capped so a wide card does not get a card-wide one.
  cornerScrim: {
    position: "absolute",
    top: 0,
    left: 0,
    width: "50%",
    maxWidth: IS_TV ? 150 : 90,
    height: "45%",
    maxHeight: IS_TV ? 90 : 56,
    experimental_backgroundImage: CORNER_WASH,
  },
  cornerScrimRight: {
    left: undefined,
    right: 0,
    experimental_backgroundImage: CORNER_WASH_RIGHT,
  },
});
