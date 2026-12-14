/** The record button over a playing channel: red while a recording runs, the theme's accent otherwise. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { PinnedCornerButtons } from "@/components/live-tv/pinned-corner-buttons";
import { COLORS } from "@/constants/colors";

jest.mock("@/components/glass-icon-button", () => ({
  GlassIconButton: ({ icon, color }: { icon: string; color: string }) => {
    const { Text } = require("react-native");
    return <Text testID={`button:${icon}`}>{color}</Text>;
  },
}));
jest.mock("@/components/close-overlay-button", () => ({ CloseOverlayButton: () => null }));

const ACCENT = "#F4C542";

function recordColor(recording: boolean) {
  let tree: TestRenderer.ReactTestRenderer | undefined;
  act(() => {
    tree = TestRenderer.create(
      <PinnedCornerButtons
        accent={ACCENT}
        muted={false}
        onToggleMute={() => {}}
        record={{ icon: recording ? "stop" : "radio-button-on", label: "Record", recording, onPress: () => {} }}
        inset={{ top: 0, right: 0 }}
      />,
    );
  });
  const color = tree!.root.findByProps({ testID: `button:${recording ? "stop" : "radio-button-on"}` }).props.children;
  act(() => tree!.unmount());
  return color;
}

describe("PinnedCornerButtons record button", () => {
  it("is the accent color when nothing records", () => {
    expect(recordColor(false)).toBe(ACCENT);
  });

  it("is red while a recording runs", () => {
    expect(recordColor(true)).toBe(COLORS.DESTRUCTIVE);
  });
});
