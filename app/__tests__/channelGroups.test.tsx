/** The groups picker: the current group is ticked, and a pick switches and returns. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import ChannelGroupsScreen from "@/app/channel-groups";
import { getLiveTvPreferences, updateLiveTvPreferences } from "@/services/liveTvPreferences";

const mockBack = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack }) }));
jest.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
jest.mock("@/utils/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn() } }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/hooks/useChannelFilterChoices", () => ({
  useChannelFilterChoices: () => [
    { filter: "all", label: "All" },
    { filter: "category:news", label: "News" },
  ],
}));

jest.mock("@/components/settings/ListRow", () => ({
  ListRow: ({ title, onPress, trailingIcon }: { title: string; onPress: () => void; trailingIcon?: unknown }) => {
    const { Text } = require("react-native");
    return <Text testID={`row:${title}`} accessibilityState={{ checked: !!trailingIcon }} onPress={onPress} />;
  },
}));

const row = (tree: TestRenderer.ReactTestRenderer, title: string) => tree.root.findByProps({ testID: `row:${title}` });
const ticked = (tree: TestRenderer.ReactTestRenderer, title: string) => row(tree, title).props.accessibilityState.checked;
const titles = (tree: TestRenderer.ReactTestRenderer) =>
  tree.root.findAll((node) => typeof node.type === "string" && String(node.props.testID ?? "").startsWith("row:")).map((node) => node.props.testID.slice(4));

function mount() {
  let tree: TestRenderer.ReactTestRenderer | undefined;
  act(() => {
    tree = TestRenderer.create(<ChannelGroupsScreen />);
  });
  return tree!;
}

const press = (tree: TestRenderer.ReactTestRenderer, title: string) => act(() => row(tree, title).props.onPress());

describe("Channel groups", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    updateLiveTvPreferences({ groups: [], favorites: [], filter: "all" });
  });

  it("picks a filter and returns", () => {
    const tree = mount();
    expect(titles(tree)).toEqual(["All", "News"]);
    expect(ticked(tree, "All")).toBe(true);
    press(tree, "News");
    expect(getLiveTvPreferences().filter).toBe("category:news");
    expect(mockBack).toHaveBeenCalledTimes(1);
  });
});
