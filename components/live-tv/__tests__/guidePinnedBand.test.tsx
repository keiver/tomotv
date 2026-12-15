import { GuidePinnedBand } from "@/components/live-tv/guide-pinned-band";
import { COLORS } from "@/constants/colors";
import React from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: require("react-native").View,
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  Gesture: { Pan: () => ({ activeOffsetY: jest.fn().mockReturnThis(), failOffsetX: jest.fn().mockReturnThis(), onEnd: jest.fn() }) },
}));
const mockSetInlineOverlay = jest.fn();
jest.mock("@/contexts/PlayerSessionContext", () => ({ usePlayerSession: () => ({ setInlineOverlay: mockSetInlineOverlay, setInlineMuted: jest.fn() }) }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312" }) }));
jest.mock("@/hooks/usePinnedRecordButton", () => ({ usePinnedRecordButton: () => ({ recordButton: { icon: "radio-button-on", label: "Record", recording: false, onPress: jest.fn() } }) }));
jest.mock("@/components/live-tv/guide-channel-card", () => ({ GuideChannelCard: () => null }));
jest.mock("@/components/live-tv/guide-channel-tile", () => ({ GuideChannelTile: () => null }));
jest.mock("@/components/live-tv/guide-pinned-tab", () => ({ GuidePinnedTab: () => null, PINNED_EDGE: 4 }));
jest.mock("@/utils/hostEnvironment", () => ({ THIS_DEVICE: "iPhone" }));
jest.mock("@/components/glass-icon-button", () => ({ GlassIconButton: () => null }));
jest.mock("@/components/close-overlay-button", () => ({ CloseOverlayButton: () => null }));

const props = {
  channel: { Id: "1", Name: "News", Type: "TvChannel", Path: "" },
  metrics: { rowHeight: 120, channelColumnWidth: 200 },
  columnWidth: { get: () => 200 },
  cardScale: { get: () => 1 },
  onSlot: jest.fn(),
  compact: false,
  bare: false,
  resizing: false,
  opening: false,
  playing: false,
  playsRecording: false,
  nowMs: 0,
  onOpen: jest.fn(),
  onClose: jest.fn(),
  onRecordStart: jest.fn(),
  onRecordSettled: jest.fn(),
  onHeight: jest.fn(),
} as unknown as React.ComponentProps<typeof GuidePinnedBand>;

it("keeps the loading picture above the guide divider on an opaque near-black background", () => {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<GuidePinnedBand {...props} opening />);
  });
  const band = () => StyleSheet.flatten(tree.root.findByProps({ testID: "guide-pinned-band" }).props.style);
  expect(band().zIndex).toBeGreaterThan(2);
  const spinner = tree.root.findByProps({ testID: "guide-pinned-opening" });
  expect(StyleSheet.flatten(spinner.parent?.props.style).backgroundColor).toBe(COLORS.BACKGROUND_DEEP);
  act(() => tree.update(<GuidePinnedBand {...props} opening={false} />));
  expect(band().zIndex).toBeLessThan(2);
  act(() => tree.unmount());
});

it("shows mute and record with the inline video even before the guide receives the playing update", () => {
  let guide!: TestRenderer.ReactTestRenderer;
  let host!: TestRenderer.ReactTestRenderer;
  act(() => {
    guide = TestRenderer.create(<GuidePinnedBand {...props} opening />);
  });
  act(() => guide.root.findByProps({ icon: "expand-outline" }).props.onPress());
  act(() => {
    host = TestRenderer.create(mockSetInlineOverlay.mock.calls.at(-1)?.[0]);
  });
  const icons = ["volume-high-outline", "radio-button-on"];
  for (const icon of icons) {
    expect(guide.root.findAllByProps({ icon })).toHaveLength(0);
    expect(host.root.findByProps({ icon })).toBeDefined();
  }
  act(() => guide.update(<GuidePinnedBand {...props} opening={false} playing />));
  for (const icon of icons) {
    expect(guide.root.findByProps({ icon })).toBeDefined();
  }
  act(() => {
    guide.unmount();
    host.unmount();
  });
});
