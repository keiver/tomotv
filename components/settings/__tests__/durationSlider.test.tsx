/** The stepped slider's labels each stay on one line under their detent, the end labels inside the track's span. */
import { DurationSlider } from "@/components/settings/DurationSlider";
import React from "react";
import { StyleSheet, Text } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("@/hooks/useCardPalette", () => ({ themedStyles: () => () => ({}) }));
jest.mock("react-native-gesture-handler", () => {
  const { View } = require("react-native");
  const chain: any = new Proxy(() => chain, { get: () => () => chain, apply: () => chain });
  return { Gesture: { Pan: () => chain, Tap: () => chain, Race: () => chain }, GestureDetector: ({ children }: { children: React.ReactNode }) => children, GestureHandlerRootView: View };
});

const OPTIONS = [
  { value: 0, label: "Off" },
  { value: 1, label: "Light" },
  { value: 2, label: "Medium" },
  { value: 3, label: "Strong" },
] as const;

it("draws every label on one line, the middle ones centered on their detent and the end ones starting at the track's ends", () => {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<DurationSlider options={OPTIONS} selected={3} onSelect={jest.fn()} />);
  });
  const track = tree.root.findAll((node) => typeof node.props.onLayout === "function")[0];
  act(() => track.props.onLayout({ nativeEvent: { layout: { width: 300 } } }));

  const labels = tree.root.findAllByType(Text);
  expect(labels.map((label) => label.props.children)).toEqual(["Off", "Light", "Medium", "Strong"]);
  for (const label of labels) {
    expect(label.props.numberOfLines).toBe(1);
    expect(StyleSheet.flatten(label.props.style)).toMatchObject({ width: 96 });
  }
  const [first, light, medium, last] = labels.map((label) => StyleSheet.flatten(label.props.style));
  expect(first).toMatchObject({ textAlign: "left", marginLeft: 24 });
  expect(light).toMatchObject({ textAlign: "center" });
  expect(medium).toMatchObject({ textAlign: "center" });
  expect(last).toMatchObject({ textAlign: "right", marginRight: 24 });
  const slots = labels.map((label) => StyleSheet.flatten(label.parent!.props.style));
  expect(slots.map((slot) => slot.alignItems)).toEqual(["flex-start", "center", "center", "flex-end"]);
  act(() => tree.unmount());
});
