/** A folder grid ends its rows above the mini player while music plays behind it. */
import { LibraryGrid } from "@/components/library-grid";
import { MINI_PLAYER_INSET } from "@/hooks/useMiniPlayerInset";
import React from "react";
import { FlatList, StyleSheet } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

let mockInset = 0;
jest.mock("@/hooks/useMiniPlayerInset", () => ({ ...jest.requireActual("@/hooks/useMiniPlayerInset"), useMiniPlayerInset: () => mockInset }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 34 }) }));
jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn(), dismissTo: jest.fn() }), useIsFocused: () => true }));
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
jest.mock("@/components/library-header", () => ({ LibraryHeader: () => null }));
jest.mock("@/components/live-tv/guide-channel-card", () => ({ GuideChannelCard: () => null }));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@/components/card-zoom-pinch", () => ({ CardZoomPinch: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

async function bottomPadding(): Promise<number> {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <LibraryGrid
        items={[{ Id: "a", Name: "A", Type: "Movie" } as never]}
        isLoading={false}
        error={null}
        isLoadingMore={false}
        hasMoreResults={false}
        onItemPress={jest.fn()}
        onLoadMore={jest.fn()}
      />,
    );
  });
  const padding = StyleSheet.flatten(tree.root.findByType(FlatList).props.contentContainerStyle).paddingBottom;
  act(() => tree.unmount());
  return padding;
}

it("pads the grid's foot to clear the parked mini player", async () => {
  mockInset = MINI_PLAYER_INSET;
  expect(await bottomPadding()).toBe(MINI_PLAYER_INSET);
});

it("keeps its own 20pt with no mini player", async () => {
  mockInset = 0;
  expect(await bottomPadding()).toBe(20);
});
