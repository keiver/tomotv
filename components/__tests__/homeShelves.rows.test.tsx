/** Home draws Tomo's rows or the account's Jellyfin sections, gives the launch focus to the top row with cards and holds the row in hand in place. */
import { DEFAULT_UI_PREFERENCES, updateUiPreferences } from "@/services/uiPreferences";
import React from "react";
import { Platform, ScrollView } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
const { HomeShelves } = require("@/components/home-shelves") as typeof import("@/components/home-shelves");

type RowProps = { row: { kind: string; viewId?: string; group?: string }; hidden: boolean; claimsFocus: boolean; onSettled: (hasCards: boolean) => void; onItemFocus: () => void };
type ContinueProps = { mediaTypes?: string; nextUp?: boolean; hidden?: boolean; claimsFocus?: boolean; onSettled?: (hasCards: boolean) => void };

let mockSetup: { sections: string[]; latestExcludes: string[] } | null = null;
const mockSetupAskedWith: boolean[] = [];

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) }));
jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn() }), useIsFocused: () => true }));
jest.mock("@/hooks/useMiniPlayerInset", () => ({ useMiniPlayerInset: () => 0, miniPlayerPadding: (own: number) => own }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312", onAccent: "#000" }), themedStyles: () => () => ({}) }));
jest.mock("@/hooks/useItemLongPress", () => ({ useItemLongPress: () => jest.fn() }));
jest.mock("@/hooks/useRecordingStatus", () => ({ useIsRecording: () => () => false }));
jest.mock("@/hooks/useHomeSetup", () => ({
  useHomeSetup: (enabled: boolean) => {
    mockSetupAskedWith.push(enabled);
    return enabled ? mockSetup : null;
  },
}));
jest.mock("@/services/connectionRecovery", () => ({ getRecoveryStatus: () => "idle", subscribeRecoveryStatus: () => () => {} }));
jest.mock("@/services/jellyfinApi", () => ({ isFolder: () => true, signOut: jest.fn() }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/continue-watching-row", () => ({ ContinueWatchingRow: () => null }));
jest.mock("@/components/home-item-row", () => ({ HomeItemRow: () => null }));
jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null }));
jest.mock("@/components/loading-row", () => ({ LoadingRow: () => null }));
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data, renderItem }: { data: unknown[]; renderItem: (item: unknown, index: number, height: number) => React.ReactNode }) => (
    <>{data.map((item, index) => renderItem(item, index, 200))}</>
  ),
}));
jest.mock("@/components/folder-grid-item", () => ({ FolderGridItem: () => null }));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@/components/card-zoom-pinch", () => ({ CardZoomPinch: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

const { ContinueWatchingRow } = jest.requireMock("@/components/continue-watching-row") as { ContinueWatchingRow: React.ComponentType<ContinueProps> };
const { HomeItemRow } = jest.requireMock("@/components/home-item-row") as { HomeItemRow: React.ComponentType<RowProps> };
const { FolderGridItem } = jest.requireMock("@/components/folder-grid-item") as { FolderGridItem: React.ComponentType<{ hasTVPreferredFocus?: boolean; onItemFocus?: () => void }> };
const { LoadingRow } = jest.requireMock("@/components/loading-row") as { LoadingRow: React.ComponentType };

const LIBRARIES = [
  { Id: "movies", Name: "Movies", Type: "CollectionFolder", CollectionType: "movies" },
  { Id: "shows", Name: "Shows", Type: "CollectionFolder", CollectionType: "tvshows" },
] as never[];

async function render() {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<HomeShelves libraries={LIBRARIES} isLoading={false} error={null} onRetry={jest.fn()} onLibraryPress={jest.fn()} />);
  });
  return tree;
}
const itemRows = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(HomeItemRow).map((node) => node.props);
const rowNamed = (tree: TestRenderer.ReactTestRenderer, kind: string) => itemRows(tree).find((props) => props.row.kind === kind) as RowProps;
const libraryClaims = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(FolderGridItem).map((node) => node.props.hasTVPreferredFocus);

beforeEach(() => {
  jest.useFakeTimers();
  mockSetup = null;
  mockSetupAskedWith.length = 0;
});
afterEach(() => {
  jest.useRealTimers();
  updateUiPreferences({ homeLayout: DEFAULT_UI_PREFERENCES.homeLayout, homeFavorites: DEFAULT_UI_PREFERENCES.homeFavorites });
});

describe("the Tomo layout", () => {
  it("draws Libraries, Continue with next-up, Favorites and New, every row at once, and never reads the account's sections", async () => {
    const tree = await render();
    expect(tree.root.findByType(ContinueWatchingRow).props).toMatchObject({ mediaTypes: "Video,Audio", nextUp: true, hidden: false, claimsFocus: false });
    expect(itemRows(tree).map((props) => [props.row.kind, props.hidden, props.claimsFocus])).toEqual([
      ["favorites", false, false],
      ["latest", false, false],
    ]);
    expect(libraryClaims(tree)).toEqual([true, false]);
    expect(mockSetupAskedWith.every((asked) => asked === false)).toBe(true);
    act(() => tree.unmount());
  });

  it("draws a favorites row per kind, or none, by the viewer's choice", async () => {
    act(() => updateUiPreferences({ homeFavorites: "byType" }));
    const tree = await render();
    expect(
      itemRows(tree)
        .filter((props) => props.row.kind === "favorites")
        .map((props) => props.row.group),
    ).toEqual(["movies", "shows", "episodes", "videos", "collections", "albums", "songs", "channels"]);
    act(() => updateUiPreferences({ homeFavorites: "hidden" }));
    expect(itemRows(tree).map((props) => props.row.kind)).toEqual(["latest"]);
    act(() => tree.unmount());
  });
});

describe("the Jellyfin layout", () => {
  beforeEach(() => act(() => updateUiPreferences({ homeLayout: "jellyfin", homeFavorites: "hidden" })));

  it("shows the loading row until the account's sections arrive", async () => {
    const tree = await render();
    expect(tree.root.findAllByType(LoadingRow)).toHaveLength(1);
    expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);
    act(() => tree.unmount());
  });

  it("draws the account's sections in the account's order", async () => {
    mockSetup = { sections: ["nextup", "smalllibrarytiles", "resume", "latestmedia"], latestExcludes: ["shows"] };
    const tree = await render();
    expect(itemRows(tree).map((props) => [props.row.kind, props.row.viewId])).toEqual([
      ["nextUp", undefined],
      ["latest", "movies"],
    ]);
    expect(tree.root.findByType(ContinueWatchingRow).props).toMatchObject({ mediaTypes: "Video", nextUp: false });
    act(() => tree.unmount());
  });

  it("gives the launch focus to the top row and holds the rows under it until it answers", async () => {
    mockSetup = { sections: ["nextup", "smalllibrarytiles"], latestExcludes: [] };
    const tree = await render();
    expect(rowNamed(tree, "nextUp")).toMatchObject({ hidden: false, claimsFocus: true });
    expect(tree.root.findAllByType(FolderGridItem)).toHaveLength(0);

    act(() => rowNamed(tree, "nextUp").onSettled(true));
    expect(libraryClaims(tree)).toEqual([false, false]);
    expect(rowNamed(tree, "nextUp").claimsFocus).toBe(true);
    act(() => tree.unmount());
  });

  it("passes the launch focus to Libraries when the row above answers empty", async () => {
    mockSetup = { sections: ["nextup", "smalllibrarytiles"], latestExcludes: [] };
    const tree = await render();
    act(() => rowNamed(tree, "nextUp").onSettled(false));
    expect(libraryClaims(tree)).toEqual([true, false]);
    expect(rowNamed(tree, "nextUp").claimsFocus).toBe(false);
    act(() => tree.unmount());
  });

  it("stops waiting on a row that never answers", async () => {
    mockSetup = { sections: ["nextup", "smalllibrarytiles"], latestExcludes: [] };
    const tree = await render();
    act(() => jest.advanceTimersByTime(2500));
    expect(libraryClaims(tree)).toEqual([true, false]);
    act(() => tree.unmount());
  });

  it("drops the launch claim once a card holds focus, and holds that card's row in place", async () => {
    mockSetup = { sections: ["smalllibrarytiles", "nextup", "latestmedia"], latestExcludes: [] };
    const tree = await render();
    expect(tree.root.findByType(ScrollView).props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });

    act(() => rowNamed(tree, "latest").onItemFocus());
    expect(tree.root.findByType(ScrollView).props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 2 });
    expect(libraryClaims(tree)).toEqual([false, false]);
    act(() => tree.unmount());
  });
});
