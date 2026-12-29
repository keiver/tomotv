/**
 * Tests for the useFolderContents hook: first-page load (root / folder / playlist), the per-folder
 * cache with its TTL, pagination via loadMore, error handling, and refresh. Rendered with
 * react-test-renderer (the project's hook-testing pattern) through a null-rendering harness that
 * exposes the hook's return value via a ref.
 */
import React, { forwardRef, useImperativeHandle } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { useFolderContents } from "@/hooks/useFolderContents";
import { clearFolderContentsCache, requestReshuffle } from "@/services/folderContentsCache";
import { addFavoriteIds, clearFavoriteIdsCache } from "@/services/favoritesCache";
import { CACHE } from "@/constants/app";
import { notifyPlayedChange, notifyRemoteUserData } from "@/services/jellyfin/events";
import { clearPlayedCache, markPlayed } from "@/services/playedCache";
import { EMPTY_FILTERS, JellyfinItem, LibraryFilters } from "@/types/jellyfin";
import { folderWatchedProgress } from "@/utils/resumeProgress";

import {
  fetchFavoriteIds,
  fetchFolderContents,
  fetchPlaylistContents,
  fetchShuffledPage,
  fetchUserViews,
  fetchVideoDetails,
  invalidateFolderReads,
  subscribeItemRemoved,
  subscribeItemRemoving,
  subscribeResumeChange,
  subscribeRecordingsChange,
  subscribeAuthChange,
} from "@/services/jellyfinApi";
import { useAppStateRefresh } from "@/hooks/useAppStateRefresh";
import { useIsFocused } from "expo-router";

jest.mock("@/hooks/useAppStateRefresh", () => ({ useAppStateRefresh: jest.fn() }));
jest.mock("@/services/connectionRecovery", () => ({ attemptConnectionRecovery: jest.fn() }));
jest.mock("@/utils/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn() } }));
jest.mock("@/services/jellyfinApi", () => ({
  fetchUserViews: jest.fn(),
  fetchFolderContents: jest.fn(),
  fetchShuffledPage: jest.fn(),
  fetchPlaylistContents: jest.fn(),
  fetchFavoriteIds: jest.fn(() => Promise.resolve(new Set<string>())),
  fetchVideoDetails: jest.fn(() => Promise.resolve(null)),
  invalidateFolderReads: jest.fn(),
  isLiveChannel: jest.fn((item: { Type?: string } | null | undefined) => item?.Type === "TvChannel"),
  subscribeFavoriteChange: jest.fn(() => jest.fn()),
  subscribeItemRemoved: jest.fn(() => jest.fn()),
  subscribeItemRemoving: jest.fn(() => jest.fn()),
  subscribeResumeChange: jest.fn(() => jest.fn()),
  subscribeRecordingsChange: jest.fn(() => jest.fn()),
  subscribeAuthChange: jest.fn(() => jest.fn()),
}));

const mockUserViews = fetchUserViews as jest.Mock;
const mockFolder = fetchFolderContents as jest.Mock;
const mockShuffledPage = fetchShuffledPage as jest.Mock;
const mockPlaylist = fetchPlaylistContents as jest.Mock;
const mockFavoriteIds = fetchFavoriteIds as jest.Mock;
const mockSubscribeResume = subscribeResumeChange as jest.Mock;
const mockDetails = fetchVideoDetails as jest.Mock;

/** The resume-change callback the hook registered last. */
const lastResumeListener = (): ((itemId?: string, positionTicks?: number) => void) => mockSubscribeResume.mock.calls[mockSubscribeResume.mock.calls.length - 1][0];

type Hook = ReturnType<typeof useFolderContents>;
type HookRef = { get: () => Hook };

const Harness = forwardRef<HookRef, { folderId: string | null; type?: "folder" | "playlist"; filters?: LibraryFilters }>(({ folderId, type, filters }, ref) => {
  const result = useFolderContents(folderId, type, filters);
  useImperativeHandle(ref, () => ({ get: () => result }), [result]);
  return null;
});
Harness.displayName = "Harness";

const items = (...ids: string[]): JellyfinItem[] => ids.map((id) => ({ Id: id, Name: id, Type: "Folder" }) as JellyfinItem);

const NOW = 1_000_000;

async function mount(folderId: string | null, type?: "folder" | "playlist") {
  const ref = React.createRef<HookRef>();
  await act(async () => {
    TestRenderer.create(<Harness ref={ref} folderId={folderId} type={type} />);
  });
  return ref;
}

describe("useFolderContents", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearFolderContentsCache();
    clearFavoriteIdsCache();
    clearPlayedCache();
    jest.spyOn(Date, "now").mockReturnValue(NOW);
  });

  afterEach(() => {
    (Date.now as jest.Mock).mockRestore();
  });

  describe("first page", () => {
    it("loads the libraries root from fetchUserViews when folderId is null", async () => {
      mockUserViews.mockResolvedValue({ items: items("movies", "shows"), total: undefined });
      const ref = await mount(null);
      expect(mockUserViews).toHaveBeenCalledTimes(1);
      expect(mockFolder).not.toHaveBeenCalled();
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["movies", "shows"]);
      expect(ref.current!.get().isLoading).toBe(false);
      expect(ref.current!.get().hasMoreResults).toBe(false);
    });

    it("loads a folder from fetchFolderContents with the first-page params", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      const ref = await mount("folder-1");
      expect(mockFolder).toHaveBeenCalledWith("folder-1", { limit: 60, startIndex: 0 });
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a"]);
    });

    it("loads a playlist from fetchPlaylistContents when type is playlist", async () => {
      mockPlaylist.mockResolvedValue({ items: items("track"), total: 1 });
      const ref = await mount("pl-1", "playlist");
      expect(mockPlaylist).toHaveBeenCalledWith("pl-1", { limit: 60, startIndex: 0 });
      expect(mockFolder).not.toHaveBeenCalled();
      expect(ref.current!.get().items[0].Id).toBe("track");
    });

    it("sets error and clears items when the fetch rejects", async () => {
      mockFolder.mockRejectedValue(new Error("boom"));
      const ref = await mount("folder-x");
      // Raw error text never reaches state — it is mapped to a friendly message.
      expect(ref.current!.get().error).toBe("Something went wrong loading your library");
      expect(ref.current!.get().items).toEqual([]);
      expect(ref.current!.get().isLoading).toBe(false);
    });
  });

  describe("favorite hearts", () => {
    it("annotates unfiltered items with IsFavorite from a warm cache", async () => {
      addFavoriteIds(["a"]);
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });

      const ref = await mount("album-1");

      const [a, b] = ref.current!.get().items;
      expect(a.UserData?.IsFavorite).toBe(true);
      expect(b.UserData?.IsFavorite).toBeUndefined();
      // Warm cache → no cold load fired.
      expect(mockFavoriteIds).not.toHaveBeenCalled();
    });

    it("clears a stale IsFavorite the browse still reports for an unfavorited item", async () => {
      // The server browse lags: it returns `b` as favorite, but `b` is NOT in the reliable set.
      // Authoritative annotate must OVERRIDE the stale true to false (the removed-favorite bug).
      addFavoriteIds(["a"]); // also marks the set loaded
      mockFolder.mockResolvedValue({
        items: [
          { Id: "a", Name: "a", Type: "Folder" },
          { Id: "b", Name: "b", Type: "Folder", UserData: { IsFavorite: true } },
        ] as JellyfinItem[],
        total: 2,
      });

      const ref = await mount("album-1");

      const [a, b] = ref.current!.get().items;
      expect(a.UserData?.IsFavorite).toBe(true);
      expect(b.UserData?.IsFavorite).toBe(false);
    });

    it("cold-loads favorites once when the cache is empty, then annotates", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });
      // The real fetchFavoriteIds seeds the cache; mirror that here so annotate() sees the id.
      mockFavoriteIds.mockImplementation(async () => {
        addFavoriteIds(["a"]);
        return new Set(["a"]);
      });

      const ref = await mount("album-1");

      // Seeded globally (all favorites), not per-folder — one authoritative set drives every folder.
      expect(mockFavoriteIds).toHaveBeenCalledWith();
      expect(ref.current!.get().items.find((i) => i.Id === "a")?.UserData?.IsFavorite).toBe(true);
    });

    it("does not annotate (or cold-load) while filtered — the server already carries favorite state", async () => {
      addFavoriteIds(["a"]);
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });

      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="album-1" filters={{ ...EMPTY_FILTERS, flat: true, favorite: true }} />);
      });

      // Guard returns the list untouched; no extra favorites fetch for a filtered view.
      expect(ref.current!.get().items[0].UserData?.IsFavorite).toBeUndefined();
      expect(mockFavoriteIds).not.toHaveBeenCalled();
    });

    it("paints hearts from the favorites set on a filtered view that keeps its folders", async () => {
      addFavoriteIds(["a"]);
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });

      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="album-1" filters={{ ...EMPTY_FILTERS, genres: ["Rock"] }} />);
      });

      const [a, b] = ref.current!.get().items;
      expect(a.UserData?.IsFavorite).toBe(true);
      expect(b.UserData?.IsFavorite).toBeUndefined();
    });
  });

  describe("progress bars", () => {
    const resumable = (id: string, ticks: number): JellyfinItem => ({ Id: id, Name: id, Type: "Movie", RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: ticks } }) as JellyfinItem;

    it("patches the card in place from the ticks a write carries, no read-back", async () => {
      mockFolder.mockResolvedValue({ items: [resumable("a", 400), resumable("b", 300)], total: 2 });
      const ref = await mount("folder-1");
      const before = ref.current!.get().items;

      await act(async () => {
        lastResumeListener()("a", 0);
      });

      const after = ref.current!.get().items;
      expect(after.find((i) => i.Id === "a")?.UserData?.PlaybackPositionTicks).toBe(0);
      expect(after.find((i) => i.Id === "b")).toBe(before[1]); // untouched card keeps its reference
      expect(mockDetails).not.toHaveBeenCalled();
    });

    it("reads the item back when the write carries no ticks (a Stopped report)", async () => {
      mockFolder.mockResolvedValue({ items: [resumable("a", 0)], total: 1 });
      mockDetails.mockResolvedValue({ Id: "a", UserData: { PlaybackPositionTicks: 650, Played: false } });
      const ref = await mount("folder-1");

      await act(async () => {
        lastResumeListener()("a");
      });

      expect(mockDetails).toHaveBeenCalledWith("a");
      expect(ref.current!.get().items[0].UserData?.PlaybackPositionTicks).toBe(650);
    });

    it("lets a later write win over a read-back still in flight", async () => {
      mockFolder.mockResolvedValue({ items: [resumable("a", 0)], total: 1 });
      let resolveDetails: (value: unknown) => void = () => {};
      mockDetails.mockImplementation(() => new Promise((resolve) => (resolveDetails = resolve)));
      const ref = await mount("folder-1");

      await act(async () => {
        lastResumeListener()("a");
        lastResumeListener()("a", 900);
        resolveDetails({ Id: "a", UserData: { PlaybackPositionTicks: 650 } });
      });

      expect(ref.current!.get().items[0].UserData?.PlaybackPositionTicks).toBe(900);
    });

    it("ignores writes for items this folder does not hold", async () => {
      mockFolder.mockResolvedValue({ items: [resumable("a", 400)], total: 1 });
      const ref = await mount("folder-1");
      const before = ref.current!.get().items;

      await act(async () => {
        lastResumeListener()("elsewhere");
      });

      expect(mockDetails).not.toHaveBeenCalled();
      expect(ref.current!.get().items).toBe(before);
    });
  });

  describe("played checkmarks", () => {
    it("applies a session played override on top of server data", async () => {
      markPlayed("a", true);
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });

      const ref = await mount("folder-1");

      const [a, b] = ref.current!.get().items;
      expect(a.UserData?.Played).toBe(true);
      expect(b.UserData?.Played).toBeUndefined(); // no override — server value untouched
    });

    it("repaints the checkmark in place when a played change fires", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });
      const ref = await mount("folder-1");
      expect(ref.current!.get().items[0].UserData?.Played).toBeUndefined();

      await act(async () => {
        markPlayed("a", true); // the real notifier updates the map before firing
        notifyPlayedChange("a", true);
      });

      expect(ref.current!.get().items.find((i) => i.Id === "a")?.UserData?.Played).toBe(true);
      expect(ref.current!.get().items.find((i) => i.Id === "b")?.UserData?.Played).toBeUndefined();
    });

    it("drops an unmarked item from a played-filtered view", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });
      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="folder-1" filters={{ ...EMPTY_FILTERS, played: true }} />);
      });

      await act(async () => {
        notifyPlayedChange("a", false);
      });

      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b"]);
    });

    it("drops a just-watched item from an unplayed-filtered view", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });
      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="folder-1" filters={{ ...EMPTY_FILTERS, unplayed: true }} />);
      });

      await act(async () => {
        notifyPlayedChange("b", true);
      });

      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a"]);
    });

    const seasonEpisodes = (played: boolean): JellyfinItem[] =>
      ["e1", "e2"].map((id) => ({ Id: id, Name: id, Type: "Episode", SeasonId: "season-1", SeriesId: "series-1", UserData: { Played: played } }) as JellyfinItem);

    it("uses a season's fresh aggregate after an episode reverses a series mark", async () => {
      const season = { Id: "season-1", Name: "Season 1", Type: "Season", SeriesId: "series-1", UserData: { Played: false, PlayedPercentage: 50 } } as JellyfinItem;
      mockFolder.mockResolvedValue({ items: [season], total: 1 });
      const ref = await mount("series-1");

      await act(async () => {
        markPlayed("series-1", true);
        notifyPlayedChange("series-1", true);
      });
      expect(folderWatchedProgress(ref.current!.get().items[0])).toBe(1);

      await act(async () => {
        markPlayed("e1", false);
        notifyPlayedChange("e1", false);
        // The normal background read must apply even when the aggregate returns to its original value.
        const calls = (useAppStateRefresh as jest.Mock).mock.calls;
        calls[calls.length - 1][0]();
      });

      expect(ref.current!.get().items[0].UserData?.Played).toBe(false);
      expect(folderWatchedProgress(ref.current!.get().items[0])).toBe(0.5);
    });

    it.each(["Season", "Series"])("uses fresh %s totals after an episode reverses its own folder mark", async (Type) => {
      markPlayed("container-1", true);
      markPlayed("e1", false);
      mockFolder.mockResolvedValue({ items: [{ Id: "container-1", Name: "Container", Type, UserData: { Played: false, PlayedPercentage: 50 } }], total: 1 });

      const ref = await mount("parent-1");

      expect(folderWatchedProgress(ref.current!.get().items[0])).toBe(0.5);
    });

    it("clears a season's watched fill immediately when its series is marked unwatched", async () => {
      mockFolder.mockResolvedValue({ items: [{ Id: "season-1", Name: "Season 1", Type: "Season", SeriesId: "series-1", UserData: { Played: true, PlayedPercentage: 100 } }], total: 1 });
      const ref = await mount("series-1");

      await act(async () => {
        markPlayed("series-1", false);
        notifyPlayedChange("series-1", false);
      });

      expect(ref.current!.get().items[0].UserData?.Played).toBe(false);
      expect(folderWatchedProgress(ref.current!.get().items[0])).toBeUndefined();
    });

    it("an episode marked watched earlier shows the server's unwatched state after its season is marked unwatched", async () => {
      markPlayed("e1", true);
      markPlayed("season-1", false);
      mockFolder.mockResolvedValue({ items: seasonEpisodes(false), total: 2 });

      const ref = await mount("season-1");

      expect(ref.current!.get().items.map((i) => i.UserData?.Played)).toEqual([false, false]);
    });

    it("repaints every episode of a mounted season when the season is marked unwatched", async () => {
      markPlayed("e1", true);
      mockFolder.mockResolvedValue({ items: seasonEpisodes(false), total: 2 });
      const ref = await mount("season-1");
      expect(ref.current!.get().items[0].UserData?.Played).toBe(true);

      await act(async () => {
        markPlayed("season-1", false);
        notifyPlayedChange("season-1", false);
      });

      expect(ref.current!.get().items.map((i) => i.UserData?.Played)).toEqual([false, false]);
    });

    it("drops every episode of a season marked unwatched from a played-filtered view", async () => {
      mockFolder.mockResolvedValue({ items: [...seasonEpisodes(true), ...items("other")], total: 3 });
      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="folder-1" filters={{ ...EMPTY_FILTERS, played: true }} />);
      });

      await act(async () => {
        markPlayed("season-1", false);
        notifyPlayedChange("season-1", false);
      });

      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["other"]);
    });
  });

  describe("caching", () => {
    /** Mounts a revisit and records every render's ids, so the first frame and the last can be told apart. */
    async function revisit(folderId = "folder-1") {
      const frames: { ids: string[]; items: JellyfinItem[]; error: string | null }[] = [];
      function Probe() {
        const state = useFolderContents(folderId);
        frames.push({ ids: state.items.map((i) => i.Id), items: state.items, error: state.error });
        return null;
      }
      await act(async () => {
        TestRenderer.create(<Probe />);
      });
      return frames;
    }

    it("paints the cached first page on a revisit and reads the server behind it, past the request cache", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      await mount("folder-1");
      expect(mockFolder).toHaveBeenCalledTimes(1);

      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000); // +1 min, within the 5 min TTL
      const ref = await mount("folder-1");
      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(invalidateFolderReads).toHaveBeenLastCalledWith("folder-1");
      expect(ref.current!.get().items[0].Id).toBe("a");
    });

    it("swaps in what the server added behind the cached paint", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a"), total: 1 }).mockResolvedValueOnce({ items: items("a", "b"), total: 2 });
      await mount("folder-1");
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000);

      const frames = await revisit();

      expect(frames[0].ids).toEqual(["a"]);
      expect(frames.at(-1)!.ids).toEqual(["a", "b"]);
    });

    it("keeps the painted list untouched when the server read matches it", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 2 });
      await mount("folder-1");
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000);

      const frames = await revisit();

      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(frames.at(-1)!.items).toBe(frames[0].items);
    });

    it("keeps the painted list, with no error, when the read behind it fails", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a"), total: 1 }).mockRejectedValueOnce(new Error("offline"));
      await mount("folder-1");
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000);

      const frames = await revisit();

      expect(frames.at(-1)).toMatchObject({ ids: ["a"], error: null });
    });

    it("refetches once the cache entry is older than the TTL", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      await mount("folder-1");
      expect(mockFolder).toHaveBeenCalledTimes(1);

      (Date.now as jest.Mock).mockReturnValue(NOW + 6 * 60_000); // +6 min, past the 5 min TTL
      await mount("folder-1");
      expect(mockFolder).toHaveBeenCalledTimes(2);
    });

    it("seeds a warm-cache revisit on the very first render — no loading spinner", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      await mount("folder-1"); // warms the cache
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000); // within the TTL

      // Record isLoading on every render. Without the synchronous seed the first render would be
      // true (spinner), flipping to false only after the async first-page effect resolves.
      const loadingSeen: boolean[] = [];
      const itemsSeen: string[][] = [];
      function Probe() {
        const state = useFolderContents("folder-1");
        loadingSeen.push(state.isLoading);
        itemsSeen.push(state.items.map((i) => i.Id));
        return null;
      }
      await act(async () => {
        TestRenderer.create(<Probe />);
      });

      expect(loadingSeen[0]).toBe(false); // seeded — no spinner on the first frame
      expect(loadingSeen).not.toContain(true);
      expect(itemsSeen[0]).toEqual(["a"]);
    });
  });

  describe("pagination", () => {
    it("reports hasMoreResults when total exceeds the first page", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: 5 });
      const ref = await mount("folder-1");
      expect(ref.current!.get().hasMoreResults).toBe(true);
    });

    it("falls back to a full-page heuristic for hasMore when the server omits total", async () => {
      // A full page (PAGE_SIZE=60) with no TotalRecordCount → assume more pages remain.
      const fullPage = Array.from({ length: 60 }, (_, i) => String(i));
      mockFolder.mockResolvedValue({ items: items(...fullPage), total: undefined });
      const ref = await mount("folder-1");
      expect(ref.current!.get().hasMoreResults).toBe(true);
    });

    it("treats a short page with no total as the end", async () => {
      mockFolder.mockResolvedValue({ items: items("a", "b"), total: undefined });
      const ref = await mount("folder-1");
      expect(ref.current!.get().hasMoreResults).toBe(false);
    });

    it("appends the next page and advances startIndex on loadMore", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a", "b"), total: 4 }).mockResolvedValueOnce({ items: items("c", "d"), total: 4 });
      const ref = await mount("folder-1");

      await act(async () => {
        ref.current!.get().loadMore();
      });

      expect(mockFolder).toHaveBeenNthCalledWith(2, "folder-1", { limit: 60, startIndex: 2 });
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b", "c", "d"]);
      expect(ref.current!.get().hasMoreResults).toBe(false);
    });

    it("starts the next page one earlier after a loaded item is deleted, and not for one it never held", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a", "b"), total: 4 }).mockResolvedValueOnce({ items: items("c", "d"), total: 3 });
      const ref = await mount("folder-1");
      const removed = (subscribeItemRemoved as jest.Mock).mock.calls.at(-1)![0] as (itemId: string) => void;
      await act(async () => {
        removed("zz");
        removed("a");
      });

      await act(async () => {
        ref.current!.get().loadMore();
      });

      expect(mockFolder).toHaveBeenNthCalledWith(2, "folder-1", { limit: 60, startIndex: 1 });
    });

    describe("a delete while a page is in flight", () => {
      const removed = (itemId: string) => ((subscribeItemRemoved as jest.Mock).mock.calls.at(-1)![0] as (itemId: string) => void)(itemId);
      const removing = (itemId: string, settled: boolean) => ((subscribeItemRemoving as jest.Mock).mock.calls.at(-1)![0] as (itemId: string, settled: boolean) => void)(itemId, settled);
      const deferred = () => {
        let resolve!: (page: { items: JellyfinItem[]; total: number }) => void;
        const promise = new Promise<{ items: JellyfinItem[]; total: number }>((done) => (resolve = done));
        return { promise, resolve };
      };

      it("asks again from the corrected offset when the delete lands before the page", async () => {
        const inFlight = deferred();
        mockFolder
          .mockResolvedValueOnce({ items: items("a", "b"), total: 4 })
          .mockReturnValueOnce(inFlight.promise)
          .mockResolvedValueOnce({ items: items("c", "d"), total: 3 });
        const ref = await mount("folder-1");
        await act(async () => {
          void ref.current!.get().loadMore();
        });
        await act(async () => {
          removing("a", false);
          removed("a");
          removing("a", true);
        });
        // Answered after the delete: it skipped c, the item that moved to position 1.
        await act(async () => inFlight.resolve({ items: items("d"), total: 3 }));

        expect(mockFolder).toHaveBeenNthCalledWith(2, "folder-1", { limit: 60, startIndex: 2 });
        expect(mockFolder).toHaveBeenNthCalledWith(3, "folder-1", { limit: 60, startIndex: 1 });
        expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b", "c", "d"]);
      });

      it("drops a page that lands while the delete is still in flight and asks again once it settles", async () => {
        const inFlight = deferred();
        mockFolder
          .mockResolvedValueOnce({ items: items("a", "b"), total: 4 })
          .mockReturnValueOnce(inFlight.promise)
          .mockResolvedValueOnce({ items: items("c", "d"), total: 3 });
        const ref = await mount("folder-1");
        await act(async () => {
          void ref.current!.get().loadMore();
        });
        await act(async () => removing("a", false));
        await act(async () => inFlight.resolve({ items: items("d"), total: 3 }));
        expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b"]);
        expect(mockFolder).toHaveBeenCalledTimes(2);

        await act(async () => {
          removed("a");
          removing("a", true);
        });
        expect(mockFolder).toHaveBeenNthCalledWith(3, "folder-1", { limit: 60, startIndex: 1 });
        expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b", "c", "d"]);
      });

      it("a refresh the server answered before a delete is neither shown nor cached, and is read again", async () => {
        const stale = deferred();
        mockFolder
          .mockResolvedValueOnce({ items: items("a", "b"), total: 4 })
          .mockReturnValueOnce(stale.promise)
          .mockResolvedValueOnce({ items: items("b", "c"), total: 3 })
          .mockResolvedValueOnce({ items: items("d"), total: 3 });
        const ref = await mount("folder-1");
        await act(async () => ref.current!.get().refresh());
        await act(async () => {
          removing("a", false);
          removed("a");
          removing("a", true);
        });
        await act(async () => stale.resolve({ items: items("a", "b"), total: 4 }));

        expect(mockFolder).toHaveBeenCalledTimes(3);
        expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b", "c"]);
        await act(async () => {
          void ref.current!.get().loadMore();
        });
        expect(mockFolder).toHaveBeenNthCalledWith(4, "folder-1", { limit: 60, startIndex: 2 });
        mockFolder.mockResolvedValueOnce({ items: items("b", "c"), total: 3 });
        const firstFrame: string[][] = [];
        function Probe() {
          firstFrame.push(useFolderContents("folder-1").items.map((i) => i.Id));
          return null;
        }
        await act(async () => {
          TestRenderer.create(<Probe />);
        });
        expect(mockFolder).toHaveBeenCalledTimes(5);
        expect(firstFrame[0]).toEqual(["b", "c"]);
      });

      it("a refresh that lands while a delete is in flight waits for it to settle", async () => {
        const stale = deferred();
        mockFolder
          .mockResolvedValueOnce({ items: items("a", "b"), total: 4 })
          .mockReturnValueOnce(stale.promise)
          .mockResolvedValueOnce({ items: items("b", "c"), total: 3 });
        const ref = await mount("folder-1");
        await act(async () => ref.current!.get().refresh());
        await act(async () => removing("a", false));
        await act(async () => stale.resolve({ items: items("a", "b"), total: 4 }));
        expect(mockFolder).toHaveBeenCalledTimes(2);

        await act(async () => {
          removed("a");
          removing("a", true);
        });
        expect(mockFolder).toHaveBeenNthCalledWith(3, "folder-1", { limit: 60, startIndex: 0 });
        expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b", "c"]);
      });

      it("holds a page asked for during a delete until it settles, and asks from where it leaves the list", async () => {
        mockFolder.mockResolvedValueOnce({ items: items("a", "b"), total: 4 }).mockResolvedValueOnce({ items: items("b", "c", "d"), total: 4 });
        const ref = await mount("folder-1");
        await act(async () => removing("zz", false));
        await act(async () => {
          void ref.current!.get().loadMore();
        });
        expect(mockFolder).toHaveBeenCalledTimes(1);
        // Refused: nothing moved, so the page starts where it would have.
        await act(async () => removing("zz", true));
        expect(mockFolder).toHaveBeenNthCalledWith(2, "folder-1", { limit: 60, startIndex: 2 });
      });
    });

    it("does nothing on loadMore when there are no more results", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      const ref = await mount("folder-1");

      await act(async () => {
        ref.current!.get().loadMore();
      });
      expect(mockFolder).toHaveBeenCalledTimes(1);
    });
  });

  describe("focusId (Show In Folder)", () => {
    // clearAllMocks keeps queued once-values and implementations; these tests leave both behind.
    beforeEach(() => mockFolder.mockReset());
    afterEach(() => mockFolder.mockReset());

    async function mountFocused(focusId: string) {
      const renders: { isLoading: boolean; ids: string[] }[] = [];
      function Probe() {
        const state = useFolderContents("folder-1", undefined, undefined, focusId);
        renders.push({ isLoading: state.isLoading, ids: state.items.map((i) => i.Id) });
        return null;
      }
      await act(async () => {
        TestRenderer.create(<Probe />);
      });
      return renders;
    }

    it("reads pages until the target is held, then paints once", async () => {
      mockFolder
        .mockResolvedValueOnce({ items: items("a", "b"), total: 6 })
        .mockResolvedValueOnce({ items: items("c", "d"), total: 6 })
        .mockResolvedValueOnce({ items: items("e", "f"), total: 6 });
      const renders = await mountFocused("c");

      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(mockFolder).toHaveBeenNthCalledWith(2, "folder-1", { limit: 60, startIndex: 2 });
      const painted = renders.filter((r) => r.ids.length > 0);
      expect(painted[0].ids).toEqual(["a", "b", "c", "d"]);
      expect(painted.every((r) => !r.isLoading)).toBe(true);
    });

    it("in a shuffled folder, reads the next pages by number until the target is held", async () => {
      const shuffle = { ...EMPTY_FILTERS, shuffle: true };
      mockShuffledPage.mockReset();
      mockShuffledPage
        .mockResolvedValueOnce({ items: items("a", "b"), total: 600 })
        .mockResolvedValueOnce({ items: items("d"), total: 600 })
        .mockResolvedValueOnce({ items: items("c"), total: 600 });
      const ref = React.createRef<HookRef>();
      const Focused = forwardRef<HookRef>((_, r) => {
        const result = useFolderContents("folder-1", undefined, shuffle, "c");
        useImperativeHandle(r, () => ({ get: () => result }), [result]);
        return null;
      });
      Focused.displayName = "Focused";
      await act(async () => {
        TestRenderer.create(<Focused ref={ref} />);
      });

      expect(mockShuffledPage.mock.calls.map((call) => call[2])).toEqual([0, 1, 2]);
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b", "d", "c"]);
      expect(ref.current!.get().hasMoreResults).toBe(true);
    });

    it("keeps paging from where the walk stopped", async () => {
      mockFolder
        .mockResolvedValueOnce({ items: items("a", "b"), total: 6 })
        .mockResolvedValueOnce({ items: items("c", "d"), total: 6 })
        .mockResolvedValueOnce({ items: items("e", "f"), total: 6 });
      const ref = React.createRef<HookRef>();
      const Focused = forwardRef<HookRef>((_, r) => {
        const result = useFolderContents("folder-1", undefined, undefined, "c");
        useImperativeHandle(r, () => ({ get: () => result }), [result]);
        return null;
      });
      Focused.displayName = "Focused";
      await act(async () => {
        TestRenderer.create(<Focused ref={ref} />);
      });
      expect(ref.current!.get().hasMoreResults).toBe(true);

      await act(async () => {
        ref.current!.get().loadMore();
      });
      expect(mockFolder).toHaveBeenNthCalledWith(3, "folder-1", { limit: 60, startIndex: 4 });
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b", "c", "d", "e", "f"]);
    });

    it("refuses a cached seed that lacks the target and walks from a fresh first page", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a", "b"), total: 4 });
      await mount("folder-1"); // caches page one only
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000);
      mockFolder.mockResolvedValueOnce({ items: items("a", "b"), total: 4 }).mockResolvedValueOnce({ items: items("c", "d"), total: 4 });

      const renders = await mountFocused("d");

      expect(renders[0]).toEqual({ isLoading: true, ids: [] });
      expect(mockFolder).toHaveBeenCalledTimes(3);
      expect(mockFolder).toHaveBeenNthCalledWith(2, "folder-1", { limit: 60, startIndex: 0 });
      expect(mockFolder).toHaveBeenLastCalledWith("folder-1", { limit: 60, startIndex: 2 });
      expect(renders[renders.length - 1].ids).toEqual(["a", "b", "c", "d"]);
    });

    it("opens with what arrived when a later page fails", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a", "b"), total: 4 }).mockRejectedValueOnce(new Error("offline"));
      const renders = await mountFocused("d");

      const last = renders[renders.length - 1];
      expect(last).toEqual({ isLoading: false, ids: ["a", "b"] });
    });

    it("stops at the page budget when the target never turns up", async () => {
      mockFolder.mockImplementation((_id: string, { startIndex }: { startIndex: number }) => Promise.resolve({ items: items(`p${startIndex}`), total: 1000 }));
      await mountFocused("missing");
      expect(mockFolder).toHaveBeenCalledTimes(10);
    });
  });

  describe("reading past watched episodes (a season's binge pick)", () => {
    beforeEach(() => mockFolder.mockReset());
    afterEach(() => mockFolder.mockReset());

    const episodes = (played: boolean, ...ids: string[]): JellyfinItem[] =>
      ids.map((id) => ({ Id: id, Name: id, Type: "Episode", SeasonId: "season-1", UserData: { Played: played } }) as JellyfinItem);

    async function mountSeason(readPastWatched: boolean) {
      const renders: { isLoading: boolean; ids: string[] }[] = [];
      function Probe() {
        const state = useFolderContents("season-1", undefined, undefined, undefined, readPastWatched);
        renders.push({ isLoading: state.isLoading, ids: state.items.map((i) => i.Id) });
        return null;
      }
      await act(async () => {
        TestRenderer.create(<Probe />);
      });
      return renders;
    }

    it("reads on while the last loaded episode is watched, then paints once", async () => {
      mockFolder
        .mockResolvedValueOnce({ items: episodes(true, "e1", "e2"), total: 6 })
        .mockResolvedValueOnce({ items: [...episodes(true, "e3"), ...episodes(false, "e4")], total: 6 })
        .mockResolvedValueOnce({ items: episodes(false, "e5", "e6"), total: 6 });

      const renders = await mountSeason(true);

      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(mockFolder).toHaveBeenNthCalledWith(2, "season-1", { limit: 60, startIndex: 2 });
      const painted = renders.filter((r) => r.ids.length > 0);
      expect(painted[0].ids).toEqual(["e1", "e2", "e3", "e4"]);
      expect(painted.every((r) => !r.isLoading)).toBe(true);
    });

    it("reads one page when its last episode is unwatched", async () => {
      mockFolder.mockResolvedValueOnce({ items: [...episodes(true, "e1"), ...episodes(false, "e2")], total: 4 });

      await mountSeason(true);

      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    it("reads one page when not asked to read past watched episodes", async () => {
      mockFolder.mockResolvedValueOnce({ items: episodes(true, "e1", "e2"), total: 4 });

      await mountSeason(false);

      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    it("counts an episode marked unwatched this session as unwatched", async () => {
      markPlayed("e2", false);
      mockFolder.mockResolvedValueOnce({ items: episodes(true, "e1", "e2"), total: 4 });

      await mountSeason(true);

      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    it("refuses a cached seed whose last episode is watched and reads on from a fresh first page", async () => {
      mockFolder.mockResolvedValueOnce({ items: episodes(true, "e1", "e2"), total: 4 });
      await mount("season-1"); // caches page one only
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000);
      mockFolder.mockResolvedValueOnce({ items: episodes(true, "e1", "e2"), total: 4 }).mockResolvedValueOnce({ items: episodes(false, "e3", "e4"), total: 4 });

      const renders = await mountSeason(true);

      expect(renders[0]).toEqual({ isLoading: true, ids: [] });
      expect(mockFolder).toHaveBeenLastCalledWith("season-1", { limit: 60, startIndex: 2 });
      expect(renders[renders.length - 1].ids).toEqual(["e1", "e2", "e3", "e4"]);
    });
  });

  describe("overlapping loads", () => {
    it("ignores a stale first-page load that resolves after a refresh", async () => {
      let resolveInitial!: (v: { items: JellyfinItem[]; total?: number }) => void;
      const initial = new Promise<{ items: JellyfinItem[]; total?: number }>((r) => {
        resolveInitial = r;
      });
      mockFolder.mockReturnValueOnce(initial).mockResolvedValueOnce({ items: items("fresh"), total: 1 });

      const ref = await mount("folder-1"); // initial fetch still in flight
      expect(ref.current!.get().isLoading).toBe(true);

      await act(async () => {
        ref.current!.get().refresh(); // newer load resolves with "fresh"
      });
      expect(ref.current!.get().items[0].Id).toBe("fresh");

      await act(async () => {
        resolveInitial({ items: items("stale"), total: 1 }); // older load resolves last
        await initial;
      });

      expect(ref.current!.get().items[0].Id).toBe("fresh"); // stale result is dropped
    });

    it("drops an in-flight loadMore page when a refresh replaces the list", async () => {
      let resolveMore!: (v: { items: JellyfinItem[]; total?: number }) => void;
      const morePage = new Promise<{ items: JellyfinItem[]; total?: number }>((r) => {
        resolveMore = r;
      });
      mockFolder
        .mockResolvedValueOnce({ items: items("a", "b"), total: 4 }) // first page (more available)
        .mockReturnValueOnce(morePage) // loadMore — left in flight
        .mockResolvedValueOnce({ items: items("fresh"), total: 1 }); // refresh replaces the list

      const ref = await mount("folder-1");
      expect(ref.current!.get().hasMoreResults).toBe(true);

      act(() => {
        ref.current!.get().loadMore(); // in flight, not awaited
      });
      await act(async () => {
        ref.current!.get().refresh(); // newer first-page load wins
      });
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["fresh"]);

      await act(async () => {
        resolveMore({ items: items("c", "d"), total: 4 }); // stale page resolves last
        await morePage;
      });

      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["fresh"]); // not ["fresh","c","d"]
    });
  });

  describe("refresh", () => {
    it("drops the cache and refetches fresh data", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("old"), total: 1 }).mockResolvedValueOnce({ items: items("new"), total: 1 });
      const ref = await mount("folder-1");
      expect(ref.current!.get().items[0].Id).toBe("old");

      await act(async () => {
        ref.current!.get().refresh();
      });

      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(ref.current!.get().items[0].Id).toBe("new");
    });

    it("returns to the loading state (error cleared) while a refresh after a failure is in flight", async () => {
      let resolveRetry!: (v: { items: JellyfinItem[]; total?: number }) => void;
      const retry = new Promise<{ items: JellyfinItem[]; total?: number }>((r) => {
        resolveRetry = r;
      });
      mockFolder.mockRejectedValueOnce(new Error("boom")).mockReturnValueOnce(retry);

      const ref = await mount("folder-1");
      expect(ref.current!.get().error).toBe("Something went wrong loading your library");

      act(() => {
        ref.current!.get().refresh(); // in flight, not awaited
      });
      // The stale error must not survive into the in-flight window (the vestigial error view).
      expect(ref.current!.get().error).toBeNull();
      expect(ref.current!.get().isLoading).toBe(true);

      await act(async () => {
        resolveRetry({ items: items("a"), total: 1 });
        await retry;
      });
      expect(ref.current!.get().items[0].Id).toBe("a");
      expect(ref.current!.get().isLoading).toBe(false);
    });
  });

  describe("same-named episode order (SortName ties)", () => {
    const episode = (n: number, name = "Raised by Wolves"): JellyfinItem =>
      ({ Id: `e${n}`, Name: name, Type: "Movie", Path: `/media/Raised.by.Wolves.S01/Raised.by.Wolves.2020.S01E${String(n).padStart(2, "0")}.mkv` }) as JellyfinItem;
    const ids = (ref: React.RefObject<HookRef | null>) => ref.current!.get().items.map((i) => i.Id);

    it("orders the first page by season/episode where the server tied on Name", async () => {
      mockFolder.mockResolvedValue({ items: [4, 6, 2, 3, 8, 1, 7, 5, 10, 9].map((n) => episode(n)), total: 10 });
      const ref = await mount("folder-1");
      expect(ids(ref)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10"]);
    });

    it("re-orders the whole loaded list when a later page continues a run", async () => {
      mockFolder.mockResolvedValueOnce({ items: [episode(63), episode(2)], total: 4 }).mockResolvedValueOnce({ items: [episode(1), episode(40)], total: 4 });
      const ref = await mount("folder-1");
      expect(ids(ref)).toEqual(["e2", "e63"]);

      await act(async () => {
        ref.current!.get().loadMore();
      });

      expect(ids(ref)).toEqual(["e1", "e2", "e40", "e63"]);
      expect(ref.current!.get().hasMoreResults).toBe(false);
    });

    it("keeps differently named items in server order", async () => {
      const list = [
        { Id: "a", Name: "Alpha", Type: "Movie", Path: "/x/Alpha.S01E09.mkv" },
        { Id: "b", Name: "Beta", Type: "Movie", Path: "/x/Beta.S01E01.mkv" },
      ] as JellyfinItem[];
      mockFolder.mockResolvedValue({ items: list, total: 2 });
      const ref = await mount("folder-1");
      expect(ids(ref)).toEqual(["a", "b"]);
    });

    it("leaves a playlist in its own order", async () => {
      mockPlaylist.mockResolvedValue({ items: [episode(2), episode(1)], total: 2 });
      const ref = await mount("pl-1", "playlist");
      expect(ids(ref)).toEqual(["e2", "e1"]);
    });

    it("leaves the libraries root untouched", async () => {
      mockUserViews.mockResolvedValue({ items: [episode(2, "Brain"), episode(1, "Brain")], total: 2 });
      const ref = await mount(null);
      expect(ids(ref)).toEqual(["e2", "e1"]);
    });

    it("leaves a shuffled view random", async () => {
      mockShuffledPage.mockResolvedValueOnce({ items: [episode(2), episode(1)], total: 2 });
      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="folder-1" filters={{ ...EMPTY_FILTERS, shuffle: true }} />);
      });
      expect(ids(ref)).toEqual(["e2", "e1"]);
    });

    it("orders a filtered (non-shuffled) view", async () => {
      mockFolder.mockResolvedValue({ items: [episode(2), episode(1)], total: 2 });
      const ref = React.createRef<HookRef>();
      await act(async () => {
        TestRenderer.create(<Harness ref={ref} folderId="folder-1" filters={{ ...EMPTY_FILTERS, unplayed: true }} />);
      });
      expect(ids(ref)).toEqual(["e1", "e2"]);
    });

    it("orders the cache seed on a warm revisit", async () => {
      mockFolder.mockResolvedValue({ items: [episode(2), episode(1)], total: 2 });
      await mount("folder-1");
      (Date.now as jest.Mock).mockReturnValue(NOW + 60_000);

      const firstFrame: string[][] = [];
      function Probe() {
        const state = useFolderContents("folder-1");
        firstFrame.push(state.items.map((i) => i.Id));
        return null;
      }
      await act(async () => {
        TestRenderer.create(<Probe />);
      });

      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(firstFrame[0]).toEqual(["e1", "e2"]);
    });

    it("keeps the order through a played repaint", async () => {
      mockFolder.mockResolvedValue({ items: [episode(2), episode(1)], total: 2 });
      const ref = await mount("folder-1");
      await act(async () => {
        markPlayed("e2", true);
        notifyPlayedChange("e2", true);
      });
      expect(ids(ref)).toEqual(["e1", "e2"]);
      expect(ref.current!.get().items[1].UserData?.Played).toBe(true);
    });
  });

  describe("library filters (issue #54)", () => {
    async function mountWithFilters(folderId: string, filters?: LibraryFilters) {
      const ref = React.createRef<HookRef>();
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<Harness ref={ref} folderId={folderId} filters={filters} />);
      });
      const setFilters = async (next?: LibraryFilters) => {
        await act(async () => {
          renderer.update(<Harness ref={ref} folderId={folderId} filters={next} />);
        });
      };
      return { ref, setFilters };
    }

    it("passes active filters through to fetchFolderContents", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      const filters = { ...EMPTY_FILTERS, favorite: true };

      await mountWithFilters("folder-1", filters);

      expect(mockFolder).toHaveBeenCalledWith("folder-1", { limit: 60, startIndex: 0, filters });
    });

    it("passes the library the filters belong to through to the fetch, shuffled or not", async () => {
      function InLibrary({ filters }: { filters: LibraryFilters }) {
        useFolderContents("folder-1", "folder", filters, undefined, false, "lib-1");
        return null;
      }
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      mockShuffledPage.mockReset();
      mockShuffledPage.mockResolvedValue({ items: items("a"), total: 1 });
      const rock = { ...EMPTY_FILTERS, genres: ["Rock"] };
      const shuffledRock = { ...rock, shuffle: true };

      await act(async () => {
        TestRenderer.create(<InLibrary filters={rock} />);
      });
      await act(async () => {
        TestRenderer.create(<InLibrary filters={shuffledRock} />);
      });

      expect(mockFolder).toHaveBeenCalledWith("folder-1", { limit: 60, startIndex: 0, filters: rock, libraryId: "lib-1" });
      expect(mockShuffledPage).toHaveBeenCalledWith("folder-1", shuffledRock, 0, "lib-1");
    });

    it("refetches from page one when the selection changes", async () => {
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      const { setFilters } = await mountWithFilters("folder-1", { ...EMPTY_FILTERS, favorite: true });
      expect(mockFolder).toHaveBeenCalledTimes(1);

      await setFilters({ ...EMPTY_FILTERS, favorite: true, genres: ["Rock"] });

      expect(mockFolder).toHaveBeenCalledTimes(2);
      expect(mockFolder).toHaveBeenLastCalledWith("folder-1", { limit: 60, startIndex: 0, filters: { ...EMPTY_FILTERS, favorite: true, genres: ["Rock"] } });
    });

    it("bypasses the cache while filtered and never poisons the unfiltered entry", async () => {
      mockFolder.mockResolvedValue({ items: items("plain"), total: 1 });
      await mount("folder-1"); // unfiltered — cached
      expect(mockFolder).toHaveBeenCalledTimes(1);

      mockFolder.mockResolvedValue({ items: items("filtered"), total: 1 });
      await mountWithFilters("folder-1", { ...EMPTY_FILTERS, favorite: true }); // must not read the cache
      expect(mockFolder).toHaveBeenCalledTimes(2);

      // Unfiltered again, within TTL: the first frame is the original entry.
      mockFolder.mockResolvedValue({ items: items("plain"), total: 1 });
      const firstFrame: string[][] = [];
      function Probe() {
        firstFrame.push(useFolderContents("folder-1").items.map((i) => i.Id));
        return null;
      }
      await act(async () => {
        TestRenderer.create(<Probe />);
      });
      expect(mockFolder).toHaveBeenCalledTimes(3);
      expect(firstFrame[0]).toEqual(["plain"]);
    });

    it("a shuffled folder reads its pages by number, one per load, and never the plain listing", async () => {
      const shuffle = { ...EMPTY_FILTERS, shuffle: true };
      mockShuffledPage.mockReset();
      mockShuffledPage
        .mockResolvedValueOnce({ items: items("a", "b"), total: 130 })
        .mockResolvedValueOnce({ items: items("c"), total: 130 })
        .mockResolvedValueOnce({ items: items("d"), total: 130 });
      const { ref } = await mountWithFilters("folder-1", shuffle);
      expect(ref.current!.get().hasMoreResults).toBe(true);

      await act(async () => {
        ref.current!.get().loadMore();
      });
      expect(ref.current!.get().hasMoreResults).toBe(true);
      await act(async () => {
        ref.current!.get().loadMore();
      });

      expect(mockFolder).not.toHaveBeenCalled();
      expect(mockShuffledPage.mock.calls).toEqual([
        ["folder-1", shuffle, 0],
        ["folder-1", shuffle, 1],
        ["folder-1", shuffle, 2],
      ]);
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b", "c", "d"]);
      expect(ref.current!.get().hasMoreResults).toBe(false);
    });

    it("a shuffled page that repeats held items adds only the new ones and does not end the folder", async () => {
      const shuffle = { ...EMPTY_FILTERS, shuffle: true };
      mockShuffledPage.mockReset();
      mockShuffledPage
        .mockResolvedValueOnce({ items: items("a", "b"), total: 130 })
        .mockResolvedValueOnce({ items: items("a", "b"), total: 130 })
        .mockResolvedValueOnce({ items: items("b", "c"), total: 130 });
      const { ref } = await mountWithFilters("folder-1", shuffle);

      await act(async () => {
        ref.current!.get().loadMore();
      });
      expect(ref.current!.get().hasMoreResults).toBe(true);
      await act(async () => {
        ref.current!.get().loadMore();
      });

      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b", "c"]);
    });

    it("a reshuffle request reads a shuffled folder's first page again and replaces the list", async () => {
      const shuffle = { ...EMPTY_FILTERS, shuffle: true };
      mockShuffledPage.mockReset();
      mockShuffledPage.mockResolvedValue({ items: items("a", "b"), total: 2 });
      const { ref } = await mountWithFilters("folder-9", shuffle);
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["a", "b"]);
      mockShuffledPage.mockResolvedValue({ items: items("b", "a"), total: 2 });

      await act(async () => requestReshuffle());

      expect(mockShuffledPage.mock.calls.filter((call) => call[0] === "folder-9")).toEqual([
        ["folder-9", shuffle, 0],
        ["folder-9", shuffle, 0],
      ]);
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b", "a"]);
    });

    it("a reshuffle request reads nothing in a folder that is not shuffled", async () => {
      mockShuffledPage.mockReset();
      mockShuffledPage.mockResolvedValue({ items: [], total: 0 });
      mockFolder.mockResolvedValue({ items: items("a"), total: 1 });
      await mountWithFilters("folder-8", { ...EMPTY_FILTERS, sortBy: "DateCreated" });
      const reads = mockFolder.mock.calls.length;

      await act(async () => requestReshuffle());

      expect(mockFolder).toHaveBeenCalledTimes(reads);
      expect(mockShuffledPage.mock.calls.filter((call) => call[0] === "folder-8")).toEqual([]);
    });

    it("a delete does not move a shuffled folder's next page number", async () => {
      const shuffle = { ...EMPTY_FILTERS, shuffle: true };
      mockShuffledPage.mockReset();
      mockShuffledPage.mockResolvedValueOnce({ items: items("a", "b"), total: 100 }).mockResolvedValueOnce({ items: items("c"), total: 99 });
      const { ref } = await mountWithFilters("folder-1", shuffle);
      const removed = (subscribeItemRemoved as jest.Mock).mock.calls.at(-1)![0] as (itemId: string) => void;

      await act(async () => removed("a"));
      await act(async () => {
        ref.current!.get().loadMore();
      });

      expect(mockShuffledPage).toHaveBeenLastCalledWith("folder-1", shuffle, 1, undefined);
      expect(ref.current!.get().items.map((i) => i.Id)).toEqual(["b", "c"]);
    });
  });

  describe("foreground revalidation", () => {
    async function foreground() {
      const calls = (useAppStateRefresh as jest.Mock).mock.calls;
      await act(async () => calls[calls.length - 1][0]());
    }

    it("finishes initial loading when a newer foreground read returns the same empty listing", async () => {
      let resolveInitial!: (value: { items: JellyfinItem[]; total?: number }) => void;
      mockFolder.mockImplementationOnce(() => new Promise((resolve) => (resolveInitial = resolve)));
      const ref = await mount("folder-1");
      expect(ref.current!.get().isLoading).toBe(true);

      mockFolder.mockResolvedValueOnce({ items: [], total: undefined });
      await foreground();
      expect(ref.current!.get()).toMatchObject({ items: [], isLoading: false, error: null });

      await act(async () => resolveInitial({ items: items("stale"), total: 1 }));
      expect(ref.current!.get().items).toEqual([]);
    });

    it("reports an initial error when a newer foreground read fails", async () => {
      let resolveInitial!: (value: { items: JellyfinItem[]; total?: number }) => void;
      mockFolder.mockImplementationOnce(() => new Promise((resolve) => (resolveInitial = resolve)));
      const ref = await mount("folder-1");

      mockFolder.mockRejectedValueOnce(new Error("offline"));
      await foreground();
      expect(ref.current!.get().isLoading).toBe(false);
      expect(ref.current!.get().error).not.toBeNull();

      await act(async () => resolveInitial({ items: items("stale"), total: 1 }));
      expect(ref.current!.get().items).toEqual([]);
      expect(ref.current!.get().error).not.toBeNull();
    });

    it.each([{ loaded: [] }, { loaded: items("a") }])("preserves an already loaded listing on a failed foreground read: $loaded", async ({ loaded }) => {
      mockFolder.mockResolvedValueOnce({ items: loaded, total: loaded.length });
      const ref = await mount("folder-1");
      const shown = ref.current!.get().items;

      mockFolder.mockRejectedValueOnce(new Error("offline"));
      await foreground();
      expect(ref.current!.get().items).toBe(shown);
      expect(ref.current!.get().isLoading).toBe(false);
      expect(ref.current!.get().error).toBeNull();
    });

    it("does not treat a list cleared by an error as usable during overlapping retries", async () => {
      mockFolder.mockResolvedValueOnce({ items: items("a"), total: 1 });
      const ref = await mount("folder-1");
      mockFolder.mockRejectedValueOnce(new Error("offline"));
      await act(async () => ref.current!.get().refresh());
      expect(ref.current!.get().items).toEqual([]);

      let resolveRetry!: (value: { items: JellyfinItem[]; total?: number }) => void;
      mockFolder.mockImplementationOnce(() => new Promise((resolve) => (resolveRetry = resolve)));
      await act(async () => ref.current!.get().refresh());
      expect(ref.current!.get().isLoading).toBe(true);
      mockFolder.mockRejectedValueOnce(new Error("still offline"));
      await foreground();
      expect(ref.current!.get().isLoading).toBe(false);
      expect(ref.current!.get().error).not.toBeNull();
      await act(async () => resolveRetry({ items: items("stale"), total: 1 }));
      expect(ref.current!.get().items).toEqual([]);
    });
  });

  describe("a screen out of sight", () => {
    const focused = useIsFocused as jest.Mock;
    const latestCall = (mock: jest.Mock) => mock.mock.calls[mock.mock.calls.length - 1][0] as () => void;

    async function mountHidden() {
      focused.mockReturnValue(false);
      const ref = React.createRef<HookRef>();
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(<Harness ref={ref} folderId="folder-1" />);
      });
      mockFolder.mockClear();
      return async () => {
        focused.mockReturnValue(true);
        await act(async () => tree.update(<Harness ref={ref} folderId="folder-1" />));
      };
    }

    beforeEach(() => mockFolder.mockResolvedValue({ items: items("a"), total: 1 }));
    afterEach(() => focused.mockReturnValue(true));

    it("waits out a foreground return until it is shown, then reads once", async () => {
      const show = await mountHidden();
      await act(async () => latestCall(useAppStateRefresh as jest.Mock)());
      expect(mockFolder).not.toHaveBeenCalled();

      await show();
      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    it("waits out a recording change the same way", async () => {
      const show = await mountHidden();
      await act(async () => latestCall(subscribeRecordingsChange as jest.Mock)());
      expect(mockFolder).not.toHaveBeenCalled();

      await show();
      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    it("a foreground the playback hold swallowed is owed on focus", async () => {
      const show = await mountHidden();
      const onSkipped = (useAppStateRefresh as jest.Mock).mock.calls.at(-1)?.[2] as () => void;
      await act(async () => onSkipped());
      expect(mockFolder).not.toHaveBeenCalled();

      await show();
      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    it("a focused screen pays the owed read when playback lets go", async () => {
      const { setPlaybackHold } = require("@/services/playbackHold") as { setPlaybackHold: (owner: string, active: boolean) => void };
      focused.mockReturnValue(true);
      const ref = React.createRef<HookRef>();
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(<Harness ref={ref} folderId="folder-1" />);
      });
      mockFolder.mockClear();

      try {
        setPlaybackHold("video", true);
        const onSkipped = (useAppStateRefresh as jest.Mock).mock.calls.at(-1)?.[2] as () => void;
        await act(async () => onSkipped());
        expect(mockFolder).not.toHaveBeenCalled();

        await act(async () => setPlaybackHold("video", false));
        expect(mockFolder).toHaveBeenCalledTimes(1);
      } finally {
        setPlaybackHold("video", false);
        tree.unmount();
      }
    });

    it("still reads at once on a sign-in or sign-out", async () => {
      await mountHidden();
      await act(async () => latestCall(subscribeAuthChange as jest.Mock)());
      expect(mockFolder).toHaveBeenCalledTimes(1);
    });

    describe("shown again", () => {
      async function mountShown(filters?: LibraryFilters) {
        focused.mockReturnValue(true);
        const ref = React.createRef<HookRef>();
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(<Harness ref={ref} folderId="folder-1" filters={filters} />);
        });
        const showAgain = async () => {
          focused.mockReturnValue(false);
          await act(async () => tree.update(<Harness ref={ref} folderId="folder-1" filters={filters} />));
          focused.mockReturnValue(true);
          await act(async () => tree.update(<Harness ref={ref} folderId="folder-1" filters={filters} />));
        };
        return { ref, showAgain, tree };
      }
      const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => `i${from + i}`);

      it("reads every loaded item again in one request, and the next page starts after them", async () => {
        mockFolder.mockReset();
        mockFolder
          .mockResolvedValueOnce({ items: items(...range(0, 60)), total: 130 })
          .mockResolvedValueOnce({ items: items(...range(60, 60)), total: 130 })
          .mockResolvedValueOnce({ items: items("added", ...range(0, 119)), total: 131 })
          .mockResolvedValueOnce({ items: items(...range(119, 11)), total: 131 });
        const { ref, showAgain } = await mountShown();
        await act(async () => {
          ref.current!.get().loadMore();
        });

        await showAgain();

        expect(mockFolder).toHaveBeenNthCalledWith(3, "folder-1", { limit: 120, startIndex: 0 });
        expect(invalidateFolderReads).toHaveBeenLastCalledWith("folder-1");
        expect(ref.current!.get().items).toHaveLength(120);
        expect(ref.current!.get().items[0].Id).toBe("added");
        await act(async () => {
          ref.current!.get().loadMore();
        });
        expect(mockFolder).toHaveBeenNthCalledWith(4, "folder-1", { limit: 60, startIndex: 120 });
      });

      it("leaves a shuffled view alone", async () => {
        const { showAgain } = await mountShown({ ...EMPTY_FILTERS, shuffle: true });
        mockFolder.mockClear();
        await showAgain();
        expect(mockFolder).not.toHaveBeenCalled();
      });

      it("waits for playback to let go of the link, then reads", async () => {
        const { setPlaybackHold } = require("@/services/playbackHold") as { setPlaybackHold: (owner: string, active: boolean) => void };
        const { showAgain, tree } = await mountShown();
        mockFolder.mockClear();
        try {
          setPlaybackHold("video", true);
          await showAgain();
          expect(mockFolder).not.toHaveBeenCalled();

          await act(async () => setPlaybackHold("video", false));
          expect(mockFolder).toHaveBeenCalledTimes(1);
        } finally {
          setPlaybackHold("video", false);
          tree.unmount();
        }
      });
    });
  });
});

describe("useFolderContents while another device plays", () => {
  it("shows the server's newer answer after this device's mark on the same card has aged", async () => {
    clearFolderContentsCache();
    clearPlayedCache();
    const now = jest.spyOn(Date, "now").mockReturnValue(NOW);
    const film = (Played: boolean) => ({ items: [{ Id: "film", Name: "film", Type: "Movie", UserData: { Played, IsFavorite: false } }], total: 1 });
    mockFolder.mockReset().mockResolvedValue(film(false));
    const ref = await mount("marked-folder");
    const showAgain = async () => {
      const [refreshWhenShown] = (useAppStateRefresh as jest.Mock).mock.lastCall;
      await act(async () => refreshWhenShown());
      return ref.current!.get().items[0].UserData?.Played;
    };
    act(() => {
      markPlayed("film", true);
      notifyPlayedChange("film", true);
    });
    expect(ref.current!.get().items[0].UserData?.Played).toBe(true);
    expect(await showAgain()).toBe(true);
    now.mockReturnValue(NOW + CACHE.DEFAULT_TTL_MS);
    expect(await showAgain()).toBe(false);
    now.mockRestore();
  });

  it("moves an open folder's card to its progress, then to watched, without reading the folder again", async () => {
    clearFolderContentsCache();
    clearPlayedCache();
    mockFolder.mockReset().mockResolvedValue({ items: [{ Id: "film", Name: "film", Type: "Movie", UserData: { PlaybackPositionTicks: 100, IsFavorite: false } }], total: 1 });
    const ref = await mount("remote-folder");
    act(() => notifyRemoteUserData("film", { PlaybackPositionTicks: 700, Played: false }));
    expect(ref.current!.get().items[0].UserData).toMatchObject({ PlaybackPositionTicks: 700, Played: false });
    act(() => notifyRemoteUserData("film", { PlaybackPositionTicks: 0, Played: true }));
    expect(ref.current!.get().items[0].UserData).toMatchObject({ PlaybackPositionTicks: 0, Played: true });
    expect(mockFolder).toHaveBeenCalledTimes(1);
  });
});
