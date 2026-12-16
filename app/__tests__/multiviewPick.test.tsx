/** The Multiview channel picker: the wall's channels, and the pressed one fills the spot it was opened for, then the screen goes back. */
import React from "react";
import { Platform } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

let mockParams: Record<string, string> = {};
const mockBack = jest.fn();
const mockUpdate = jest.fn();
const mockSearch = jest.fn();
const mockOpenResult = jest.fn();
let mockStored = { layout: "onePlusThree", spots: ["a", "b", "c", null], chosen: ["a"], strip: true };
const mockWall = [
  { Id: "c", Name: "C" },
  { Id: "d", Name: "D" },
];

jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack }), useLocalSearchParams: () => mockParams }));
jest.mock("@/hooks/useLiveTvPreferences", () => ({ useLiveTvPreferences: () => ({ autoUpdate: true }) }));
jest.mock("@/hooks/useChannelWall", () => ({ useChannelWall: () => ({ wall: mockWall, isLoading: false, isLoadingMore: false, hasMore: false, error: null, loadMore: jest.fn(), retry: jest.fn() }) }));
jest.mock("@/hooks/useLiveTvSearchRefresh", () => ({ useLiveTvSearchRefresh: () => undefined }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => mockOpenResult }));
jest.mock("@/services/jellyfinApi", () => ({ searchLiveTv: (term: string) => mockSearch(term), warmLiveTvSearch: jest.fn(async () => undefined) }));
jest.mock("@/components/header-search-reveal", () => ({ HeaderSearchReveal: () => null }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/services/liveTvPreferences", () => ({ getLiveTvPreferences: () => ({ multiview: mockStored }), updateLiveTvPreferences: (patch: object) => mockUpdate(patch) }));
jest.mock("@/components/library-grid", () => ({ LibraryGrid: () => null }));

import MultiviewPickScreen from "@/app/multiview-pick";
import { LibraryGrid } from "@/components/library-grid";

function pressIn(spot: string | undefined, channelId: string) {
  mockParams = spot === undefined ? {} : { spot };
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<MultiviewPickScreen />);
  });
  const grid = tree.root.findByType(LibraryGrid);
  expect(grid.props.items).toBe(mockWall);
  act(() => grid.props.onItemPress(mockWall.find((channel) => channel.Id === channelId)));
  act(() => tree.unmount());
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStored = { layout: "onePlusThree", spots: ["a", "b", "c", null], chosen: ["a"], strip: true };
});

describe("Multiview channel picker", () => {
  it("fills the empty spot it was opened for with the pressed channel, marks it the viewer's pick, and goes back", () => {
    pressIn("3", "d");
    expect(mockUpdate).toHaveBeenCalledWith({ multiview: { ...mockStored, spots: ["a", "b", "c", "d"], chosen: ["a", "d"] } });
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it("trades places with the spot already showing the pressed channel", () => {
    pressIn("1", "c");
    expect(mockUpdate.mock.calls[0][0].multiview.spots).toEqual(["a", "c", "b", null]);
  });

  it("fills the first spot when the spot it names is not a number", () => {
    pressIn("x", "d");
    expect(mockUpdate.mock.calls[0][0].multiview.spots).toEqual(["d", "b", "c", null]);
  });
});

describe("Multiview channel picker search", () => {
  const wasTV = Platform.isTV;
  const setTV = (value: boolean) => Object.defineProperty(Platform, "isTV", { configurable: true, get: () => value });
  const hour = 3600_000;
  const program = (id: string, startMs: number) => ({ Id: id, Name: id, Type: "Program", ChannelId: "z", StartDate: new Date(startMs).toISOString(), EndDate: new Date(startMs + hour).toISOString() });
  let tree: TestRenderer.ReactTestRenderer;
  const grid = () => tree.root.findByType(LibraryGrid).props;
  const open = () => {
    mockParams = { spot: "3" };
    act(() => {
      tree = TestRenderer.create(<MultiviewPickScreen />);
    });
  };
  const search = async (term: string) => {
    act(() => grid().headerTrailing(undefined).props.onChangeText(term));
    expect(grid().items).toEqual([]);
    expect(grid().isLoading).toBe(true);
    expect(grid().liveFramesEnabled).toBe(false);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(300);
    });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    setTV(true);
  });
  afterEach(() => {
    act(() => tree.unmount());
    setTV(wasTV);
    jest.useRealTimers();
  });

  it("lists the results in place of the wall, and the wall again once the term is cleared", async () => {
    const results = [{ Id: "z", Name: "Z", Type: "TvChannel" }];
    mockSearch.mockResolvedValue(results);
    open();
    await search("zed");
    expect(mockSearch).toHaveBeenCalledWith("zed");
    expect(grid().items).toBe(results);
    act(() => grid().headerTrailing(undefined).props.onChangeText(""));
    expect(grid().items).toBe(mockWall);
  });

  it("fills the spot with a found channel, or with the channel of a program on now", async () => {
    const results = [{ Id: "y", Name: "Y", Type: "TvChannel" }, program("now", Date.now() - hour / 2)];
    mockSearch.mockResolvedValue(results);
    open();
    await search("news");
    act(() => grid().onItemPress(results[0]));
    expect(mockUpdate.mock.calls[0][0].multiview.spots).toEqual(["a", "b", "c", "y"]);
    act(() => grid().onItemPress(results[1]));
    expect(mockUpdate.mock.calls[1][0].multiview.spots).toEqual(["a", "b", "c", "z"]);
    expect(mockOpenResult).not.toHaveBeenCalled();
  });

  it("opens a later program instead of filling the spot", async () => {
    const later = program("later", Date.now() + hour);
    mockSearch.mockResolvedValue([later]);
    open();
    await search("game");
    act(() => grid().onItemPress(later));
    expect(mockOpenResult).toHaveBeenCalledWith(later);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockBack).not.toHaveBeenCalled();
  });

  it("has no search field off Apple TV, like the wall", () => {
    setTV(false);
    open();
    expect(grid().headerTrailing).toBeUndefined();
  });
});
