/** Apple TV: a folder draws the same rows however many of its pages are in hand when it opens. */
import type { JellyfinItem } from "@/types/jellyfin";
import type { PackedRow } from "@/utils/artworkRows";
import React from "react";
import * as ReactNative from "react-native";
import TestRenderer, { act } from "react-test-renderer";

Object.defineProperty(ReactNative.Platform, "isTV", { value: true, configurable: true });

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
jest.mock("@/components/library-header", () => ({ LibraryHeader: () => null }));
jest.mock("@/components/live-tv/guide-channel-card", () => ({ GuideChannelCard: () => null }));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

const { LibraryGrid } = require("@/components/library-grid") as typeof import("@/components/library-grid");

const item = (id: string, aspect: number) => ({ Id: id, Name: id, Type: "Movie", PrimaryImageAspectRatio: aspect }) as JellyfinItem;
const wides = (count: number, from = 0) => Array.from({ length: count }, (_, n) => item(`wide-${from + n}`, 16 / 9));

/** The rows on screen once each listing has been shown in turn. */
async function rowsAfter(listings: JellyfinItem[][], focusItemId?: string): Promise<PackedRow<JellyfinItem>[]> {
  const base = { isLoading: false, error: null, isLoadingMore: false, hasMoreResults: false, onItemPress: jest.fn(), onLoadMore: jest.fn(), focusItemId };
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<LibraryGrid {...base} items={listings[0]} />);
  });
  for (const items of listings.slice(1)) await act(async () => tree.update(<LibraryGrid {...base} items={items} />));
  const rows = tree.root.findByType(ReactNative.FlatList).props.data as PackedRow<JellyfinItem>[];
  await act(async () => tree.unmount());
  return rows;
}

const firstPage = wides(60);
const allPages = [...firstPage, ...wides(30, 60), item("poster", 2 / 3)];

it("opens Show In Folder on the rows a browse draws when the only poster is on a later page", async () => {
  const browsed = await rowsAfter([firstPage, allPages]);
  expect(await rowsAfter([allPages], "wide-80")).toEqual(browsed);
});

it("opens a folder cached with every page on the rows a first browse drew", async () => {
  const browsed = await rowsAfter([firstPage, allPages]);
  expect(await rowsAfter([allPages])).toEqual(browsed);
});

it("keeps the columns for a folder whose first page mixes posters and wide cards", async () => {
  const [first] = await rowsAfter([[item("poster", 2 / 3), ...allPages.slice(0, -1)]]);
  expect(first.cards.map((card) => Math.round(card.width / first.cards[0].width))).toEqual([1, 2, 2, 2]);
});
