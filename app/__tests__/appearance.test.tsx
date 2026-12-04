/**
 * Saved themes on the Appearance list: a press chooses, the chosen one pressed again opens the editor,
 * a long press asks before removing it, and removing the chosen one returns the cards to gold.
 */
import AppearanceScreen from "@/app/appearance";
import { CardSizeSection } from "@/components/settings/CardSizeSection";
import { DurationSlider } from "@/components/settings/DurationSlider";
import { DEFAULT_CARD_THEME } from "@/services/cardTheme";
import { deleteTheme } from "@/services/themeLibrary";
import { getUiPreferences, updateUiPreferences } from "@/services/uiPreferences";
import React from "react";
import { Alert, ScrollView, StyleSheet, type AlertButton } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const sea = { id: "t1", name: "Sea", accent: "#12CBC4" };
const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush, back: jest.fn() }) }));
jest.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
let mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => mockInsets }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/settings/SectionFooter", () => ({ SectionFooter: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/components/settings/CardSizeSection", () => ({ CardSizeSection: () => null }));
jest.mock("@/components/settings/DurationSlider", () => ({ DurationSlider: () => null }));
jest.mock("@/hooks/useSavedThemes", () => ({ useSavedThemes: () => ({ themes: [{ id: "t1", name: "Sea", accent: "#12CBC4" }], pending: [], status: "ready" }) }));
jest.mock("@/services/themeLibrary", () => ({ deleteTheme: jest.fn(async () => undefined), themeSaveInFlight: () => false }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
let mockConnected = true;
jest.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ isConnected: mockConnected, isReady: true }) }));

function render() {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<AppearanceScreen />);
  });
  return tree;
}

/** The strip's cells, by their theme-cell test ids; only the Pressable element itself carries the handlers. */
const cells = (tree: TestRenderer.ReactTestRenderer) =>
  tree.root.findAll((node) => typeof node.props.testID === "string" && node.props.testID.startsWith("theme-cell-") && typeof node.props.onPress === "function");
const seaRow = (tree: TestRenderer.ReactTestRenderer) => cells(tree).filter((node) => node.props.accessibilityLabel === "Sea")[0];

describe("Appearance", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    updateUiPreferences({ cardTheme: DEFAULT_CARD_THEME, background: "artwork", customBackgroundBlur: 0, cardBadges: true });
  });

  it("offers the blur strengths under the Picture row only while a picture is the background, and sets the one chosen", () => {
    const tree = render();
    expect(tree.root.findAllByType(DurationSlider)).toHaveLength(0);
    act(() => updateUiPreferences({ background: "custom" }));
    const blur = () => tree.root.findByType(DurationSlider).props;
    expect(blur().options.map((option: { label: string }) => option.label)).toEqual(["Off", "Light", "Medium", "Strong"]);
    expect(blur().selected).toBe(0);
    act(() => blur().onSelect(2));
    expect(getUiPreferences().customBackgroundBlur).toBe(2);
    expect(blur().selected).toBe(2);
    act(() => tree.unmount());
  });

  it("turns the card badges off and on from the Show badges row", () => {
    const tree = render();
    const row = () => tree.root.findAll((node) => node.props.title === "Show badges" && typeof node.props.onPress === "function")[0];
    expect(row().props.accessibilityState).toEqual({ checked: true });
    act(() => row().props.onPress());
    expect(getUiPreferences().cardBadges).toBe(false);
    expect(row().props.accessibilityState).toEqual({ checked: false });
    act(() => row().props.onPress());
    expect(getUiPreferences().cardBadges).toBe(true);
    act(() => tree.unmount());
  });

  it("opens the picture picker from the Picture row, which is ticked once a picture is the background", () => {
    const tree = render();
    const row = () => tree.root.findAll((node) => node.props.title === "Picture" && typeof node.props.onPress === "function")[0];
    expect(row().props.accessibilityState).toEqual({ selected: false });
    expect(row().props.trailingIcon).toBe("chevron-forward");
    act(() => row().props.onPress());
    expect(mockPush).toHaveBeenCalledWith("/background-pick");
    expect(getUiPreferences().background).toBe("artwork");
    act(() => updateUiPreferences({ background: "custom" }));
    expect(row().props.accessibilityState).toEqual({ selected: true });
    expect(row().props.trailingIcon).not.toBe("chevron-forward");
    act(() => tree.unmount());
  });

  it("strips the four built-in themes ahead of the saved ones, Tomo chosen by default", () => {
    const tree = render();
    const labels = cells(tree).map((node) => node.props.accessibilityLabel);
    expect(labels).toEqual(["Tomo", "Blue", "Green", "Purple", "Sea"]);
    expect(cells(tree)[0].props.accessibilityState).toEqual({ selected: true });
    act(() => tree.unmount());
  });

  it("opens the editor on the chosen built-in's colour alone, so a save mints a new theme", () => {
    const tree = render();
    act(() => cells(tree)[0].props.onPress());
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/theme-editor", params: { accent: DEFAULT_CARD_THEME.accent } });
    act(() => tree.unmount());
  });

  it("picks exactly one canvas: folder artwork, the theme's colour, or the clear light", () => {
    const tree = render();
    const row = (title: string) => tree.root.findAll((node) => node.props.title === title && typeof node.props.onPress === "function" && node.props.subtitle !== undefined)[0];
    act(() => row("Clear").props.onPress());
    expect(getUiPreferences().background).toBe("clear");
    act(() => row("Theme color").props.onPress());
    expect(getUiPreferences().background).toBe("accent");
    act(() => row("Folder artwork").props.onPress());
    expect(getUiPreferences().background).toBe("artwork");
    act(() => tree.unmount());
  });

  it("ends with the card size section", () => {
    const tree = render();
    expect(tree.root.findAllByType(CardSizeSection)).toHaveLength(1);
    act(() => tree.unmount());
  });

  it("leaves New theme square-cornered while the footer closes the card under it", () => {
    const tree = render();
    const newTheme = tree.root.findAll((node) => node.props.title === "New theme" && typeof node.props.onPress === "function")[0];
    expect(newTheme.props.isLast).toBe(false);
    act(() => tree.unmount());
  });

  it("chooses a saved theme on the first press and opens it in the editor on the next", () => {
    const tree = render();
    act(() => seaRow(tree).props.onPress());
    expect(getUiPreferences().cardTheme).toEqual(sea);
    expect(mockPush).not.toHaveBeenCalled();
    act(() => seaRow(tree).props.onPress());
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/theme-editor", params: { id: "t1", name: "Sea", accent: "#12CBC4" } });
    act(() => tree.unmount());
  });

  it("pads the page by each side's safe-area inset, clear of a side bar column", () => {
    mockInsets = { top: 0, bottom: 0, left: 0, right: 86 };
    const tree = render();
    const page = StyleSheet.flatten(tree.root.findByType(ScrollView).props.contentContainerStyle);
    expect(page).toMatchObject({ paddingLeft: 0, paddingRight: 86 });
    mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };
    act(() => tree.unmount());
  });

  it("asks before removing on a long press, and a removed chosen theme returns the cards to gold", () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    updateUiPreferences({ cardTheme: sea });
    const tree = render();
    act(() => seaRow(tree).props.onLongPress());
    expect(deleteTheme).not.toHaveBeenCalled();
    const buttons = alert.mock.calls[0][2] as AlertButton[];
    act(() => buttons.find((button) => button.style === "destructive")?.onPress?.());
    expect(deleteTheme).toHaveBeenCalledWith("t1");
    expect(getUiPreferences().cardTheme).toEqual(DEFAULT_CARD_THEME);
    alert.mockRestore();
    act(() => tree.unmount());
  });

  describe("signed out", () => {
    beforeEach(() => {
      mockConnected = false;
    });
    afterAll(() => {
      mockConnected = true;
    });

    it("offers the built-in themes with no New theme row and no server note", () => {
      const tree = render();
      expect(cells(tree).map((node) => node.props.accessibilityLabel)).toEqual(["Tomo", "Blue", "Green", "Purple"]);
      expect(tree.root.findAll((node) => node.props.title === "New theme")).toHaveLength(0);
      expect(tree.root.findAll((node) => node.props.children === "Couldn't load your saved themes from the server.")).toHaveLength(0);
      act(() => tree.unmount());
    });

    it("chooses any theme and never opens the editor", () => {
      const tree = render();
      act(() => cells(tree)[1].props.onPress());
      expect(getUiPreferences().cardTheme.id).toBe(cells(tree)[1].props.testID.replace("theme-cell-", ""));
      act(() => cells(tree)[1].props.onPress());
      act(() => cells(tree)[0].props.onPress());
      act(() => cells(tree)[0].props.onPress());
      expect(getUiPreferences().cardTheme).toEqual(DEFAULT_CARD_THEME);
      expect(mockPush).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });
  });
});
