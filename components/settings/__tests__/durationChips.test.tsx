/** The glass pills: the chosen one is ringed and ticked in the accent on the same resting glass as the others, so its label keeps the resting contrast. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { FocusableButton } from "@/components/FocusableButton";
import { glassTint } from "@/components/glass-button";
import { GlassSurface } from "@/components/glass-surface";
import { DurationChips } from "@/components/settings/DurationChips";
import { COLORS } from "@/constants/colors";

const options = [
  { value: 0, label: "Off" },
  { value: 1, label: "Light" },
  { value: 2, label: "Medium" },
];

describe("DurationChips", () => {
  it("rings the chosen pill in the accent, ticks it in the accent, and leaves every pill's glass at the resting tint", () => {
    const onSelect = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<DurationChips options={options} selected={2} onSelect={onSelect} />);
    });
    const pills = tree.root.findAllByType(FocusableButton);
    expect(pills.map((pill) => pill.props.title)).toEqual(["Off", "Light", "Medium"]);
    expect(pills.map((pill) => pill.props.style.borderColor)).toEqual([undefined, undefined, COLORS.ACCENT]);
    expect(pills.map((pill) => pill.props.icon?.props.color)).toEqual([undefined, undefined, COLORS.ACCENT]);
    expect(pills.map((pill) => pill.props.accessibilityState.selected)).toEqual([false, false, true]);
    expect(tree.root.findAllByType(GlassSurface).map((glass) => glass.props.tintColor)).toEqual([glassTint(COLORS.ACCENT), glassTint(COLORS.ACCENT), glassTint(COLORS.ACCENT)]);
    act(() => pills[0].props.onPress());
    expect(onSelect).toHaveBeenCalledWith(0);
    act(() => tree.unmount());
  });

  it("deepens the glass and whitens the tick under focus, the ring still on the chosen pill", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<DurationChips options={options} selected={2} onSelect={jest.fn()} />);
    });
    const chosen = () => tree.root.findAllByType(FocusableButton)[2];
    act(() => chosen().props.onFocus({ nativeEvent: {} }));
    expect(tree.root.findAllByType(GlassSurface)[2].props.tintColor).toBe(glassTint(COLORS.ACCENT, true));
    expect(chosen().props.icon.props.color).toBe("#FFFFFF");
    expect(chosen().props.style.borderColor).toBe(COLORS.ACCENT);
    act(() => tree.unmount());
  });
});
