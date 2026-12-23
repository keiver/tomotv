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
  it("keeps the sampling choice when thumbnails are turned off and on again", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<PlaybackSection />);
    });
    const row = (title: string) => tree.root.findByProps({ title });
    const previews = () => row(t("settings.scrubThumbnails"));
    const sampling = () => row(t("settings.sampleIFrames"));
    expect(previews().props.switchedOn).toBe(true);
    expect(sampling().props.switchedOn).toBe(true);
    act(() => sampling().props.onPress());
    expect(sampling().props.switchedOn).toBe(false);
    expect(previews().props.switchedOn).toBe(true);
    act(() => previews().props.onPress());
    expect(previews().props.switchedOn).toBe(false);
    act(() => previews().props.onPress());
    expect(getUiPreferences()).toMatchObject({ scrubThumbnails: true, sampleIFrames: false });
    act(() => tree.update(<PlaybackSection signedIn={false} />));
    expect(tree.root.findAllByType(ListRow).filter((entry) => entry.props.switchedOn !== undefined)).toHaveLength(0);
    act(() => tree.unmount());
  });
});
