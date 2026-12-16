import { DEFAULT_HOME_SECTIONS, FAVORITE_GROUPS, homeRows, type HomeSection, parseHomeSections, rowGate, rowKey } from "@/utils/homeRows";

const VIEWS = [
  { Id: "movies", Name: "Movies", CollectionType: "movies" },
  { Id: "shows", Name: "Shows", CollectionType: "tvshows" },
  { Id: "lists", Name: "Playlists", CollectionType: "playlists" },
  { Id: "mixed", Name: "Mixed" },
];
const LIVE = { Id: "live", Name: "Live TV", CollectionType: "livetv" };

function jellyfin(sections: readonly HomeSection[], overrides: Partial<Parameters<typeof homeRows>[0]> = {}) {
  return homeRows({ layout: "jellyfin", favorites: "hidden", sections, views: VIEWS, latestExcludes: [], ...overrides }).map(rowKey);
}

describe("parseHomeSections", () => {
  it("gives the default order when the account saved nothing", () => {
    expect(parseHomeSections(undefined)).toEqual(DEFAULT_HOME_SECTIONS);
    expect(parseHomeSections({})).toEqual(DEFAULT_HOME_SECTIONS);
  });

  it("takes a saved slot and leaves the unsaved slots on their defaults", () => {
    const sections = parseHomeSections({ homesection0: "nextup", homesection1: "None", homesection6: null });
    expect(sections[0]).toBe("nextup");
    expect(sections[1]).toBe("none");
    expect(sections.slice(2)).toEqual(DEFAULT_HOME_SECTIONS.slice(2));
  });

  it("draws nothing for an unknown value and the library tiles for folders", () => {
    const sections = parseHomeSections({ homesection1: "folders", homesection2: "somethingnew" });
    expect(sections[1]).toBe("smalllibrarytiles");
    expect(sections[2]).toBe("none");
  });
});

describe("favorites markers", () => {
  it("reads every marker from the saved slots", () => {
    const markers = ["favorites", ...FAVORITE_GROUPS.map((group) => group.section)];
    const saved = Object.fromEntries(markers.map((marker, slot) => [`homesection${slot}`, marker]));
    expect(parseHomeSections(saved).slice(0, markers.length)).toEqual(markers);
  });

  it("draws each marked kind at its slot and the rest at the bottom", () => {
    const unmarked = ["episodes", "videos", "collections", "albums", "songs", "channels"].map((id) => `favorites:${id}`);
    expect(jellyfin(["smalllibrarytiles", "favoriteseries", "resume", "favoritemovies", "nextup"], { favorites: "byType" })).toEqual([
      "libraries",
      "favorites:shows",
      "continue",
      "favorites:movies",
      "nextUp",
      ...unmarked,
    ]);
  });

  it("draws the kinds without a marker at the favorites slot, also when a marked kind comes later", () => {
    const rest = FAVORITE_GROUPS.filter((group) => group.id !== "movies").map((group) => `favorites:${group.id}`);
    expect(jellyfin(["smalllibrarytiles", "favorites", "resume", "favoritemovies"], { favorites: "byType" })).toEqual(["libraries", ...rest, "continue", "favorites:movies"]);
  });

  it("draws the single favorites row once, at the first marker of any kind", () => {
    expect(jellyfin(["smalllibrarytiles", "favoritemovies", "resume", "favorites"], { favorites: "together" })).toEqual(["libraries", "favorites:all", "continue"]);
  });

  it("draws no favorites at a marker when they are hidden", () => {
    expect(jellyfin(["smalllibrarytiles", "favorites", "favoritemovies", "resume"])).toEqual(["libraries", "continue"]);
  });
});

describe("homeRows in the Tomo layout", () => {
  const tomo = (favorites: "together" | "byType" | "hidden") => homeRows({ layout: "tomo", favorites, sections: [], views: VIEWS, latestExcludes: [] });

  it("draws Libraries, Continue with next-up, Favorites and New", () => {
    expect(tomo("together")).toEqual([{ kind: "libraries" }, { kind: "continue", mediaTypes: "Video,Audio", nextUp: true }, { kind: "favorites" }, { kind: "latest" }]);
  });

  it("draws a favorites row per kind between Continue and New", () => {
    expect(tomo("byType").map(rowKey)).toEqual(["libraries", "continue", ...FAVORITE_GROUPS.map((group) => `favorites:${group.id}`), "latest:all"]);
  });

  it("draws no favorites row when they are hidden", () => {
    expect(tomo("hidden").map(rowKey)).toEqual(["libraries", "continue", "latest:all"]);
  });
});

describe("homeRows in the Jellyfin layout", () => {
  it("follows the account's order, with a latest row per library", () => {
    expect(jellyfin(["nextup", "smalllibrarytiles", "resume", "latestmedia"])).toEqual(["nextUp", "libraries", "continue", "latest:movies", "latest:shows", "latest:mixed"]);
  });

  it("draws the video resume row without Tomo's next-up cards", () => {
    expect(homeRows({ layout: "jellyfin", favorites: "hidden", sections: ["smalllibrarytiles", "resume"], views: VIEWS, latestExcludes: [] })[1]).toEqual({
      kind: "continue",
      mediaTypes: "Video",
      nextUp: false,
    });
  });

  it("leaves out the latest row of a library the account excluded", () => {
    expect(jellyfin(["smalllibrarytiles", "latestmedia"], { latestExcludes: ["shows"] })).toEqual(["libraries", "latest:movies", "latest:mixed"]);
  });

  it("draws the Live TV rows only when the account has Live TV", () => {
    expect(jellyfin(["smalllibrarytiles", "livetv", "activerecordings"])).toEqual(["libraries"]);
    expect(jellyfin(["smalllibrarytiles", "livetv", "activerecordings"], { views: [...VIEWS, LIVE] })).toEqual(["libraries", "onNow", "activeRecordings"]);
  });

  it("puts Libraries on top when the account lists no library section", () => {
    expect(jellyfin(["resume", "nextup"])).toEqual(["libraries", "continue", "nextUp"]);
  });

  it("draws a section listed twice once, and library buttons as the Libraries row", () => {
    expect(jellyfin(["resume", "librarybuttons", "smalllibrarytiles", "resume", "none"])).toEqual(["continue", "libraries"]);
  });

  it("draws the favorites rows after the account's rows", () => {
    expect(jellyfin(["smalllibrarytiles", "nextup"], { favorites: "together" })).toEqual(["libraries", "nextUp", "favorites:all"]);
  });
});

describe("rowGate", () => {
  const keys = ["a", "b", "c"];

  it("gives the launch focus to the top row and draws it at once", () => {
    expect(rowGate(keys, {}, false)[0]).toEqual({ revealed: true, claims: true });
  });

  it("holds a row back while the row above it has not answered", () => {
    expect(rowGate(keys, {}, false)[1]).toEqual({ revealed: false, claims: false });
  });

  it("passes the launch focus down past rows that answered empty", () => {
    const gates = rowGate(keys, { a: false, b: false }, false);
    expect(gates[2]).toEqual({ revealed: true, claims: true });
  });

  it("draws every row under a row with cards, none of them taking the focus", () => {
    const gates = rowGate(keys, { a: true }, false);
    expect(gates[1]).toEqual({ revealed: true, claims: false });
    expect(gates[2]).toEqual({ revealed: true, claims: false });
  });

  it("counts a row that never answered as empty once the wait is over", () => {
    expect(rowGate(keys, { c: true }, false)[2]).toEqual({ revealed: false, claims: false });
    expect(rowGate(keys, { c: true }, true)[2]).toEqual({ revealed: true, claims: true });
  });

  it("takes the launch focus off a row that answered empty", () => {
    expect(rowGate(keys, { a: false }, false).map((gate) => gate.claims)).toEqual([false, true, false]);
  });
});
