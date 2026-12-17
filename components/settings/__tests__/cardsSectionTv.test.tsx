/** The Cards section on TV: the same miniature cards as touch, over every TV size whatever the window, under the badge switches. */
import React from "react";
import { Platform } from "react-native";
import TestRenderer, { act } from "react-test-renderer";
import { CardSizePicker } from "@/components/settings/CardSizePicker";
import { setCardZoom } from "@/services/cardZoom";
import { t } from "@/services/i18n";
import { updateUiPreferences } from "@/services/uiPreferences";

jest.mock("@/hooks/useCardZoom", () => ({ useCardZoomCeiling: () => 1, useCardZoom: () => 1.4 }));
jest.mock("@/components/settings/CardSizePicker", () => ({ CardSizePicker: () => null }));
jest.mock("@/services/cardZoom", () => ({ setCardZoom: jest.fn() }));
jest.mock("@/utils/hostEnvironment", () => ({ THIS_DEVICE: "Apple TV" }));

Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
// Read after the flag: the section fixes its platform at import.
const { CardsSection } = require("@/components/settings/CardsSection") as typeof import("@/components/settings/CardsSection");

describe("CardsSection on TV", () => {
  it("draws a miniature card for every TV size, the largest at or under the saved one chosen, explains the setting, and saves a pick through setCardZoom", () => {
    updateUiPreferences({ cardSize: 1.4 });
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<CardsSection />);
    });
    const picker = tree.root.findByType(CardSizePicker);
    expect(picker.props.sizes).toEqual([0.75, 1, 1.25, 1.5]);
    expect(picker.props.sizes.map(picker.props.format)).toEqual(["75%", "100%", "125%", "150%"]);
    expect(picker.props.selected).toBe(1.25);
    expect(tree.root.findAll((node) => typeof node.type === "string" && node.props.children === t("appearance.cardSizeHint"))).toHaveLength(1);
    act(() => picker.props.onSelect(0.75));
    expect(setCardZoom).toHaveBeenCalledWith(0.75);
    act(() => tree.unmount());
    updateUiPreferences({ cardSize: 1 });
  });

  it("lists the three badge switches in the same section", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<CardsSection />);
    });
    const titles = ["Show item count", "Show episode number", "Show Live TV status"];
    const rows = tree.root.findAll((node) => titles.includes(node.props.title) && typeof node.props.onPress === "function" && node.props.subtitle !== undefined);
    expect([...new Set(rows.map((node) => node.props.title))]).toEqual(titles);
    act(() => tree.unmount());
  });
});
