/** The requests behind the home rows: the account's sections, and each row's list. */
import { fetchActiveRecordings, fetchFavoriteItems, fetchHomeSetup, fetchLatestItems, fetchNextUpItems, fetchResumeItems, refreshConfig } from "../jellyfinApi";
import { clearRequestCache } from "../requestCache";
import { DEFAULT_HOME_SECTIONS } from "@/utils/homeRows";

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/services/libraryManager", () => ({ libraryManager: { clearCache: jest.fn() } }));

const SERVER = "http://192.168.1.100:8096";

describe("home row requests", () => {
  const mockSecureStore = require("expo-secure-store");

  beforeEach(async () => {
    global.fetch = jest.fn();
    clearRequestCache();
    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const mockConfig: Record<string, string> = {
        jellyfin_server_url: SERVER,
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
      };
      return Promise.resolve(mockConfig[key] || null);
    });
    await refreshConfig();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const ok = (payload: unknown) => ({ ok: true, json: async () => payload });
  const requests = () => (global.fetch as jest.Mock).mock.calls.map((call) => new URL(call[0] as string));
  /** Answers each request by its path; a path with no answer fails with a 500. */
  function serve(answers: Record<string, unknown>) {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      return path in answers ? ok(answers[path]) : { ok: false, status: 500, statusText: "Server Error" };
    });
  }

  describe("fetchHomeSetup", () => {
    it("reads the sections from the usersettings record of client emby, and the latest excludes from the user", async () => {
      serve({
        "/DisplayPreferences/usersettings": { CustomPrefs: { homesection0: "nextup", homesection1: "none" } },
        "/Users/Me": { Configuration: { LatestItemsExcludes: ["lib-2", 7] } },
      });

      const setup = await fetchHomeSetup();

      expect(setup.sections.slice(0, 3)).toEqual(["nextup", "none", "resumeaudio"]);
      expect(setup.latestExcludes).toEqual(["lib-2"]);
      const preferences = requests().find((url) => url.pathname === "/DisplayPreferences/usersettings");
      expect(preferences?.searchParams.get("client")).toBe("emby");
      expect(preferences?.searchParams.get("userId")).toBe("test-user-id");
    });

    it("gives Jellyfin's default order when the sections cannot be read, and keeps the excludes", async () => {
      serve({ "/Users/Me": { Configuration: { LatestItemsExcludes: ["lib-2"] } } });

      expect(await fetchHomeSetup()).toEqual({ sections: [...DEFAULT_HOME_SECTIONS], latestExcludes: ["lib-2"] });
    });

    it("excludes nothing when the user cannot be read, and keeps the sections", async () => {
      serve({ "/DisplayPreferences/usersettings": { CustomPrefs: { homesection0: "resume" } } });

      const setup = await fetchHomeSetup();

      expect(setup.sections[0]).toBe("resume");
      expect(setup.latestExcludes).toEqual([]);
    });

    it("gives the defaults when the network is down, without throwing", async () => {
      (global.fetch as jest.Mock).mockRejectedValue(new Error("Network request failed"));

      expect(await fetchHomeSetup()).toEqual({ sections: [...DEFAULT_HOME_SECTIONS], latestExcludes: [] });
    });

    it("answers the setup it was given, not the defaults, for each read that fails", async () => {
      const known = { sections: ["nextup" as const, "resume" as const], latestExcludes: ["lib-9"] };
      (global.fetch as jest.Mock).mockRejectedValue(new Error("Network request failed"));
      expect(await fetchHomeSetup(known)).toEqual(known);

      serve({ "/Users/Me": { Configuration: { LatestItemsExcludes: ["lib-2"] } } });
      expect(await fetchHomeSetup(known)).toEqual({ sections: known.sections, latestExcludes: ["lib-2"] });
    });
  });

  it("no row request asks for an item's track list", async () => {
    serve({ "/Items/Latest": [], "/Items": { Items: [] }, "/UserItems/Resume": { Items: [] }, "/Shows/NextUp": { Items: [] } });

    await fetchLatestItems(20, "lib-1");
    await fetchFavoriteItems();
    await fetchResumeItems(20, "Video");
    await fetchNextUpItems();

    expect(requests().map((url) => url.pathname)).toEqual(["/Items/Latest", "/Items", "/UserItems/Resume", "/Shows/NextUp"]);
    for (const url of requests()) expect(url.searchParams.get("Fields")?.split(",")).not.toContain("MediaStreams");
  });

  it("fetchLatestItems asks inside one library when given its id, and across all without one", async () => {
    serve({ "/Items/Latest": [] });

    await fetchLatestItems(20, "lib-1");
    await fetchLatestItems();

    expect(requests()[0].searchParams.get("ParentId")).toBe("lib-1");
    expect(requests()[1].searchParams.has("ParentId")).toBe(false);
  });

  it("fetchFavoriteItems asks for only the given kinds", async () => {
    serve({ "/Items": { Items: [] } });

    await fetchFavoriteItems(20, ["Video", "MusicVideo", "Trailer"]);

    const url = requests()[0];
    expect(url.searchParams.get("IncludeItemTypes")).toBe("Video,MusicVideo,Trailer");
    expect(url.searchParams.get("Filters")).toBe("IsFavorite");
    expect(url.searchParams.get("Recursive")).toBe("true");
  });

  it("fetchResumeItems asks for the given media types and keeps each list apart", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(ok({ Items: [{ Id: "song" }] })).mockResolvedValueOnce(ok({ Items: [{ Id: "book" }] }));

    expect(await fetchResumeItems(20, "Audio")).toEqual([{ Id: "song" }]);
    expect(await fetchResumeItems(20, "Book")).toEqual([{ Id: "book" }]);
    expect(await fetchResumeItems(20, "Audio")).toEqual([{ Id: "song" }]);

    expect(requests().map((url) => url.searchParams.get("MediaTypes"))).toEqual(["Audio", "Book"]);
  });

  describe("fetchNextUpItems", () => {
    it("asks for next up without resumable or rewatched episodes, a year back", async () => {
      jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-06-01T00:00:00.000Z"));
      serve({ "/Shows/NextUp": { Items: [{ Id: "e2" }] } });

      expect(await fetchNextUpItems()).toEqual([{ Id: "e2" }]);

      const url = requests()[0];
      expect(url.searchParams.get("userId")).toBe("test-user-id");
      expect(url.searchParams.get("Limit")).toBe("24");
      expect(url.searchParams.get("EnableResumable")).toBe("false");
      expect(url.searchParams.get("EnableRewatching")).toBe("false");
      expect(url.searchParams.get("NextUpDateCutoff")).toBe("2025-06-01T00:00:00.000Z");
    });

    it("returns null on failure", async () => {
      serve({});

      expect(await fetchNextUpItems()).toBeNull();
    });
  });

  describe("fetchActiveRecordings", () => {
    it("asks for the recordings in progress", async () => {
      serve({ "/LiveTv/Recordings": { Items: [{ Id: "r1" }] } });

      expect(await fetchActiveRecordings()).toEqual([{ Id: "r1" }]);

      const url = requests()[0];
      expect(url.searchParams.get("isInProgress")).toBe("true");
      expect(url.searchParams.get("limit")).toBe("12");
      expect(url.searchParams.get("userId")).toBe("test-user-id");
    });

    it("returns null on failure", async () => {
      (global.fetch as jest.Mock).mockRejectedValue(new Error("Network request failed"));

      expect(await fetchActiveRecordings()).toBeNull();
    });
  });
});
