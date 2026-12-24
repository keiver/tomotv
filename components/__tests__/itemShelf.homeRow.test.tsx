/** A shelf as a home row: it reports whether it holds cards, stays undrawn while hidden, puts the launch focus on its first card when told to, and names the programme on a channel when told to. */
import { ItemShelf } from "@/components/item-shelf";
import { notifyRemoteUserData } from "@/services/jellyfin/events";
import type { JellyfinItem } from "@/types/jellyfin";
import { createNearRows } from "@/utils/nearRows";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

let mockFavoriteChange = () => {};
let mockCards: { hideAiring?: boolean; hasTVPreferredFocus?: boolean }[] = [];

jest.mock("expo-router", () => ({ useFocusEffect: (effect: () => void | (() => void)) => require("react").useEffect(effect, [effect]) }));
jest.mock("@/hooks/useItemLongPress", () => ({ useItemLongPress: () => jest.fn() }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => jest.fn() }));
jest.mock("@/hooks/useLiveTvPreferences", () => ({ useLiveTvPreferences: () => ({}) }));
jest.mock("@/services/liveTvPreferences", () => ({ isFavoriteChannel: () => false }));
jest.mock("@/services/jellyfinApi", () => ({
  isFolder: () => false,
  subscribeFavoriteChange: (listener: () => void) => {
    mockFavoriteChange = listener;
    return () => {};
  },
}));
jest.mock("@/components/card-badge", () => ({ channelFavoriteIcon: () => undefined }));
jest.mock("@/components/folder-grid-item", () => ({ FolderGridItem: () => null }));
jest.mock("@/components/video-grid-item", () => ({
  VideoGridItem: (props: { hideAiring?: boolean; hasTVPreferredFocus?: boolean }) => {
    mockCards.push(props);
    return null;
  },
}));
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data, renderItem }: { data: JellyfinItem[]; renderItem: (item: JellyfinItem, index: number, height: number) => React.ReactNode }) => (
    <>{data.map((item, index) => renderItem(item, index, 200))}</>
  ),
}));

const ITEMS = [{ Id: "a" }, { Id: "b" }] as JellyfinItem[];
const two = async () => ITEMS;
const none = async () => [];
const failing = async () => null;

async function show(props: Partial<React.ComponentProps<typeof ItemShelf>>) {
  mockCards = [];
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<ItemShelf title="Row" fetch={two} {...props} />);
    await new Promise((resolve) => setImmediate(resolve));
  });
  return tree;
}

it("reports that it holds cards, that it holds none, and none when its first load fails", async () => {
  for (const [fetch, expected] of [
    [two, true],
    [none, false],
    [failing, false],
  ] as const) {
    const onSettled = jest.fn();
    const tree = await show({ fetch, onSettled });
    expect(onSettled).toHaveBeenLastCalledWith(expected);
    act(() => tree.unmount());
  }
});

it("stays undrawn while hidden, and still reports", async () => {
  const onSettled = jest.fn();
  const tree = await show({ hidden: true, onSettled });
  expect(mockCards).toHaveLength(0);
  expect(onSettled).toHaveBeenLastCalledWith(true);
  act(() => tree.unmount());
});

it("puts the launch focus on its first card only when told to", async () => {
  const plain = await show({});
  expect(mockCards.slice(-2).map((card) => card.hasTVPreferredFocus)).toEqual([false, false]);
  act(() => plain.unmount());

  const claiming = await show({ claimsFocus: true });
  expect(mockCards.slice(-2).map((card) => card.hasTVPreferredFocus)).toEqual([true, false]);
  act(() => claiming.unmount());
});

it("paints the cards it was given at mount and reports them before its load answers", async () => {
  const onSettled = jest.fn();
  const never = () => new Promise<JellyfinItem[] | null>(() => {});
  const tree = await show({ fetch: never, initialItems: ITEMS, onSettled });
  expect(mockCards).toHaveLength(2);
  expect(onSettled).toHaveBeenLastCalledWith(true);
  act(() => tree.unmount());
});

it("keeps the cards it was given when its load fails, and drops them when the load answers empty", async () => {
  const kept = await show({ fetch: failing, initialItems: ITEMS });
  expect(kept.toJSON()).toBeNull();
  expect(mockCards.length).toBeGreaterThanOrEqual(2);
  act(() => kept.unmount());

  const onSettled = jest.fn();
  const dropped = await show({ fetch: none, initialItems: ITEMS, onSettled });
  expect(onSettled).toHaveBeenLastCalledWith(false);
  act(() => dropped.unmount());
});

it("hands each answered load to onLoaded, and a failed one to nobody", async () => {
  const onLoaded = jest.fn();
  const answered = await show({ onLoaded });
  expect(onLoaded).toHaveBeenCalledWith(ITEMS);
  act(() => answered.unmount());

  const silent = jest.fn();
  const failed = await show({ fetch: failing, onLoaded: silent });
  expect(silent).not.toHaveBeenCalled();
  act(() => failed.unmount());
});

it("names the programme on a channel card only when told to", async () => {
  const airing = await show({ showAiring: true });
  expect(mockCards.at(-1)).toMatchObject({ hideAiring: false });
  act(() => airing.unmount());
});

describe("a shelf far from the screen", () => {
  const far = () => {
    const rows = createNearRows();
    rows.set(new Set(["other"]));
    return { rows, nearRow: rows.row("row") };
  };
  const tick = () => act(async () => void (await new Promise((resolve) => setImmediate(resolve))));

  it("still makes its first load, then holds every reload until it comes near and makes one", async () => {
    const { rows, nearRow } = far();
    const fetch = jest.fn(two);
    const tree = await show({ fetch, nearRow, refreshOnFavoriteChange: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    // A new handler runs the focus effect again, as coming back to Home does.
    await act(async () => tree.update(<ItemShelf title="Row" fetch={fetch} nearRow={nearRow} refreshOnFavoriteChange onSettled={jest.fn()} />));
    await tick();
    act(() => mockFavoriteChange());
    expect(fetch).toHaveBeenCalledTimes(1);

    act(() => rows.set(new Set(["row"])));
    await tick();
    expect(fetch).toHaveBeenCalledTimes(2);
    act(() => rows.set(new Set(["other"])));
    act(() => rows.set(new Set(["row"])));
    await tick();
    expect(fetch).toHaveBeenCalledTimes(2);
    act(() => tree.unmount());
  });

  it("reloads at once when it is near", async () => {
    const { rows, nearRow } = far();
    rows.set(new Set(["row"]));
    const fetch = jest.fn(two);
    const tree = await show({ fetch, nearRow, refreshOnFavoriteChange: true });
    act(() => mockFavoriteChange());
    await tick();
    expect(fetch).toHaveBeenCalledTimes(2);
    act(() => tree.unmount());
  });
});

it("moves a card to the progress another device saved, without loading again", async () => {
  const fetch = jest.fn(two);
  const tree = await show({ fetch });
  mockCards = [];
  await act(async () => notifyRemoteUserData("b", { PlaybackPositionTicks: 700, Played: false }));
  expect(mockCards.at(-1)).toMatchObject({ video: { Id: "b", UserData: { PlaybackPositionTicks: 700, Played: false } } });
  expect(fetch).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});
