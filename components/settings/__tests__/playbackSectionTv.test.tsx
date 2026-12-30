import React from "react";
import { Platform } from "react-native";
import TestRenderer, { act } from "react-test-renderer";
import { ListRow } from "@/components/settings/ListRow";
import { PlaybackSection } from "@/components/settings/PlaybackSection";
import { t } from "@/services/i18n";
import { getUiPreferences } from "@/services/uiPreferences";

jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/components/settings/ListRow", () => ({ ListRow: () => null }));

Object.defineProperty(Platform, "isTV", { value: true, configurable: true });

describe("PlaybackSection on TV", () => {
  it("puts the scrub thumbnails switch between Live TV and Skip Automatically", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<PlaybackSection />);
    });
    expect(
      tree.root
        .findAllByType(ListRow)
        .slice(0, 3)
        .map((row) => ({ title: row.props.title, isFirst: !!row.props.isFirst })),
    ).toEqual([
      { title: t("liveTv.title"), isFirst: true },
      { title: t("settings.scrubThumbnails"), isFirst: false },
      { title: t("settings.skipAutomatically"), isFirst: false },
    ]);
    act(() => tree.unmount());
  });

  it("turns scrub thumbnails off and on, and shows no switch when signed out", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<PlaybackSection />);
    });
    const previews = () => tree.root.findByProps({ title: t("settings.scrubThumbnails") });
    expect(previews().props.switchedOn).toBe(true);
    act(() => previews().props.onPress());
    expect(previews().props.switchedOn).toBe(false);
    expect(getUiPreferences().scrubThumbnails).toBe(false);
    act(() => previews().props.onPress());
    expect(getUiPreferences().scrubThumbnails).toBe(true);
    act(() => tree.update(<PlaybackSection signedIn={false} />));
    expect(tree.root.findAllByType(ListRow).filter((entry) => entry.props.switchedOn !== undefined)).toHaveLength(0);
    act(() => tree.unmount());
  });
});
