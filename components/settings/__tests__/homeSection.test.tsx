/** The Home section on the Appearance screen: the layout and the favorites choice, each a ticked list. */
import { HomeSection } from "@/components/settings/HomeSection";
import { ListRow } from "@/components/settings/ListRow";
import { t } from "@/services/i18n";
import { DEFAULT_UI_PREFERENCES, getUiPreferences, updateUiPreferences } from "@/services/uiPreferences";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

function render() {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<HomeSection />);
  });
  return tree;
}
const rows = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(ListRow);
const chosen = (tree: TestRenderer.ReactTestRenderer) =>
  rows(tree)
    .filter((row) => row.props.accessibilityState.selected)
    .map((row) => row.props.title);

describe("HomeSection", () => {
  afterEach(() => updateUiPreferences({ homeLayout: DEFAULT_UI_PREFERENCES.homeLayout, homeFavorites: DEFAULT_UI_PREFERENCES.homeFavorites }));

  it("lists the two layouts and the three favorites choices, Jellyfin Home Sections and A row for each type first and chosen at first", () => {
    const tree = render();
    expect(rows(tree).map((row) => row.props.title)).toEqual([
      t("appearance.homeJellyfin"),
      t("appearance.homeMinimal"),
      t("appearance.favoritesByType"),
      t("appearance.favoritesTogether"),
      t("appearance.favoritesHidden"),
    ]);
    expect(chosen(tree)).toEqual([t("appearance.homeJellyfin"), t("appearance.favoritesByType")]);
    act(() => tree.unmount());
  });

  it("stores the layout and the favorites choice a press picks, and moves the tick", () => {
    const tree = render();
    act(() => rows(tree)[1].props.onPress());
    act(() => rows(tree)[4].props.onPress());
    expect(getUiPreferences().homeLayout).toBe("tomo");
    expect(getUiPreferences().homeFavorites).toBe("hidden");
    expect(chosen(tree)).toEqual([t("appearance.homeMinimal"), t("appearance.favoritesHidden")]);
    act(() => tree.unmount());
  });
});
