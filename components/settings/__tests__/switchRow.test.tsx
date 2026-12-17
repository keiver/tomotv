/** An on/off settings row on touch and the Mac: the system switch in the theme's color, flipped by the switch or by the row. */
import { ListRow } from "@/components/settings/ListRow";
import { currentPalette } from "@/hooks/useCardPalette";
import React from "react";
import { Switch } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

function render(row: React.ReactElement) {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(row);
  });
  return tree;
}

/** The row's own press target, found by the label it announces. */
const target = (tree: TestRenderer.ReactTestRenderer, title: string) => tree.root.findAll((node) => node.props.accessibilityLabel === title)[0];

describe("an on/off row", () => {
  it("draws the switch in the theme's color with the row's state, and both the switch and the row flip it", () => {
    const flip = jest.fn();
    const tree = render(<ListRow title="Lyrics" switchedOn onPress={flip} />);
    const control = tree.root.findByType(Switch);
    expect(control.props.value).toBe(true);
    expect(control.props.trackColor.true).toBe(currentPalette().accent);
    act(() => control.props.onValueChange(false));
    act(() => target(tree, "Lyrics").props.onPress());
    expect(flip).toHaveBeenCalledTimes(2);
    act(() => tree.unmount());
  });

  it("is announced as a switch that is on or off", () => {
    const tree = render(<ListRow title="Lyrics" switchedOn={false} onPress={jest.fn()} />);
    const row = target(tree, "Lyrics");
    expect(row.props.accessibilityRole).toBe("switch");
    expect(row.props.accessibilityState).toEqual({ checked: false });
    act(() => tree.unmount());
  });

  it("turns the switch itself off limits when the row is disabled", () => {
    const tree = render(<ListRow title="Lyrics" switchedOn={false} onPress={jest.fn()} disabled />);
    expect(tree.root.findByType(Switch).props.disabled).toBe(true);
    act(() => tree.unmount());
  });

  it("leaves a row that is not on/off without a switch, as a button", () => {
    const tree = render(<ListRow title="Language" onPress={jest.fn()} />);
    expect(tree.root.findAllByType(Switch)).toHaveLength(0);
    expect(target(tree, "Language").props.accessibilityRole).toBe("button");
    act(() => tree.unmount());
  });
});
