import TranscodingScreen from "@/app/transcoding";
import { LinkSpeedHeading } from "@/components/settings/LinkSpeedHeading";
import { ListRow } from "@/components/settings/ListRow";
import { StreamingQuality } from "@/components/settings/StreamingQuality";
import React from "react";
import { ScrollView } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("react-native", () => {
  const reactNative = jest.requireActual("react-native");
  Object.defineProperty(reactNative.Platform, "isTV", { configurable: true, value: true });
  return reactNative;
});
jest.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 30, left: 0, right: 0 }) }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/settings/ListRow", () => ({ ListRow: () => null }));
jest.mock("@/components/settings/LinkSpeedHeading", () => ({ LinkSpeedHeading: () => null }));
jest.mock("@/components/settings/SectionFooter", () => ({ SectionFooter: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/components/settings/LinkLadder", () => ({ LinkLadder: () => null }));
jest.mock("@/components/settings/QualityMark", () => ({ QualityMark: () => null }));
jest.mock("@/hooks/useUiPreferences", () => ({ useUiPreferences: () => ({ serverTranscoding: "linkOrFile" }) }));
jest.mock("@/hooks/useTranscodePermissions", () => ({ useTranscodePermissions: () => null }));
jest.mock("@/services/jellyfin/transcodePermissions", () => ({ refreshTranscodePermissions: jest.fn(async () => {}) }));
jest.mock("expo-secure-store", () => ({ getItemAsync: jest.fn(async () => null), setItemAsync: jest.fn(async () => {}) }));
jest.mock("@/services/jellyfin/bitrateTest", () => ({
  rememberedBitrateStatus: jest.fn(async () => ({ bps: 50_000_000, fresh: true })),
  measureIfIdle: jest.fn(),
  remeasureBitrate: jest.fn(),
}));
jest.mock("@/utils/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn() } }));

describe("Streaming quality on TV", () => {
  let tree: TestRenderer.ReactTestRenderer;

  beforeEach(async () => {
    await act(async () => {
      tree = TestRenderer.create(<TranscodingScreen />);
    });
  });

  afterEach(() => act(() => tree.unmount()));

  it("lists every preset on the page, with no list scrolling inside it", () => {
    const quality = tree.root.findByType(StreamingQuality);
    expect(tree.root.findAllByType(ScrollView)).toHaveLength(1);
    expect(quality.findByProps({ accessibilityRole: "header" }).props.children).toBe("TRANSCODING QUALITY");
    expect(quality.findAllByType(LinkSpeedHeading)).toHaveLength(0);
    expect(quality.findAllByType(ListRow)).toHaveLength(6);
  });
});
