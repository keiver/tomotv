/** Apple TV, an empty or failed grid: the bar's capsule and the body's button reach each other, and a failed load hides the bar's other controls. */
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
jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null }));
jest.mock("@/components/folder-grid-item", () => ({ FolderGridItem: () => null }));
jest.mock("@/components/loading-row", () => ({ LoadingRow: () => null }));
jest.mock("@/components/folder-loading-bar", () => ({ FolderLoadingBar: () => null }));
jest.mock("@/components/live-tv/guide-channel-card", () => ({ GuideChannelCard: () => null }));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

type HeaderProps = {
  onFiltersButtonRef: (node: unknown) => void;
  filtersNextFocusDown?: number;
  filtersButtonHasPreferredFocus?: boolean;
  onLeadingButtonRef: (node: unknown) => void;
  leadingNextFocusDown?: number;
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

type ErrorProps = { actionRef: (node: unknown) => void; nextFocusUp?: number };
let mockErrorProps: ErrorProps | undefined;
jest.mock("@/components/load-error", () => ({
  LoadError: (props: ErrorProps) => {
    mockErrorProps = props;
    return null;
  },
}));

const CAPSULE = { handle: 11 };
const BUTTON = { handle: 22 };
const failed = { items: [], isLoading: false, error: "offline", isLoadingMore: false, hasMoreResults: false, onItemPress: jest.fn(), onLoadMore: jest.fn(), crumbs: [{ id: "shows", name: "Shows" }] };

it("wires the empty body's button under the bar's trailing capsule, both ways", async () => {
  const { LibraryGrid } = require("@/components/library-grid") as typeof import("@/components/library-grid");
  const emptyContent = jest.fn((_focus: import("@/components/library-grid").GridEmptyFocus) => null);
  const action = { icon: "settings-outline" as const, onPress: jest.fn() };
  const headerTrailing = jest.fn((_nextFocusDown: number | undefined) => null);
  const crumbs = [{ id: "channels", name: "Channels", type: "livetv" as const }];

  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    const base = { items: [], isLoading: false, error: null, isLoadingMore: false, hasMoreResults: false, onItemPress: jest.fn(), onLoadMore: jest.fn() };
    tree = TestRenderer.create(<LibraryGrid {...base} crumbs={crumbs} headerAction={action} headerTrailing={headerTrailing} emptyContent={emptyContent} />);
  });
  expect(mockHeaderProps?.filtersNextFocusDown).toBeUndefined();

  await act(async () => {
    mockHeaderProps!.onFiltersButtonRef(CAPSULE);
    emptyContent.mock.calls.at(-1)![0].ref(BUTTON as unknown as ReactNative.ViewInstance);
  });

  expect(emptyContent.mock.calls.at(-1)![0].nextFocusUp).toBe(11);
  expect(mockHeaderProps?.filtersNextFocusDown).toBe(22);
  expect(headerTrailing).toHaveBeenLastCalledWith(22);
  await act(async () => tree.unmount());
});

it("wires a failed load's first action under the bar's leading capsule, both ways", async () => {
  const { LibraryGrid } = require("@/components/library-grid") as typeof import("@/components/library-grid");
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...failed} />);
  });
  await act(async () => {
    mockHeaderProps!.onLeadingButtonRef(CAPSULE);
    mockErrorProps!.actionRef(BUTTON);
  });

  expect(mockErrorProps?.nextFocusUp).toBe(11);
  expect(mockHeaderProps?.leadingNextFocusDown).toBe(22);
  await act(async () => tree.unmount());
});

it("drops the bar's other controls and their focus claim on a failed load, keeping Filters for a selection", async () => {
  const { LibraryGrid } = require("@/components/library-grid") as typeof import("@/components/library-grid");
  const openFilters = jest.fn();
  const action = { icon: "settings-outline" as const, onPress: jest.fn() };
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...failed} onOpenFilters={openFilters} headerAction={action} headerTrailing={<ReactNative.View />} />);
  });
  expect(mockHeaderProps).toMatchObject({ filtersButtonHasPreferredFocus: false });
  expect(mockHeaderProps?.onOpenFilters).toBeUndefined();
  expect(mockHeaderProps?.action).toBeUndefined();
  expect(mockHeaderProps?.trailing).toBeUndefined();

  await act(async () => {
    tree.update(<LibraryGrid {...failed} onOpenFilters={openFilters} activeFilterCount={2} />);
  });
  expect(mockHeaderProps?.onOpenFilters).toBe(openFilters);
  await act(async () => tree.unmount());
});
