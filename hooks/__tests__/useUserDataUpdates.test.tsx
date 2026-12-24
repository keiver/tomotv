/** A loaded list follows watched marks and progress, whichever device made them. */
import { useUserDataUpdates } from "@/hooks/useUserDataUpdates";
import { notifyPlayedChange, notifyRemoteUserData } from "@/services/jellyfin/events";
import type { JellyfinItem } from "@/types/jellyfin";
import React, { useEffect, useState } from "react";
import TestRenderer, { act } from "react-test-renderer";

const EPISODE = { Id: "e1", Name: "e1", Type: "Episode", SeasonId: "s1", SeriesId: "show", UserData: { Played: false } } as JellyfinItem;
const SEASON = { Id: "s1", Name: "s1", Type: "Season", SeriesId: "show", RecursiveItemCount: 4, UserData: { Played: false, PlayedPercentage: 0 } } as JellyfinItem;
const FILM = { Id: "film", Name: "film", Type: "Movie", UserData: { Played: false } } as JellyfinItem;

let shown: JellyfinItem[] = [];
function List() {
  const [items, setItems] = useState([EPISODE, SEASON, FILM]);
  useUserDataUpdates(setItems);
  useEffect(() => {
    shown = items;
  }, [items]);
  return null;
}
const played = () => shown.map((item) => item.UserData?.Played);

let tree: TestRenderer.ReactTestRenderer;
beforeEach(() => act(() => void (tree = TestRenderer.create(<List />))));
afterEach(() => act(() => tree.unmount()));

it("marks the item, and everything under a marked season or series", () => {
  act(() => notifyPlayedChange("film", true));
  expect(played()).toEqual([false, false, true]);
  act(() => notifyPlayedChange("show", true));
  expect(played()).toEqual([true, true, true]);
  expect(shown[1].UserData?.PlayedPercentage).toBe(100);
  act(() => notifyPlayedChange("s1", false));
  expect(played()).toEqual([false, false, true]);
  expect(shown[1].UserData?.PlayedPercentage).toBe(0);
});

it("fills a season's bar from the episodes the server says are left", () => {
  act(() => notifyRemoteUserData("s1", { PlaybackPositionTicks: 0, Played: false, UnplayedItemCount: 1 }));
  expect(shown[1].UserData?.PlayedPercentage).toBe(75);
});

it("keeps the same list for an item it does not hold", () => {
  const before = shown;
  act(() => {
    notifyPlayedChange("elsewhere", true);
    notifyRemoteUserData("elsewhere", { Played: true });
  });
  expect(shown).toBe(before);
});
