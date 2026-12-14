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
jest.mock("@/contexts/PlayerSessionContext", () => ({ usePlayerSession: () => ({ setInlineOverlay: jest.fn(), setInlineMuted: jest.fn() }) }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312" }) }));
jest.mock("@/hooks/usePinnedRecordButton", () => ({ usePinnedRecordButton: () => ({}) }));
jest.mock("@/components/live-tv/guide-channel-card", () => ({ GuideChannelCard: () => null }));
jest.mock("@/components/live-tv/guide-channel-tile", () => ({ GuideChannelTile: () => null }));
jest.mock("@/components/live-tv/guide-pinned-tab", () => ({ GuidePinnedTab: () => null, PINNED_EDGE: 4 }));
jest.mock("@/components/live-tv/guide-pinned-overlay", () => ({ GuidePinnedOverlay: () => null, PINNED_TEXT_INSET: 12 }));
jest.mock("@/components/glass-icon-button", () => ({ GlassIconButton: () => null }));
jest.mock("@/components/close-overlay-button", () => ({ CloseOverlayButton: () => null }));

it("keeps the loading picture above the guide divider on an opaque near-black background", () => {
  const props = {
    channel: { Id: "1", Name: "News" },
    metrics: { rowHeight: 120, channelColumnWidth: 200 },
    columnWidth: { get: () => 200 },
    cardScale: { get: () => 1 },
    onSlot: jest.fn(),
    compact: false,
    bare: false,
    resizing: false,
    playsRecording: false,
    nowMs: 0,
  } as React.ComponentProps<typeof GuidePinnedBand>;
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
