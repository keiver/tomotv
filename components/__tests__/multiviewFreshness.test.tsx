/** A focused preview card's freshness caption: "seen now" under a minute, "seen earlier" past it, nothing with no picture. */
import React from "react";
import { Text } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

let mockStep = 0;
jest.mock("@/hooks/useLiveFrameAge", () => ({ useLiveFrameAge: () => mockStep }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));

import { MultiviewFreshnessCaption, previewMark } from "@/components/live-tv/multiview-freshness";

function render(step: number) {
  mockStep = step;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<MultiviewFreshnessCaption channelId="c1" />);
  });
  return tree;
}
const label = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => node.props.children);

describe("previewMark", () => {
  it("is nothing with no picture, now while fresh, earlier once aged", () => {
    expect(previewMark(-1)).toBeNull();
    expect(previewMark(0)).toEqual({ key: "liveTv.frameNow", now: true });
    expect(previewMark(1)).toEqual({ key: "liveTv.frameEarlier", now: false });
  });
});

describe("MultiviewFreshnessCaption", () => {
  it("reads seen now while the still is fresh", () => {
    expect(label(render(0))).toEqual(["liveTv.frameNow"]);
  });

  it("reads seen earlier once the still ages", () => {
    expect(label(render(1))).toEqual(["liveTv.frameEarlier"]);
  });

  it("draws nothing with no picture", () => {
    expect(label(render(-1))).toHaveLength(0);
  });
});
