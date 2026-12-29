/** Apple TV, a grid that failed to load: Retry and the bar's leading capsule reach each other, the bar keeps Filters only for a selection, and a retry load has a focus holder. */
import React from "react";
import * as ReactNative from "react-native";
import TestRenderer, { act } from "react-test-renderer";

Object.defineProperty(ReactNative.Platform, "isTV", { value: true, configurable: true });

jest.mock("react-native/Libraries/ReactNative/RendererProxy", () => ({
  ...jest.requireActual("react-native/Libraries/ReactNative/RendererProxy"),
  findNodeHandle: (node: { handle: number } | null) => node?.handle ?? null,
}));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) }));
jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn(), dismissTo: jest.fn(), dismissAll: jest.fn() }), useIsFocused: () => true }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312", onAccent: "#000" }), themedStyles: () => () => ({}) }));
jest.mock("@/hooks/useLiveFrameViewport", () => ({ useLiveFrameViewport: () => ({ viewabilityPairs: [], visibleChannelIds: new Set() }) }));
jest.mock("@/services/liveFrames", () => ({ clearLiveFrameFocus: jest.fn(), setLiveFrameFocus: jest.fn() }));
jest.mock("@/services/connectionRecovery", () => ({ getRecoveryStatus: () => "idle", subscribeRecoveryStatus: () => () => {} }));
jest.mock("@/services/jellyfinApi", () => ({ isFolder: () => false, signOut: jest.fn() }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/utils/logger", () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/folder-backdrop", () => ({ FolderBackdrop: () => null }));
jest.mock("@/components/folder-grid-item", () => ({ FolderGridItem: () => null }));
jest.mock("@/components/loading-row", () => ({ LoadingRow: () => null }));
jest.mock("@/components/folder-loading-bar", () => ({ FolderLoadingBar: () => null }));
jest.mock("@/components/live-tv/guide-channel-card", () => ({ GuideChannelCard: () => null }));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

type ButtonProps = { title?: string; nextFocusUp?: number; hasTVPreferredFocus?: boolean; onFocus?: () => void; ref?: (node: unknown) => void };
let mockButtons: ButtonProps[] = [];
jest.mock("@/components/FocusableButton", () => ({
  FocusableButton: (props: ButtonProps) => {
    mockButtons.push(props);
    return null;
  },
}));

type HeaderProps = {
  onLeadingButtonRef: (node: unknown) => void;
  leadingNextFocusDown?: number;
  filtersButtonHasPreferredFocus?: boolean;
  onOpenFilters?: () => void;
  action?: unknown;
  trailing?: unknown;
};
let mockHeaderProps: HeaderProps | undefined;
jest.mock("@/components/library-header", () => ({
  LibraryHeader: (props: HeaderProps) => {
    mockHeaderProps = props;
    return null;
  },
}));

const CAPSULE = { handle: 11 };
const BUTTON = { handle: 22 };
const crumbs = [{ id: "shows", name: "Shows", type: "folder" as const }];
const failed = { items: [], isLoading: false, error: "offline", isLoadingMore: false, hasMoreResults: false, onItemPress: jest.fn(), onLoadMore: jest.fn(), onRetry: jest.fn(), crumbs };
const lastButton = (title: string) => [...mockButtons].reverse().find((button) => button.title === title)!;
const loadGrid = () => (require("@/components/library-grid") as typeof import("@/components/library-grid")).LibraryGrid;

beforeEach(() => {
  mockButtons = [];
  mockHeaderProps = undefined;
});

it("wires Retry under the bar's leading capsule, both ways, and only Retry", async () => {
  const LibraryGrid = loadGrid();
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...failed} />);
  });
  await act(async () => {
    mockHeaderProps!.onLeadingButtonRef(CAPSULE);
    lastButton("common.retry").ref!(BUTTON);
  });

  expect(lastButton("common.retry").nextFocusUp).toBe(11);
  expect(lastButton("common.switchServer").nextFocusUp).toBeUndefined();
  expect(mockHeaderProps?.leadingNextFocusDown).toBe(22);
  await act(async () => tree.unmount());
});

it("gives up Retry's focus claim once Retry has had focus", async () => {
  const LibraryGrid = loadGrid();
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...failed} />);
  });
  expect(lastButton("common.retry").hasTVPreferredFocus).toBe(true);

  await act(async () => lastButton("common.retry").onFocus!());
  expect(lastButton("common.retry").hasTVPreferredFocus).toBe(false);
  await act(async () => tree.unmount());
});

it("drops the bar's trailing controls and their focus claim, keeping Filters for a selection", async () => {
  const LibraryGrid = loadGrid();
  const openFilters = jest.fn();
  const action = { icon: "settings-outline" as const, onPress: jest.fn() };
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...failed} onOpenFilters={openFilters} headerAction={action} headerTrailing={<ReactNative.View />} />);
  });
  expect(mockHeaderProps?.onOpenFilters).toBeUndefined();
  expect(mockHeaderProps?.action).toBeUndefined();
  expect(mockHeaderProps?.trailing).toBeUndefined();
  expect(mockHeaderProps?.filtersButtonHasPreferredFocus).toBe(false);

  await act(async () => {
    tree.update(<LibraryGrid {...failed} onOpenFilters={openFilters} activeFilterCount={2} />);
  });
  expect(mockHeaderProps?.onOpenFilters).toBe(openFilters);
  await act(async () => tree.unmount());
});

it("mounts a focus holder for a load that starts from the failed state", async () => {
  const LibraryGrid = loadGrid();
  const holders = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => node.props.isTVSelectable === true && node.props.hasTVPreferredFocus === true);
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...failed} />);
  });
  expect(holders(tree)).toHaveLength(0);

  await act(async () => {
    tree.update(<LibraryGrid {...failed} isLoading error={null} />);
  });
  expect(holders(tree).length).toBeGreaterThan(0);
  await act(async () => tree.unmount());
});
