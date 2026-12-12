/**
 * Tests for the library-filters API surface (issue #54): filtered fetchFolderContents
 * (recursive flatten, Filters/Genres/ArtistIds params, shuffle sort), the /Genres and
 * /Artists metadata endpoints, and the favorite toggle + its pub/sub.
 *
 * Split from jellyfinApi.test.ts to keep that file from growing further.
 */
import {
  fetchFilteredVideos,
  fetchFolderContents,
  fetchShuffledPage,
  fetchLibraryGenres,
  fetchLibraryArtists,
  invalidateFolderReads,
  refreshConfig,
  setVideoFavorite,
  subscribeFavoriteChange,
} from "../jellyfinApi";
import { EMPTY_FILTERS } from "@/types/jellyfin";

// Mock expo-secure-store
jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));

// Mock managers to prevent cache clearing errors in tests
jest.mock("@/services/libraryManager", () => ({
  libraryManager: {
    clearCache: jest.fn(),
  },
}));

describe("library filters (issue #54)", () => {
  const mockSecureStore = require("expo-secure-store");

  beforeEach(async () => {
    // Default: an empty answer for anything not explicitly queued. A user-data filter now checks
    // /Users/{id}/Views first (a library root can't answer those filters server-side, see
    // fetchViewRootFiltered), and an empty Views list keeps every case here on the server-side path.
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ Items: [], TotalRecordCount: 0, StartIndex: 0 }) })) as unknown as typeof fetch;

    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const mockConfig: Record<string, string> = {
        jellyfin_server_url: "http://192.168.1.100:8096",
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
      };
      return Promise.resolve(mockConfig[key] || null);
    });

    // getConfig serves its in-memory cache; force it to re-read this suite's credentials
    await refreshConfig();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const emptyItemsResponse = { Items: [], TotalRecordCount: 0, StartIndex: 0 };

  function lastRequestUrl(): URL {
    const calls = (global.fetch as jest.Mock).mock.calls;
    return new URL(calls[calls.length - 1][0] as string);
  }

  describe("fetchFolderContents with filters", () => {
    it("keeps the legacy non-recursive browse query when no filters are active", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1");

      const url = lastRequestUrl();
      expect(url.searchParams.get("Recursive")).toBe("false");
      expect(url.searchParams.get("Filters")).toBeNull();
      expect(url.searchParams.get("Genres")).toBeNull();
      expect(url.searchParams.get("SortBy")).toBe("SortName");
      expect(url.searchParams.get("IncludeItemTypes")).toContain("Folder");
    });

    it("flattens to a recursive MediaTypes query when a filter is active", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, favorite: true } });

      const url = lastRequestUrl();
      expect(url.searchParams.get("Recursive")).toBe("true");
      expect(url.searchParams.get("Filters")).toBe("IsFavorite");
      // MediaTypes, NOT IncludeItemTypes: Jellyfin 10.11 view-root recursive queries return
      // zero results with IncludeItemTypes for music/musicvideos/photos/tvshows libraries.
      // Folders carry no MediaType, so the flatten still excludes them.
      expect(url.searchParams.get("MediaTypes")).toBe("Video,Audio,Photo,Book");
      expect(url.searchParams.get("IncludeItemTypes")).toBeNull();
    });

    it("combines status filters comma-delimited", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, favorite: true, unplayed: true } });

      expect(lastRequestUrl().searchParams.get("Filters")).toBe("IsFavorite,IsUnplayed");
    });

    it("sends multiple genres PIPE-delimited, never comma (the PR #51 bug)", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, genres: ["Rock", "Jazz"] } });

      expect(lastRequestUrl().searchParams.get("Genres")).toBe("Rock|Jazz");
    });

    it("filters by a decade-named genre as a genre, not a year", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, genres: ["90s"] } });

      const url = lastRequestUrl();
      expect(url.searchParams.get("Genres")).toBe("90s");
      expect(url.searchParams.get("Years")).toBeNull();
    });

    it("sends artist ids COMMA-delimited and switches to IncludeItemTypes", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, artistIds: ["artist-1", "artist-2"] } });

      const url = lastRequestUrl();
      // ArtistIds is COMMA-delimited (pipe is ignored and returns the whole library): the
      // opposite of Genres. Verified against the real server.
      expect(url.searchParams.get("ArtistIds")).toBe("artist-1,artist-2");
      // ArtistIds is honored only with IncludeItemTypes on 10.11 view-root queries; MediaTypes
      // silently ignores it. Artists live on Audio/MusicVideo items.
      expect(url.searchParams.get("IncludeItemTypes")).toBe("Audio,MusicVideo");
      expect(url.searchParams.get("MediaTypes")).toBeNull();
    });

    it("uses IncludeItemTypes when artist is combined with genre/status; genre pipe, artist comma", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, favorite: true, genres: ["Rock", "Jazz"], artistIds: ["a1", "a2"] } });

      const url = lastRequestUrl();
      expect(url.searchParams.get("IncludeItemTypes")).toBe("Audio,MusicVideo");
      expect(url.searchParams.get("MediaTypes")).toBeNull();
      expect(url.searchParams.get("Filters")).toBe("IsFavorite");
      expect(url.searchParams.get("Genres")).toBe("Rock|Jazz");
      expect(url.searchParams.get("ArtistIds")).toBe("a1,a2");
    });

    it("shuffle switches SortBy to Random", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, shuffle: true } });

      expect(lastRequestUrl().searchParams.get("SortBy")).toBe("Random");
    });

    describe("fetchShuffledPage", () => {
      const shuffle = { ...EMPTY_FILTERS, shuffle: true };
      const TOTAL = 150;
      const names = Array.from({ length: TOTAL }, (_, i) => `p${String(i).padStart(3, "0")}`);

      // A server holding 150 photos in name order: it answers the page each request asks for.
      function serveFolder() {
        (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
          const query = new URL(url).searchParams;
          const start = Number(query.get("StartIndex"));
          const Items = names.slice(start, start + Number(query.get("Limit"))).map((Id) => ({ Id, Name: Id, Type: "Photo" }));
          return { ok: true, json: async () => ({ Items, TotalRecordCount: TOTAL, StartIndex: start }) };
        });
      }
      const requests = () => (global.fetch as jest.Mock).mock.calls.map((call) => new URL(call[0] as string).searchParams);

      beforeEach(() => {
        serveFolder();
        invalidateFolderReads("folder-1");
      });

      it("lists every item once across its pages, each one a regular page of 60 in name order", async () => {
        const seen: string[] = [];
        for (let slot = 0; ; slot++) {
          const page = await fetchShuffledPage("folder-1", shuffle, slot);
          seen.push(...page.items.map((item) => item.Id));
          if (!page.more) break;
        }

        expect([...seen].sort()).toEqual(names);
        expect(requests().every((query) => query.get("SortBy") === "SortName")).toBe(true);
        expect(
          requests()
            .filter((query) => query.get("Limit") === "60")
            .map((query) => Number(query.get("StartIndex")))
            .sort((a, b) => a - b),
        ).toEqual([0, 60, 120]);
      });

      it("counts the folder with a one-item request, once", async () => {
        await fetchShuffledPage("folder-1", shuffle, 0);
        await fetchShuffledPage("folder-1", shuffle, 1);

        expect(requests().map((query) => query.get("Limit"))).toEqual(["1", "60", "60"]);
      });

      it("a page holds the items of one regular page", async () => {
        const page = await fetchShuffledPage("folder-1", shuffle, 0);

        const start = Number(requests()[1].get("StartIndex"));
        expect(page.items.map((item) => item.Id).sort()).toEqual(names.slice(start, start + 60));
        expect(page.total).toBe(TOTAL);
      });

      it("keeps one page order, so a second reader of a page gets the same items", async () => {
        const first = await fetchShuffledPage("folder-1", shuffle, 1);
        const again = await fetchShuffledPage("folder-1", shuffle, 1);

        expect(again.items.map((item) => item.Id).sort()).toEqual(first.items.map((item) => item.Id).sort());
      });

      it("two first-page reads that overlap share one page order, even when the later read's count answers first", async () => {
        const counts: (() => void)[] = [];
        (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
          const query = new URL(url).searchParams;
          if (query.get("Limit") === "1") await new Promise<void>((resolve) => counts.push(resolve));
          const start = Number(query.get("StartIndex"));
          const Items = names.slice(start, start + Number(query.get("Limit"))).map((Id) => ({ Id, Name: Id, Type: "Photo" }));
          return { ok: true, json: async () => ({ Items, TotalRecordCount: TOTAL, StartIndex: start }) };
        });
        const waitForCounts = async (n: number) => {
          while (counts.length < n) await new Promise((resolve) => setImmediate(resolve));
        };

        const older = fetchShuffledPage("folder-1", shuffle, 0);
        await waitForCounts(1);
        invalidateFolderReads("folder-1");
        const newer = fetchShuffledPage("folder-1", shuffle, 0);
        await waitForCounts(2);
        counts[1]();
        const shown = await newer;
        counts[0]();
        await older;

        const seen = shown.items.map((item) => item.Id);
        for (let slot = 1; slot < 3; slot++) seen.push(...(await fetchShuffledPage("folder-1", shuffle, slot)).items.map((item) => item.Id));
        expect([...seen].sort()).toEqual(names);
      });

      it("a changed sort draws its own order and leaves the other sort's order in place", async () => {
        const byName = await fetchShuffledPage("folder-1", shuffle, 0);
        await fetchShuffledPage("folder-1", { ...shuffle, sortBy: "DateCreated" }, 0);
        const again = await fetchShuffledPage("folder-1", shuffle, 0);

        expect(again.items.map((item) => item.Id).sort()).toEqual(byName.items.map((item) => item.Id).sort());
      });

      it("past the last page answers nothing and asks the server for nothing", async () => {
        await fetchShuffledPage("folder-1", shuffle, 0);
        const asked = requests().length;

        expect(await fetchShuffledPage("folder-1", shuffle, 3)).toEqual({ items: [], total: 0, more: false });
        expect(requests()).toHaveLength(asked);
      });

      it("an empty folder is one empty page", async () => {
        (global.fetch as jest.Mock).mockImplementation(async () => ({ ok: true, json: async () => emptyItemsResponse }));

        expect(await fetchShuffledPage("folder-1", shuffle, 0)).toEqual({ items: [], total: 0, more: false });
      });
    });

    it("sends the chosen sort and order, on the plain browse too, without flattening it", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, sortBy: "DateCreated", sortOrder: "Descending" } });

      const url = lastRequestUrl();
      expect(url.searchParams.get("SortBy")).toBe("DateCreated");
      expect(url.searchParams.get("SortOrder")).toBe("Descending");
      expect(url.searchParams.get("Recursive")).toBe("false");
    });

    it("sends the chosen sort with a filter, and Random over it when shuffled", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });
      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, flat: true, genres: ["Rock"], sortBy: "Runtime" } });
      expect(lastRequestUrl().searchParams.get("SortBy")).toBe("Runtime");
      expect(lastRequestUrl().searchParams.get("Recursive")).toBe("true");

      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });
      await fetchFolderContents("folder-1", { filters: { ...EMPTY_FILTERS, sortBy: "Runtime", sortOrder: "Descending", shuffle: true } });
      expect(lastRequestUrl().searchParams.get("SortBy")).toBe("Random");
      expect(lastRequestUrl().searchParams.get("SortOrder")).toBe("Ascending");
    });

    it("requests UserData so favorite state reaches the UI", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => emptyItemsResponse });

      await fetchFolderContents("folder-1");

      expect(lastRequestUrl().searchParams.get("EnableUserData")).toBe("true");
    });
  });

  describe("a filtered folder that keeps its folders", () => {
    const rock = { ...EMPTY_FILTERS, genres: ["Rock"] };
    const CHILDREN: Record<string, { Id: string; Name: string; Type: string; Path?: string }[]> = {
      "lib-1": [
        { Id: "series-1", Name: "A", Type: "Series" },
        { Id: "series-2", Name: "B", Type: "Series" },
        { Id: "folder-1", Name: "C", Type: "Folder", Path: "/media/films/a" },
        { Id: "folder-2", Name: "D", Type: "Folder", Path: "/media/films/ab" },
        { Id: "folder-3", Name: "E", Type: "Folder", Path: "C:\\media\\win\\" },
        { Id: "folder-4", Name: "F", Type: "Folder" },
        { Id: "movie-1", Name: "G", Type: "Movie" },
        { Id: "movie-2", Name: "H", Type: "Movie" },
      ],
      "series-1": [
        { Id: "season-1", Name: "Season 1", Type: "Season" },
        { Id: "season-2", Name: "Season 2", Type: "Season" },
      ],
    };
    const MATCHES = [
      { Id: "ep-1", Type: "Episode", SeriesId: "series-1", SeasonId: "season-1", ParentId: "season-1", Path: "/media/shows/one/s1/e1.mkv" },
      { Id: "movie-1", Type: "Movie", ParentId: "lib-root", Path: "/media/films/g.mkv" },
      { Id: "deep", Type: "Movie", ParentId: "sub", Path: "/media/films/a/sub/deep.mkv" },
      { Id: "win", Type: "Movie", ParentId: "other", Path: "C:\\media\\win\\clip.mkv" },
      { Id: "held", Type: "Movie", ParentId: "folder-4" },
    ];

    beforeEach(() => {
      (global.fetch as jest.Mock).mockImplementation(async (input: string) => {
        const query = new URL(input).searchParams;
        const all = query.get("Recursive") === "true" ? (query.get("Genres") === "Rock" ? MATCHES : []) : (CHILDREN[query.get("ParentId") ?? ""] ?? []);
        const start = Number(query.get("StartIndex") ?? 0);
        return { ok: true, json: async () => ({ Items: all.slice(start, start + Number(query.get("Limit"))), TotalRecordCount: all.length }) };
      });
    });

    const requests = () => (global.fetch as jest.Mock).mock.calls.map((call) => new URL(call[0] as string).searchParams);
    const ids = (page: { items: { Id: string }[] }) => page.items.map((item) => item.Id);

    it("keeps a matching file and each folder a match sits under, by series, parent and path, and drops the rest", async () => {
      const page = await fetchFolderContents("lib-1", { filters: rock, libraryId: "lib-1" });

      expect(ids(page)).toEqual(["series-1", "folder-1", "folder-3", "folder-4", "movie-1"]);
      expect(page.total).toBe(5);
    });

    it("keeps the season that holds a match inside a kept show", async () => {
      expect(ids(await fetchFolderContents("series-1", { filters: rock, libraryId: "lib-1" }))).toEqual(["season-1"]);
    });

    it("pages the kept list with its exact total", async () => {
      const first = await fetchFolderContents("lib-1", { filters: rock, libraryId: "lib-1", limit: 2, startIndex: 0 });
      const last = await fetchFolderContents("lib-1", { filters: rock, libraryId: "lib-1", limit: 2, startIndex: 4 });

      expect(ids(first)).toEqual(["series-1", "folder-1"]);
      expect(ids(last)).toEqual(["movie-1"]);
      expect([first.total, last.total]).toEqual([5, 5]);
    });

    it("asks for the library's matches once across two folders, as files with their path and parent", async () => {
      await fetchFolderContents("lib-1", { filters: rock, libraryId: "lib-1" });
      await fetchFolderContents("series-1", { filters: { ...rock, sortBy: "DateCreated" }, libraryId: "lib-1" });

      const matchReads = requests().filter((query) => query.get("Recursive") === "true");
      expect(matchReads).toHaveLength(1);
      expect(matchReads[0].get("ParentId")).toBe("lib-1");
      expect(matchReads[0].get("Genres")).toBe("Rock");
      expect(matchReads[0].get("MediaTypes")).toBe("Video,Audio,Photo,Book");
      expect(matchReads[0].get("Fields")).toBe("Path,ParentId");
      expect(matchReads[0].get("LocationTypes")).toBe("FileSystem,Remote");
    });

    it("lists the folder's children in the chosen sort, without the filter", async () => {
      await fetchFolderContents("lib-1", { filters: { ...rock, sortBy: "DateCreated", sortOrder: "Descending" }, libraryId: "lib-1" });

      const listing = requests().find((query) => query.get("Recursive") === "false")!;
      expect(listing.get("SortBy")).toBe("DateCreated");
      expect(listing.get("SortOrder")).toBe("Descending");
      expect(listing.get("Genres")).toBeNull();
    });

    it("takes the folder itself as the library when none is named", async () => {
      await fetchFolderContents("series-1", { filters: rock });

      const matchRead = requests().find((query) => query.get("Recursive") === "true")!;
      expect(matchRead.get("ParentId")).toBe("series-1");
    });

    it("shuffled, hands out the kept list once in one order", async () => {
      const shuffledRock = { ...rock, shuffle: true };
      const page = await fetchShuffledPage("lib-1", shuffledRock, 0, "lib-1");

      expect(ids(page).sort()).toEqual(["folder-1", "folder-3", "folder-4", "movie-1", "series-1"]);
      expect(page.more).toBe(false);
      expect(requests().every((query) => query.get("SortBy") !== "Random")).toBe(true);
    });

    it("lists every match as one list when the selection is flat", async () => {
      const page = await fetchFolderContents("lib-1", { filters: { ...rock, flat: true }, libraryId: "lib-1" });

      expect(ids(page)).toEqual(MATCHES.map((match) => match.Id));
      expect(requests().every((query) => query.get("Recursive") === "true")).toBe(true);
    });
  });

  describe("fetchFilteredVideos (full-set queue source)", () => {
    it("uses the same flatten filter shape as the grid, in the selection's own stable order", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [{ Id: "a" }], TotalRecordCount: 1 }) });

      await fetchFilteredVideos("lib-1", { ...EMPTY_FILTERS, genres: ["Rock", "Jazz"], shuffle: true });

      const url = lastRequestUrl();
      expect(url.searchParams.get("Recursive")).toBe("true");
      expect(url.searchParams.get("Genres")).toBe("Rock|Jazz");
      expect(url.searchParams.get("MediaTypes")).toBe("Video,Audio,Photo,Book");
      // Fetched stably even when shuffle is on: shuffle happens client-side, not via SortBy=Random,
      // so pagination can't duplicate/miss items.
      expect(url.searchParams.get("SortBy")).toBe("SortName");
      expect(url.searchParams.get("SortOrder")).toBe("Ascending");

      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [{ Id: "b" }], TotalRecordCount: 1 }) });
      await fetchFilteredVideos("lib-1", { ...EMPTY_FILTERS, genres: ["Rock"], sortBy: "PremiereDate", sortOrder: "Descending" });
      expect(lastRequestUrl().searchParams.get("SortBy")).toBe("PremiereDate");
      expect(lastRequestUrl().searchParams.get("SortOrder")).toBe("Descending");
    });

    it("switches to IncludeItemTypes for artist filters, comma-delimited ids", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [], TotalRecordCount: 0 }) });

      await fetchFilteredVideos("lib-1", { ...EMPTY_FILTERS, artistIds: ["a1", "a2"] });

      const url = lastRequestUrl();
      expect(url.searchParams.get("IncludeItemTypes")).toBe("Audio,MusicVideo");
      expect(url.searchParams.get("MediaTypes")).toBeNull();
      expect(url.searchParams.get("ArtistIds")).toBe("a1,a2");
    });

    it("paginates until the full set is collected", async () => {
      const page = (n: number) => ({ Items: Array.from({ length: n }, (_, i) => ({ Id: `id-${i}` })), TotalRecordCount: 500 + 3 });
      const pages = [page(500), page(3)];
      // Route by URL: the favorite filter checks /Views first (an empty list means "not a library
      // root", so this stays on the server-side paging path being tested here).
      let itemCalls = 0;
      (global.fetch as jest.Mock).mockImplementation(async (input: string) => {
        if (new URL(input).pathname.endsWith("UserViews")) return { ok: true, json: async () => ({ Items: [] }) };
        const body = pages[itemCalls++] ?? { Items: [] };
        return { ok: true, json: async () => body };
      });

      const result = await fetchFilteredVideos("lib-1", { ...EMPTY_FILTERS, favorite: true });

      expect(itemCalls).toBe(2);
      expect(result).toHaveLength(503);
    });
  });

  describe("fetchLibraryGenres", () => {
    function mockGenreEndpoints(byPath: Record<string, unknown>) {
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        const { pathname } = new URL(url);
        return Promise.resolve({ ok: true, json: async () => byPath[pathname] ?? { Items: [] } });
      });
    }

    it("merges /Genres and /MusicGenres scoped to the library and user", async () => {
      // Both entity endpoints: video genres and music genres are separate entities in
      // Jellyfin, and music-typed items index theirs under /MusicGenres.
      mockGenreEndpoints({
        "/Genres": {
          Items: [
            { Id: "g1", Name: "Rock" },
            { Id: "g2", Name: "90s" },
          ],
        },
        "/MusicGenres": {
          Items: [
            { Id: "m1", Name: "Jazz" },
            { Id: "m2", Name: "Rock" },
          ],
        },
      });

      const result = await fetchLibraryGenres("library-1");

      const calledPaths = (global.fetch as jest.Mock).mock.calls.map((call) => new URL(call[0] as string));
      expect(calledPaths.map((u) => u.pathname).sort()).toEqual(["/Genres", "/MusicGenres"]);
      calledPaths.forEach((u) => {
        expect(u.searchParams.get("ParentId")).toBe("library-1");
        expect(u.searchParams.get("UserId")).toBe("test-user-id");
      });
      expect(result).toEqual(["90s", "Jazz", "Rock"]); // deduped + sorted
    });

    it("still returns one endpoint's genres when the other fails", async () => {
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (new URL(url).pathname === "/MusicGenres") return Promise.resolve({ ok: false, status: 500 });
        return Promise.resolve({ ok: true, json: async () => ({ Items: [{ Id: "g1", Name: "Rock" }] }) });
      });

      expect(await fetchLibraryGenres("library-1")).toEqual(["Rock"]);
    });

    it("returns empty when the library has no genre entities", async () => {
      mockGenreEndpoints({});

      expect(await fetchLibraryGenres("library-1")).toEqual([]);
    });
  });

  describe("fetchLibraryArtists", () => {
    it("queries /Artists scoped to the library and user", async () => {
      const mockResponse = { Items: [{ Id: "a1", Name: "Lake Street Dive" }] };
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => mockResponse });

      const result = await fetchLibraryArtists("library-1");

      const url = lastRequestUrl();
      expect(url.pathname).toBe("/Artists");
      expect(url.searchParams.get("ParentId")).toBe("library-1");
      expect(url.searchParams.get("UserId")).toBe("test-user-id");
      expect(result).toEqual(mockResponse.Items);
    });

    it("returns empty for libraries without artists (hides the section)", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      expect(await fetchLibraryArtists("library-1")).toEqual([]);
    });
  });

  describe("setVideoFavorite", () => {
    it("POSTs to FavoriteItems when marking", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      await setVideoFavorite("video-1", true);

      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining("/UserFavoriteItems/video-1?userId=test-user-id"), expect.objectContaining({ method: "POST" }));
    });

    it("DELETEs from FavoriteItems when unmarking", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      await setVideoFavorite("video-1", false);

      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining("/UserFavoriteItems/video-1?userId=test-user-id"), expect.objectContaining({ method: "DELETE" }));
    });

    it("notifies favorite subscribers on success and stops after unsubscribe", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({}) });
      const listener = jest.fn();
      const unsubscribe = subscribeFavoriteChange(listener);

      await setVideoFavorite("video-1", true);
      expect(listener).toHaveBeenCalledTimes(1);
      // Carries the toggled id + new state so subscribers can repaint that card in place.
      expect(listener).toHaveBeenCalledWith("video-1", true);

      unsubscribe();
      await setVideoFavorite("video-1", false);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("does not notify subscribers when the request fails", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 500 });
      const listener = jest.fn();
      const unsubscribe = subscribeFavoriteChange(listener);

      await expect(setVideoFavorite("video-1", true)).rejects.toThrow();
      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    });
  });
});
