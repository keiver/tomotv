/** Each home row's title and the request that fills it. */
import { homeRowSource, homeRowTitle } from "@/components/home-item-row";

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
  expect(homeRowTitle({ kind: "latest" })).toBe("library.new");
  expect(homeRowTitle({ kind: "latest", viewId: "v1", viewName: "Movies" })).toBe("New in Movies");
  expect(homeRowTitle({ kind: "favorites" })).toBe("library.favorites");
  expect(homeRowTitle({ kind: "favorites", group: "shows" })).toBe("library.favoriteShows");
  expect(homeRowTitle({ kind: "resumeAudio" })).toBe("library.continueListening");
  expect(homeRowTitle({ kind: "resumeBook" })).toBe("library.continueReading");
  expect(homeRowTitle({ kind: "nextUp" })).toBe("library.nextUp");
  expect(homeRowTitle({ kind: "onNow" })).toBe("library.onNow");
  expect(homeRowTitle({ kind: "activeRecordings" })).toBe("library.activeRecordings");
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
