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
  it("keeps resize available while mute and record wait for playback", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    const buttons = (playing: boolean) => (
      <PinnedCornerButtons
        accent={ACCENT}
        muted={false}
        playing={playing}
        onToggleMute={jest.fn()}
        record={{ icon: "radio-button-on", label: "Record", recording: false, onPress: jest.fn() }}
        size={{ extended: true, onToggle: jest.fn() }}
        inset={{ top: 0, right: 0 }}
      />
    );
    act(() => {
      tree = TestRenderer.create(buttons(false));
    });
    const icons = () => tree.root.findAll((node) => !!node.props.icon).map((node) => node.props.icon);
    expect(icons()).toEqual(["contract-outline"]);
    act(() => tree.update(buttons(true)));
    expect(icons()).toEqual(["volume-high-outline", "radio-button-on", "contract-outline"]);
    act(() => tree.unmount());
  });

  it("is the accent color when nothing records", () => {
    expect(recordColor(false)).toBe(ACCENT);
  });

  it("is red while a recording runs", () => {
    expect(recordColor(true)).toBe(COLORS.DESTRUCTIVE);
  });
});
