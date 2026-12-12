/** The library's pictures for the background picker: what the server is asked for, each picture listed once, and its JPEG address. */
import { fetchLibraryPictures, getItemImageUrl, picturesOf, refreshConfig } from "../jellyfinApi";

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/services/libraryManager", () => ({
  libraryManager: { clearCache: jest.fn() },
}));

describe("library pictures", () => {
  const mockSecureStore = require("expo-secure-store");

  beforeEach(async () => {
    global.fetch = jest.fn();
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ Items: [{ Id: "m1", Name: "Film", Type: "Movie", ImageTags: { Primary: "p1" } }], TotalRecordCount: 412 }),
    });
    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const config: Record<string, string> = {
        jellyfin_server_url: "http://192.168.1.100:8096",
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
      };
      return Promise.resolve(config[key] || null);
    });
    await refreshConfig();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("asks for a page of the whole library's items that carry a poster, fanart or thumb", async () => {
    const page = await fetchLibraryPictures({ startIndex: 200, limit: 200 });

    expect(page.items.map((item) => item.Id)).toEqual(["m1"]);
    expect(page.total).toBe(412);
    const url = new URL((global.fetch as jest.Mock).mock.calls[0][0]);
    expect(url.pathname).toBe("/Items");
    expect(url.searchParams.get("userId")).toBe("test-user-id");
    expect(url.searchParams.get("Recursive")).toBe("true");
    expect(url.searchParams.get("ImageTypes")).toBe("Primary,Backdrop,Thumb");
    expect(url.searchParams.get("EnableImageTypes")).toBe("Primary,Backdrop,Thumb");
    expect(url.searchParams.get("SortBy")).toBe("SeriesSortName,SortName");
    expect(url.searchParams.get("StartIndex")).toBe("200");
    expect(url.searchParams.get("Limit")).toBe("200");
  });

  it("leaves channel logos and track covers out of the item types it asks for", async () => {
    await fetchLibraryPictures();

    const types = new URL((global.fetch as jest.Mock).mock.calls[0][0]).searchParams.get("IncludeItemTypes")?.split(",") ?? [];
    expect(types).toEqual(expect.arrayContaining(["Photo", "Movie", "Series", "Season", "Episode", "MusicAlbum", "Folder"]));
    expect(types).not.toContain("TvChannel");
    expect(types).not.toContain("Audio");
  });

  it("lists an item's poster, then each fanart, then its thumb", () => {
    const item = { Id: "m1", Name: "Film", ImageTags: { Primary: "p1", Thumb: "t1", Logo: "l1" }, BackdropImageTags: ["b1", "b2"] };

    expect(picturesOf([item], new Set())).toEqual([
      { itemId: "m1", type: "Primary", index: 0, tag: "p1", name: "Film" },
      { itemId: "m1", type: "Backdrop", index: 0, tag: "b1", name: "Film" },
      { itemId: "m1", type: "Backdrop", index: 1, tag: "b2", name: "Film" },
      { itemId: "m1", type: "Thumb", index: 0, tag: "t1", name: "Film" },
    ]);
  });

  it("lists a picture two items share only once, across pages too", () => {
    const seen = new Set<string>();
    const first = picturesOf(
      [
        { Id: "m1", Name: "Film", ImageTags: { Primary: "p1" }, BackdropImageTags: ["shared"] },
        { Id: "m2", Name: "Sequel", ImageTags: { Primary: "p2" }, BackdropImageTags: ["shared"] },
      ],
      seen,
    );
    const second = picturesOf(
      [
        { Id: "m3", Name: "Third", ImageTags: { Primary: "p1" } },
        { Id: "m4", Name: "No art" },
      ],
      seen,
    );

    expect(first.map((picture) => `${picture.itemId}:${picture.tag}`)).toEqual(["m1:p1", "m1:shared", "m2:p2"]);
    expect(second).toEqual([]);
  });

  it("addresses one picture by its type, index and tag, as a JPEG no wider than asked", () => {
    const url = new URL(getItemImageUrl("m1", "Backdrop", 1, "b2", 2796));

    expect(url.pathname).toBe("/Items/m1/Images/Backdrop/1");
    expect(url.searchParams.get("maxWidth")).toBe("2796");
    expect(url.searchParams.get("format")).toBe("Jpg");
    expect(url.searchParams.get("tag")).toBe("b2");
    expect(url.searchParams.get("ApiKey")).toBe("test-api-key");
  });
});
