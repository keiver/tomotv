import { COLORS } from "@/constants/colors";
import { Platform, type TextStyle } from "react-native";

export const BACKDROP_HEADING_TEXT = {
  color: COLORS.TEXT_PRIMARY,
  textShadowColor: "rgba(0, 0, 0, 0.85)",
  textShadowOffset: { width: 0, height: 1 },
  textShadowRadius: Platform.isTV ? 3 : 2,
} as const satisfies TextStyle;
