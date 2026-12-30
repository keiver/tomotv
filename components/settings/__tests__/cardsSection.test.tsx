/** The Cards section on touch and the Mac: a switch per kind of corner badge, the generated posters switch, then miniature cards at every size the window takes, the drawn size chosen. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { CardSizePicker } from "@/components/settings/CardSizePicker";
import { CardsSection } from "@/components/settings/CardsSection";
import { LabeledGlyph } from "@/components/settings/LabeledGlyph";
import { ListRow } from "@/components/settings/ListRow";
import { setCardZoom } from "@/services/cardZoom";
import { t } from "@/services/i18n";
import { DEFAULT_UI_PREFERENCES, getUiPreferences, updateUiPreferences } from "@/services/uiPreferences";

let mockCeiling = 2;
let mockZoom = 1;
jest.mock("@/hooks/useCardZoom", () => ({ useCardZoomCeiling: () => mockCeiling, useCardZoom: () => mockZoom }));
jest.mock("@/components/settings/CardSizePicker", () => ({ CardSizePicker: () => null }));
jest.mock("@/services/cardZoom", () => ({ setCardZoom: jest.fn() }));
jest.mock("@/utils/hostEnvironment", () => ({ THIS_DEVICE: "iPad" }));

function withPicker(check: (picker: TestRenderer.ReactTestInstance, tree: TestRenderer.ReactTestRenderer) => void) {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<CardsSection />);
  });
  check(tree.root.findByType(CardSizePicker), tree);
  act(() => tree.unmount());
}

describe("CardsSection on touch and the Mac", () => {
  afterEach(() => updateUiPreferences({ cardBadges: DEFAULT_UI_PREFERENCES.cardBadges, devicePosters: DEFAULT_UI_PREFERENCES.devicePosters }));

  it("offers every pick a wide window takes, with percent labels, the drawn zoom's nearest pick chosen", () => {
    mockCeiling = 2;
    mockZoom = 1.1;
    withPicker((picker) => {
      expect(picker.props.sizes).toEqual([0.75, 0.85, 1, 1.15, 1.3, 1.5]);
      expect(picker.props.selected).toBe(1.15);
      expect(picker.props.format(1.15)).toBe("115%");
    });
  });

  it("stops at the window's ceiling: an iPhone in portrait offers 75% to 115%", () => {
    mockCeiling = 1.16;
    mockZoom = 1;
    withPicker((picker) => {
      expect(picker.props.sizes).toEqual([0.75, 0.85, 1, 1.15]);
      expect(picker.props.selected).toBe(1);
    });
  });

  it("saves a pick through setCardZoom", () => {
    mockCeiling = 2;
    withPicker((picker) => {
      act(() => picker.props.onSelect(1.3));
      expect(setCardZoom).toHaveBeenCalledWith(1.3);
    });
  });

  it("explains the setting under the picker, with the pinch on an iPad", () => {
    withPicker((_picker, tree) => {
      expect(tree.root.findAll((node) => typeof node.type === "string" && node.props.children === t("appearance.cardSizeHintPinch"))).toHaveLength(1);
    });
  });

  it("is one section headed CARDS: the three badge switches, the posters switch, then the size picker", () => {
    withPicker((_picker, tree) => {
      expect(tree.root.findAll((node) => typeof node.type === "string" && node.props.children === "CARDS")).toHaveLength(1);
      const parts = tree.root.findAll((node) => node.type === ListRow || node.type === CardSizePicker);
      expect(parts.map((node) => (node.type === ListRow ? node.props.title : "picker"))).toEqual([
        "Show item count",
        "Show episode number",
        "Show Live TV status",
        "Generate missing posters",
        "picker",
      ]);
      expect(parts.slice(0, 3).map((node) => [!!node.props.isFirst, !!node.props.isLast])).toEqual([
        [true, false],
        [false, false],
        [false, false],
      ]);
    });
  });

  it("leads the item count row with a folder marked #, the episode row with a TV marked E1 and the live TV row with the radio glyph", () => {
    withPicker((_picker, tree) => {
      const rows = tree.root.findAllByType(ListRow);
      expect(rows[0].findByType(LabeledGlyph).props).toMatchObject({ name: "folder-outline", label: "#" });
      expect(rows[1].findByType(LabeledGlyph).props).toMatchObject({ name: "tv-outline", label: "E1" });
      expect(rows[2].props.icon).toBe("radio-outline");
    });
  });

  it("turns one kind of badge off and on from its row and leaves the other two alone", () => {
    withPicker((_picker, tree) => {
      const row = (title: string) => tree.root.findAllByType(ListRow).filter((node) => node.props.title === title)[0];
      expect(row("Show episode number").props.switchedOn).toBe(true);
      act(() => row("Show episode number").props.onPress());
      expect(getUiPreferences().cardBadges).toEqual({ count: true, index: false, live: true });
      expect(row("Show episode number").props.switchedOn).toBe(false);
      expect(row("Show item count").props.switchedOn).toBe(true);
      act(() => row("Show Live TV status").props.onPress());
      expect(getUiPreferences().cardBadges).toEqual({ count: true, index: false, live: false });
      act(() => row("Show episode number").props.onPress());
      expect(getUiPreferences().cardBadges).toEqual({ count: true, index: true, live: false });
    });
  });

  it("turns generated posters off and on from its row", () => {
    withPicker((_picker, tree) => {
      const row = () => tree.root.findAllByType(ListRow).filter((node) => node.props.title === t("settings.devicePosters"))[0];
      expect(row().props).toMatchObject({ subtitle: t("settings.devicePostersHint"), switchedOn: true });
      act(() => row().props.onPress());
      expect(getUiPreferences().devicePosters).toBe(false);
      expect(row().props.switchedOn).toBe(false);
      act(() => row().props.onPress());
      expect(getUiPreferences().devicePosters).toBe(true);
    });
  });
});
