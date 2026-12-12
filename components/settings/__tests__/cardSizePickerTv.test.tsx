/** The card size picker on TV: larger miniature cards, each one focusable, the focused one framed in white around the chosen one's accent ring. */
import React from "react";
import { Platform, StyleSheet } from "react-native";
import TestRenderer, { act } from "react-test-renderer";
import { COLORS } from "@/constants/colors";

Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
// Read after the flag: the picker fixes its platform at import.
const { CardSizePicker, optionLook, previewMetrics } = require("@/components/settings/CardSizePicker") as typeof import("@/components/settings/CardSizePicker");

const borderOf = (node: TestRenderer.ReactTestInstance) => StyleSheet.flatten(node.props.style)?.borderColor;

describe("CardSizePicker on TV", () => {
  it("draws the cards at the TV scale, the largest inside its cell with the frame around it", () => {
    expect(previewMetrics(1)).toEqual({ width: 53, height: 80, borderRadius: 12, standHeight: 15 });
    expect(previewMetrics(1.5).width + 2 * (4 + 4)).toBeLessThanOrEqual(140);
  });

  it("frames the focused card and whitens its label, and keeps the chosen card's ring and accent label under focus", () => {
    expect(optionLook(false, true)).toEqual({ ringed: false, framed: true, label: "focused" });
    expect(optionLook(true, true)).toEqual({ ringed: true, framed: true, label: "chosen" });
    expect(optionLook(true, false)).toEqual({ ringed: true, framed: false, label: "chosen" });
    expect(optionLook(false, false)).toEqual({ ringed: false, framed: false, label: "resting" });
  });

  it("makes every size focusable, with no focus lift, and a press picks it", () => {
    const onSelect = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<CardSizePicker sizes={[0.75, 1, 1.25, 1.5]} selected={1} format={(size) => `${Math.round(size * 100)}%`} onSelect={onSelect} />);
    });
    const options = tree.root.findAll(
      (node) => typeof node.props.testID === "string" && node.props.testID.startsWith("card-size-") && typeof node.props.onPress === "function" && "isTVSelectable" in node.props,
    );
    expect(options.map((node) => node.props.accessibilityLabel)).toEqual(["75%", "100%", "125%", "150%"]);
    expect(options.every((node) => node.props.isTVSelectable === true && node.props.tvParallaxProperties.enabled === false)).toBe(true);
    act(() => options[3].props.onPress());
    expect(onSelect).toHaveBeenCalledWith(1.5);
    act(() => tree.unmount());
  });

  it("draws a white frame around the card that takes focus and a transparent one at rest", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<CardSizePicker sizes={[0.75, 1]} selected={1} format={(size) => `${Math.round(size * 100)}%`} onSelect={jest.fn()} />);
    });
    const host = () => tree.root.findAll((node) => typeof node.type === "string" && node.props.testID === "card-size-75")[0];
    const frames = () => host().findAll((node) => typeof node.type === "string" && StyleSheet.flatten(node.props.style)?.padding === 4);
    expect(frames().map(borderOf)).toEqual(["transparent"]);
    act(() => host().props.onFocus({ nativeEvent: {} }));
    expect(frames().map(borderOf)).toEqual([COLORS.BORDER_FOCUSED]);
    act(() => host().props.onBlur({ nativeEvent: {} }));
    expect(frames().map(borderOf)).toEqual(["transparent"]);
    act(() => tree.unmount());
  });
});
