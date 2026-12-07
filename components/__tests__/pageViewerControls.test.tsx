import React from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import TestRenderer, { act } from "react-test-renderer";
import * as Reanimated from "react-native-reanimated";

jest.mock("react-native-gesture-handler", () => {
  const { View } = require("react-native");
  const chain: any = new Proxy(() => chain, { get: () => () => chain, apply: () => chain });
  const gesture = () => chain;
  return {
    Gesture: { Pinch: gesture, Tap: gesture, Pan: gesture, Simultaneous: gesture, Race: gesture, Exclusive: gesture },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
    GestureHandlerRootView: View,
  };
});
jest.mock("expo-image", () => ({ Image: () => null }));
jest.mock("expo-glass-effect", () => ({ GlassContainer: require("react-native").View }));
jest.mock("@/components/glass-surface", () => ({ GlassSurface: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/services/macKeyCommands", () => ({ claimMacContextKeys: () => () => {}, subscribeMacKeyCommand: () => () => {} }));

let mockTvHandler: (event: { eventType: string }) => void;
jest.mock("react-native/Libraries/Components/TV/useTVEventHandler", () => ({
  __esModule: true,
  default: (handler: typeof mockTvHandler) => {
    mockTvHandler = handler;
  },
}));

import { PageViewer, type PageViewerHandle, type PageViewerProps } from "@/components/page-viewer";
import { PageTurnControls } from "@/components/page-turn-controls";
import { GlassActionCluster } from "@/components/glass-action-cluster";

let tree: TestRenderer.ReactTestRenderer;
const platformIsTV = Platform.isTV;
const onIndexChange = jest.fn();
const onLeave = jest.fn();
const defaults: PageViewerProps = {
  pages: 3,
  uriAt: (index) => `file:///page-${index}.jpg`,
  onIndexChange,
  onLeave,
  zoomMode: "none",
  triggerLabel: "Book actions",
  accessibilityLabel: "Book",
  previousLabel: "Previous page",
  nextLabel: "Next page",
  keyOwner: "book-reader",
  showPageControls: true,
};

function mount(props: Partial<PageViewerProps> = {}) {
  act(() => {
    tree = TestRenderer.create(<PageViewer {...defaults} {...props} />);
  });
}

function button(label: string) {
  return tree.root.findAll((node) => node.props.accessibilityLabel === label && typeof node.props.onPress === "function")[0];
}

function chrome() {
  return tree.root.findByType(PageTurnControls).parent!;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  Object.defineProperty(Platform, "isTV", { value: false, configurable: true });
  // Complete the fade so the test exercises the same visibility/touch gating as native.
  jest.spyOn(Reanimated, "withTiming").mockImplementation((value, _config, callback) => {
    callback?.(true);
    return value as any;
  });
});

afterEach(() => {
  act(() => tree?.unmount());
  Object.defineProperty(Platform, "isTV", { value: platformIsTV, configurable: true });
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test("with no actions there is no menu: Close is its own button and the top right control is drawn in the chrome", () => {
  mount({ topRight: <Text>text size</Text> });
  expect(tree.root.findAllByType(GlassActionCluster)).toHaveLength(0);
  expect(button("Book actions")).toBeUndefined();
  act(() => button("Close").props.onPress());
  expect(onLeave).toHaveBeenCalledTimes(1);
  expect(
    chrome()
      .findAllByType(Text)
      .map((node) => node.props.children),
  ).toContain("text size");
  act(() => jest.advanceTimersByTime(3000));
  expect(chrome().props.pointerEvents).toBe("none");
});

test("an open menu holds the controls up until it closes", () => {
  mount({ actions: [{ key: "slideshow", icon: "play", label: "Play slideshow", onPress: jest.fn() }] });
  act(() => button("Book actions").props.onPress());
  expect(tree.root.findByType(GlassActionCluster).props.expanded).toBe(true);
  act(() => jest.advanceTimersByTime(4000));
  expect(chrome().props.pointerEvents).toBe("box-none");
  act(() => button("Book actions").props.onPress());
  act(() => jest.advanceTimersByTime(3000));
  expect(chrome().props.pointerEvents).toBe("none");
});

test("touch arrows turn one page at a time and disable at the book's ends", () => {
  mount();
  expect(button("Previous page").props.disabled).toBe(true);
  act(() => button("Next page").props.onPress());
  expect(onIndexChange).toHaveBeenLastCalledWith(1);
  expect(button("Previous page").props.disabled).toBe(false);
  act(() => button("Next page").props.onPress());
  expect(onIndexChange).toHaveBeenLastCalledWith(2);
  expect(button("Next page").props.disabled).toBe(true);
  act(() => button("Previous page").props.onPress());
  expect(onIndexChange).toHaveBeenLastCalledWith(1);
});

test("page turns restart auto-hide, and pointer activity restores hidden controls", () => {
  mount();
  act(() => jest.advanceTimersByTime(2000));
  act(() => button("Next page").props.onPress());
  act(() => jest.advanceTimersByTime(2000));
  expect(chrome().props.pointerEvents).toBe("box-none");
  act(() => jest.advanceTimersByTime(1000));
  expect(chrome().props.pointerEvents).toBe("none");
  expect(chrome().props.accessibilityElementsHidden).toBe(true);
  act(() =>
    tree.root
      .findAllByType(View)
      .find((node) => node.props.onPointerMove)!
      .props.onPointerMove(),
  );
  expect(chrome().props.pointerEvents).toBe("box-none");
});

test("repagination holds the controls visible and disables touch page turns", () => {
  mount({ initialIndex: 1, holdChrome: true });
  act(() => jest.advanceTimersByTime(4000));
  expect(chrome().props.pointerEvents).toBe("box-none");
  expect(button("Previous page").props.disabled).toBe(true);
  expect(button("Next page").props.disabled).toBe(true);
  act(() => tree.update(<PageViewer {...defaults} initialIndex={1} holdChrome={false} />));
  expect(button("Previous page").props.disabled).toBe(false);
  expect(button("Next page").props.disabled).toBe(false);
  act(() => jest.advanceTimersByTime(3000));
  expect(chrome().props.pointerEvents).toBe("none");
});

test("TV arrows are visual hints; the focus holder and remote still control reading", () => {
  Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
  const onSelect = jest.fn();
  mount({ initialIndex: 1, onSelect });
  expect(tree.root.findByType(PageTurnControls).findAll((node) => typeof node.props.onPress === "function")).toHaveLength(0);
  expect(button("Book").props.isTVSelectable).toBe(true);
  expect(chrome().props.pointerEvents).toBe("none");
  act(() => jest.advanceTimersByTime(3000));
  expect(StyleSheet.flatten(chrome().props.style).opacity).toBe(0);
  act(() => mockTvHandler({ eventType: "right" }));
  expect(onIndexChange).toHaveBeenLastCalledWith(2);
  expect(StyleSheet.flatten(chrome().props.style).opacity).toBe(1);
  act(() => jest.advanceTimersByTime(3000));
  act(() => button("Book").props.onPress());
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(StyleSheet.flatten(chrome().props.style).opacity).toBe(1);
});

test("on TV the overlay stays outside the layer that fades, and the hint fades with the arrows", () => {
  Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
  mount({ overlay: <Text>2 / 3</Text>, tvHint: <Text>Text size</Text> });
  const texts = (node: TestRenderer.ReactTestInstance) => node.findAllByType(Text).map((text) => text.props.children);
  act(() => jest.advanceTimersByTime(3000));
  expect(StyleSheet.flatten(chrome().props.style).opacity).toBe(0);
  expect(texts(chrome())).toContain("Text size");
  expect(texts(chrome())).not.toContain("2 / 3");
  expect(texts(tree.root)).toContain("2 / 3");
});

test("other page viewers retain the icon menu without side arrows", () => {
  mount({ showPageControls: false, actions: [{ key: "slideshow", icon: "play", label: "Play slideshow", onPress: jest.fn() }] });
  expect(tree.root.findAllByType(PageTurnControls)).toHaveLength(0);
  expect(tree.root.findByType(GlassActionCluster).props.actions.map((action: { key: string }) => action.key)).toEqual(["close", "slideshow"]);
});

test("repagination blocks remote and imperative page steps while allowing the new layout to land", () => {
  const ref = React.createRef<PageViewerHandle>();
  act(() => {
    tree = TestRenderer.create(<PageViewer {...defaults} ref={ref} initialIndex={1} navigationDisabled />);
  });
  act(() => mockTvHandler({ eventType: "right" }));
  act(() => ref.current?.step(-1));
  expect(onIndexChange).not.toHaveBeenCalled();
  expect(button("Previous page").props.disabled).toBe(true);
  act(() => ref.current?.goTo(2, 1, "fade"));
  expect(onIndexChange).toHaveBeenCalledWith(2);
  act(() => tree.update(<PageViewer {...defaults} ref={ref} initialIndex={1} navigationDisabled={false} />));
  act(() => mockTvHandler({ eventType: "left" }));
  expect(onIndexChange).toHaveBeenLastCalledWith(1);
});
