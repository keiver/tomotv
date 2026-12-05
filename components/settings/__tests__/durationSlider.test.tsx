/** The stepped slider's labels each stay on one line under their detent. */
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

it("draws every label on one line, in a box wider than the slot it is centred on", () => {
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
    expect(StyleSheet.flatten(label.props.style)).toMatchObject({ width: 96, textAlign: "center" });
  }
  act(() => tree.unmount());
});
