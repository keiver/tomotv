/** An on/off row's mark on TV: a circle, filled with a check when on, in the theme's color, and in the fill's ink on a focused row. */
import { COLORS } from "@/constants/colors";
import { currentPalette } from "@/hooks/useCardPalette";
import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Platform, Switch } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
// Read after the flag: the mark fixes its platform at import.
const { SwitchMark } = require("@/components/settings/SwitchMark") as typeof import("@/components/settings/SwitchMark");

function glyph(on: boolean, onGold: boolean) {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<SwitchMark size={28} on={on} onGold={onGold} disabled={false} />);
  });
  expect(tree.root.findAllByType(Switch)).toHaveLength(0);
  const { name, color } = tree.root.findByType(Ionicons).props;
  act(() => tree.unmount());
  return { name, color };
}

describe("SwitchMark on TV", () => {
  it("fills the circle in the theme's color when on and leaves a grey ring when off", () => {
    expect(glyph(true, false)).toEqual({ name: "checkmark-circle", color: currentPalette().accent });
    expect(glyph(false, false)).toEqual({ name: "ellipse-outline", color: COLORS.TEXT_TERTIARY });
  });

  it("takes the fill's ink on a focused row, on or off", () => {
    expect(glyph(true, true)).toEqual({ name: "checkmark-circle", color: currentPalette().ink });
    expect(glyph(false, true)).toEqual({ name: "ellipse-outline", color: currentPalette().ink });
  });
});
