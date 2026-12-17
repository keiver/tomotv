/** The stream limit screen on the phone: a stepped slider over Auto and 1 to 5, and the stop chosen is saved for that playlist. */
import ConnectionLimitScreen from "@/app/connection-limit";
import { DurationChips } from "@/components/settings/DurationChips";
import { DurationSlider } from "@/components/settings/DurationSlider";
import { getLiveTvPreferences, updateLiveTvPreferences } from "@/services/liveTvPreferences";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

const URL = "http://provider.example:9191/playlist.m3u";
jest.mock("expo-router", () => ({ Stack: { Screen: () => null }, useLocalSearchParams: () => ({ url: "http://provider.example:9191/playlist.m3u" }) }));
jest.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/settings/SectionFooter", () => ({ SectionFooter: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/components/settings/DurationSlider", () => ({ DurationSlider: () => null }));

describe("Stream limit screen", () => {
  beforeEach(() => {
    updateLiveTvPreferences({ connectionLimits: {} });
  });

  it("shows the slider and no pills on the phone, with Auto chosen until a limit is set", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ConnectionLimitScreen />);
    });
    expect(tree.root.findAllByType(DurationChips)).toHaveLength(0);
    const slider = () => tree.root.findByType(DurationSlider).props;
    expect(slider().options.map((option: { label: string }) => option.label)).toEqual(["Auto", "1", "2", "3", "4", "5"]);
    expect(slider().selected).toBe(0);
    expect(slider().accessibilityLabel).toBe("STREAMS AT ONCE FROM provider.example:9191");
    act(() => tree.unmount());
  });

  it("saves the chosen limit for the playlist and clears it when Auto is chosen again", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ConnectionLimitScreen />);
    });
    const slider = () => tree.root.findByType(DurationSlider).props;
    act(() => slider().onSelect(3));
    expect(getLiveTvPreferences().connectionLimits).toEqual({ [URL]: 3 });
    expect(slider().selected).toBe(3);
    act(() => slider().onSelect(0));
    expect(getLiveTvPreferences().connectionLimits).toEqual({});
    expect(slider().selected).toBe(0);
    act(() => tree.unmount());
  });
});
