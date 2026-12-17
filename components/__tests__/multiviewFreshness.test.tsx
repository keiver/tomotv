/** The scroll-list card's freshness pill: NOW in the live tone under a minute, EARLIER in grey past it, nothing with no picture. */
import React from "react";
import { StyleSheet, Text, View } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

let mockStep = 0;
jest.mock("@/hooks/useLiveFrameAge", () => ({ useLiveFrameAge: () => mockStep }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));

import { MultiviewFreshnessBadge, previewMark } from "@/components/live-tv/multiview-freshness";

function render(step: number) {
  mockStep = step;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<MultiviewFreshnessBadge channelId="c1" />);
  });
  return tree;
}
const pill = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-freshness-badge");
const label = (tree: TestRenderer.ReactTestRenderer) => tree.root.findByType(Text).props.children;
const color = (tree: TestRenderer.ReactTestRenderer) => StyleSheet.flatten(pill(tree)[0].props.style).backgroundColor;

describe("previewMark", () => {
  it("is nothing with no picture, NOW while fresh, EARLIER once aged", () => {
    expect(previewMark(-1)).toBeNull();
    expect(previewMark(0)).toEqual({ key: "liveTv.frameNow", now: true });
    expect(previewMark(1)).toEqual({ key: "liveTv.frameEarlier", now: false });
  });
});

describe("MultiviewFreshnessBadge", () => {
  it("shows NOW in the live red while the still is fresh", () => {
    const tree = render(0);
    expect(label(tree)).toBe("liveTv.frameNow");
    expect(color(tree)).toBe("#D70015");
  });

  it("shows EARLIER in grey once the still ages", () => {
    const tree = render(1);
    expect(label(tree)).toBe("liveTv.frameEarlier");
    expect(color(tree)).toBe("#48484A");
  });

  it("draws nothing with no picture", () => {
    expect(pill(render(-1))).toHaveLength(0);
  });
});
