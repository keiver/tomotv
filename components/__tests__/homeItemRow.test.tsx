/** Each home row's title and the request that fills it. */
import { HomeItemRow, homeRowSource, homeRowTitle } from "@/components/home-item-row";
import { ItemShelf } from "@/components/item-shelf";
import { DEFAULT_UI_PREFERENCES, updateUiPreferences } from "@/services/uiPreferences";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

const mockApi = {
  fetchActiveRecordings: jest.fn(async () => []),
  fetchChannels: jest.fn(async (): Promise<{ items: { Id: string }[] }> => ({ items: [{ Id: "c1" }] })),
  fetchFavoriteItems: jest.fn(async () => []),
  fetchLatestItems: jest.fn(async () => []),
  fetchNextUpItems: jest.fn(async () => []),
  fetchResumeItems: jest.fn(async () => []),
};
jest.mock("@/services/jellyfinApi", () => ({
  fetchActiveRecordings: (...args: unknown[]) => mockApi.fetchActiveRecordings(...(args as [])),
  fetchChannels: (...args: unknown[]) => mockApi.fetchChannels(...(args as [])),
  fetchFavoriteItems: (...args: unknown[]) => mockApi.fetchFavoriteItems(...(args as [])),
  fetchLatestItems: (...args: unknown[]) => mockApi.fetchLatestItems(...(args as [])),
  fetchNextUpItems: (...args: unknown[]) => mockApi.fetchNextUpItems(...(args as [])),
  fetchResumeItems: (...args: unknown[]) => mockApi.fetchResumeItems(...(args as [])),
}));
jest.mock("@/components/item-shelf", () => ({ ItemShelf: () => null }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => (key === "library.newIn" ? "New in {name}" : key) }));

beforeEach(() => jest.clearAllMocks());

it("titles each row", () => {
  expect(homeRowTitle({ kind: "latest" }, true)).toBe("library.new");
  expect(homeRowTitle({ kind: "latest", viewId: "v1", viewName: "Movies" }, true)).toBe("New in Movies");
  expect(homeRowTitle({ kind: "latest", viewId: "v1", viewName: "Movies" }, false)).toBe("Movies");
  expect(homeRowTitle({ kind: "latest" }, false)).toBe("library.new");
  expect(homeRowTitle({ kind: "favorites" }, true)).toBe("library.favorites");
  expect(homeRowTitle({ kind: "favorites", group: "shows" }, true)).toBe("library.favoriteShows");
  expect(homeRowTitle({ kind: "resumeAudio" }, true)).toBe("library.continueListening");
  expect(homeRowTitle({ kind: "resumeBook" }, true)).toBe("library.continueReading");
  expect(homeRowTitle({ kind: "nextUp" }, true)).toBe("library.nextUp");
  expect(homeRowTitle({ kind: "onNow" }, true)).toBe("library.onNow");
  expect(homeRowTitle({ kind: "activeRecordings" }, true)).toBe("library.activeRecordings");
});

it("retitles a library's row when the title switch is flipped", () => {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<HomeItemRow row={{ kind: "latest", viewId: "v1", viewName: "Movies" }} hidden={false} claimsFocus={false} onSettled={jest.fn()} onItemFocus={jest.fn()} />);
  });
  const title = () => tree.root.findByType(ItemShelf).props.title;
  expect(title()).toBe("New in Movies");
  act(() => updateUiPreferences({ homeNewInTitles: false }));
  expect(title()).toBe("Movies");
  act(() => updateUiPreferences({ homeNewInTitles: DEFAULT_UI_PREFERENCES.homeNewInTitles }));
  expect(title()).toBe("New in Movies");
  act(() => tree.unmount());
});

it("fills the latest row from one library, or from every library", async () => {
  await homeRowSource({ kind: "latest", viewId: "v1", viewName: "Movies" })(20);
  await homeRowSource({ kind: "latest" })(20);
  expect(mockApi.fetchLatestItems.mock.calls).toEqual([
    [20, "v1"],
    [20, undefined],
  ]);
});

it("fills a favorites row with its kinds, or with every kind", async () => {
  await homeRowSource({ kind: "favorites", group: "videos" })(20);
  await homeRowSource({ kind: "favorites" })(20);
  expect(mockApi.fetchFavoriteItems.mock.calls).toEqual([
    [20, ["Video", "MusicVideo", "Trailer"]],
    [20, undefined],
  ]);
});

it("fills the listening and reading rows from the resume list of their media type", async () => {
  await homeRowSource({ kind: "resumeAudio" })();
  await homeRowSource({ kind: "resumeBook" })();
  expect(mockApi.fetchResumeItems.mock.calls).toEqual([
    [20, "Audio"],
    [20, "Book"],
  ]);
});

it("fills On Now from the channel wall's list, and answers null when that fails", async () => {
  expect(await homeRowSource({ kind: "onNow" })()).toEqual([{ Id: "c1" }]);
  expect(mockApi.fetchChannels).toHaveBeenCalledWith({ limit: 24 });

  mockApi.fetchChannels.mockRejectedValueOnce(new Error("down"));
  expect(await homeRowSource({ kind: "onNow" })()).toBeNull();
});

it("fills Next Up and Active Recordings from their own requests", async () => {
  await homeRowSource({ kind: "nextUp" })();
  await homeRowSource({ kind: "activeRecordings" })();
  expect(mockApi.fetchNextUpItems).toHaveBeenCalledTimes(1);
  expect(mockApi.fetchActiveRecordings).toHaveBeenCalledTimes(1);
});
