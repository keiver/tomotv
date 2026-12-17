/** Home against a simulated server that lays out its own sections (issue 123): real requests, sections, rows, cards and device copy, with only the card drawing stubbed. */
import { HomeShelves } from "@/components/home-shelves";
import { resetHomeSnapshot } from "@/services/homeSnapshot";
import { fetchUserViews, refreshConfig, setVideoFavorite } from "@/services/jellyfinApi";
import { clearRequestCache } from "@/services/requestCache";
import { DEFAULT_UI_PREFERENCES, updateUiPreferences } from "@/services/uiPreferences";
import type { JellyfinItem } from "@/types/jellyfin";
import React, { useEffect, useState } from "react";
import TestRenderer, { act } from "react-test-renderer";

let mockFocused = true;
const mockFocusListeners = new Set<() => void>();

jest.mock("react-native/Libraries/Utilities/useWindowDimensions", () => ({ __esModule: true, default: () => ({ width: 1920, height: 9000, scale: 1, fontScale: 1 }) }));
jest.mock("expo-router", () => {
  const react = jest.requireActual<typeof import("react")>("react");
  const useIsFocused = () =>
    react.useSyncExternalStore(
      (listener: () => void) => {
        mockFocusListeners.add(listener);
        return () => mockFocusListeners.delete(listener);
      },
      () => mockFocused,
    );
  const useFocusEffect = (effect: () => void | (() => void)) => {
    const focused = useIsFocused();
    react.useEffect(() => (focused ? effect() : undefined), [focused, effect]);
  };
  return { useRouter: () => ({ push: jest.fn(), navigate: jest.fn() }), useIsFocused, useFocusEffect };
});
jest.mock("expo-file-system", () => {
  const store = new Map<string, string>();
  return {
    __store: store,
    Paths: { document: "documents", cache: "caches" },
    File: class {
      private readonly key: string;
      constructor(dir: string, name: string) {
        this.key = `${dir}/${name}`;
      }
      get exists() {
        return store.has(this.key);
      }
      textSync() {
        return store.get(this.key) ?? "";
      }
      delete() {
        store.delete(this.key);
      }
      create() {
        store.set(this.key, "");
      }
      writeSync(text: string) {
        store.set(this.key, text);
      }
    },
  };
});
jest.mock("@/hooks/useMiniPlayerInset", () => ({ useMiniPlayerInset: () => 0, miniPlayerPadding: (own: number) => own }));
jest.mock("@/hooks/useItemLongPress", () => ({ useItemLongPress: () => jest.fn() }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => jest.fn() }));
jest.mock("@/hooks/useRecordingStatus", () => ({ useIsRecording: () => false }));
jest.mock("@/services/connectionRecovery", () => ({ getRecoveryStatus: () => "idle", subscribeRecoveryStatus: () => () => {}, attemptConnectionRecovery: jest.fn() }));
jest.mock("@/services/topShelfFrames", () => ({ syncShelfFrames: jest.fn() }));
jest.mock("@/services/downloads/manifest", () => ({ manifestEntries: () => [] }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/card-zoom-pinch", () => ({ CardZoomPinch: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/components/media-shelf", () => ({
  useShortestShelfHeight: () => 300,
  MediaShelf: ({ data, renderItem }: { title: string; data: { Id: string }[]; renderItem: (item: unknown, index: number, height: number) => React.ReactNode }) => (
    <>{data.map((item, index) => renderItem(item, index, 200))}</>
  ),
}));
jest.mock("@/components/folder-grid-item", () => ({ FolderGridItem: () => null }));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));

const { MediaShelf } = jest.requireMock("@/components/media-shelf") as { MediaShelf: React.ComponentType<{ title: string; data: (JellyfinItem & { video?: JellyfinItem })[] }> };
const { FolderGridItem } = jest.requireMock("@/components/folder-grid-item") as { FolderGridItem: React.ComponentType<{ hasTVPreferredFocus?: boolean }> };
const { VideoGridItem } = jest.requireMock("@/components/video-grid-item") as { VideoGridItem: React.ComponentType<{ hasTVPreferredFocus?: boolean }> };
const mockFiles = (jest.requireMock("expo-file-system") as { __store: Map<string, string> }).__store;
const secureStore = jest.requireMock("expo-secure-store") as { getItemAsync: jest.Mock };

const SERVER = "http://iptv-browser.test:8096";
const VIEWS = [
  { Id: "trending-movies", Name: "🔥 Trending movies", Type: "CollectionFolder", CollectionType: "movies" },
  { Id: "trending-series", Name: "🔥 Trending series", Type: "CollectionFolder", CollectionType: "tvshows" },
  { Id: "added-movies", Name: "Recently added movies", Type: "CollectionFolder", CollectionType: "movies" },
  { Id: "added-series", Name: "Recently added series", Type: "CollectionFolder", CollectionType: "tvshows" },
];
const LIVE_VIEW = { Id: "live", Name: "Live TV", Type: "CollectionFolder", CollectionType: "livetv" };
const LIBRARY_NAMES = VIEWS.map((view) => view.Name);
const NEW_IN_LIBRARIES = LIBRARY_NAMES.map((name) => `New in ${name}`);
const MARKED_TITLES: Record<string, string> = {
  favoritemovies: "Favorite Movies",
  favoriteseries: "Favorite Shows",
  favoriteepisodes: "Favorite Episodes",
  favoritevideos: "Favorite Videos",
  favoritecollections: "Favorite Collections",
  favoritealbums: "Favorite Albums",
  favoritesongs: "Favorite Songs",
  favoritechannels: "Favorite Channels",
};
const FAVORITE_ROWS = Object.values(MARKED_TITLES);
const ONE_OF_EACH = [
  { Id: "f-movie", Type: "Movie" },
  { Id: "f-series", Type: "Series" },
  { Id: "f-episode", Type: "Episode" },
  { Id: "f-video", Type: "MusicVideo" },
  { Id: "f-collection", Type: "BoxSet" },
  { Id: "f-album", Type: "MusicAlbum" },
  { Id: "f-song", Type: "Audio" },
  { Id: "f-channel", Type: "TvChannel" },
];

const server = {
  sections: {} as Record<string, unknown>,
  views: VIEWS as object[],
  favorites: ONE_OF_EACH as { Id: string; Type: string }[],
  resume: [{ Id: "r-movie", Type: "Movie", UserData: { PlayedPercentage: 40 } }] as object[],
  excludes: [] as string[],
  fails: (_url: URL): boolean => false,
  requests: [] as URL[],
};
/** Slots `homesection0..9` in order; a short list is padded with `none`. */
const slots = (...sections: string[]) => Object.fromEntries(Array.from({ length: 10 }, (_, slot) => [`homesection${slot}`, sections[slot] ?? "none"]));

function answer(url: URL, method: string): unknown {
  const query = url.searchParams;
  if (url.pathname === "/UserViews") return { Items: server.views };
  if (url.pathname === "/Users/Me") return { Configuration: { LatestItemsExcludes: server.excludes } };
  if (url.pathname === "/DisplayPreferences/usersettings") return { CustomPrefs: query.get("client") === "emby" ? server.sections : {} };
  if (url.pathname === "/UserItems/Resume") return { Items: query.get("MediaTypes") === "Video" ? server.resume : [] };
  if (url.pathname === "/Shows/NextUp") return { Items: [{ Id: "n-episode", Type: "Episode" }] };
  if (url.pathname === "/Items/Latest") return [{ Id: `new-${query.get("ParentId")}`, Type: "Movie" }];
  if (url.pathname === "/LiveTv/Channels") return { Items: [{ Id: "ch-1", Type: "TvChannel", Name: "One" }], TotalRecordCount: 1 };
  if (url.pathname === "/LiveTv/Recordings") return { Items: [] };
  if (url.pathname === "/Items" && query.get("Filters") === "IsFavorite") {
    const types = query.get("IncludeItemTypes")?.split(",") ?? [];
    return { Items: server.favorites.filter((item) => types.includes(item.Type)) };
  }
  if (url.pathname === "/Items" && query.get("Filters") === "IsPlayed") return { Items: [] };
  const favorite = /^\/UserFavoriteItems\/(.+)$/.exec(url.pathname);
  if (favorite && method === "DELETE") {
    server.favorites = server.favorites.filter((item) => item.Id !== favorite[1]);
    return { IsFavorite: false };
  }
  return undefined;
}

const unanswered: string[] = [];
async function serverFetch(input: string, init?: RequestInit) {
  const url = new URL(input);
  server.requests.push(url);
  if (server.fails(url)) return { ok: false, status: 500, statusText: "Server Error", headers: new Headers(), json: async () => ({}) };
  const body = answer(url, init?.method ?? "GET");
  if (body === undefined) {
    unanswered.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return { ok: false, status: 404, statusText: "Not Found", headers: new Headers(), json: async () => ({}) };
  }
  return { ok: true, status: 200, headers: new Headers(), json: async () => JSON.parse(JSON.stringify(body)), text: async () => JSON.stringify(body) };
}

function Home() {
  const [state, setState] = useState<{ views: JellyfinItem[]; isLoading: boolean; error: string | null }>({ views: [], isLoading: true, error: null });
  useEffect(() => {
    fetchUserViews().then(
      ({ items }) => setState({ views: items, isLoading: false, error: null }),
      (error: Error) => setState({ views: [], isLoading: false, error: error.message }),
    );
  }, []);
  return <HomeShelves libraries={state.views} isLoading={state.isLoading} error={state.error} onRetry={jest.fn()} onLibraryPress={jest.fn()} />;
}

let tree: TestRenderer.ReactTestRenderer | null = null;
const settle = () => act(async () => void (await jest.advanceTimersByTimeAsync(100)));
async function openHome() {
  await act(async () => {
    tree = TestRenderer.create(<Home />);
  });
  await settle();
}
function closeHome() {
  act(() => tree?.unmount());
  tree = null;
}
async function focusHome(focused: boolean) {
  await act(async () => {
    mockFocused = focused;
    mockFocusListeners.forEach((listener) => listener());
  });
  await settle();
}
const shelves = () => tree!.root.findAllByType(MediaShelf).filter((shelf) => shelf.props.data.length > 0);
const titles = () => shelves().map((shelf) => shelf.props.title);
const cards = (title: string) =>
  shelves()
    .find((shelf) => shelf.props.title === title)
    ?.props.data.map((card: JellyfinItem & { video?: JellyfinItem }) => card.video?.Id ?? card.Id);
const focusClaims = () =>
  shelves()
    .filter((shelf) => [...shelf.findAllByType(FolderGridItem), ...shelf.findAllByType(VideoGridItem)].some((card) => card.props.hasTVPreferredFocus))
    .map((shelf) => shelf.props.title);

beforeEach(async () => {
  jest.useFakeTimers();
  mockFocused = true;
  mockFiles.clear();
  resetHomeSnapshot();
  unanswered.length = 0;
  Object.assign(server, {
    sections: slots("smalllibrarytiles", "resume", "latestmedia"),
    views: VIEWS,
    favorites: ONE_OF_EACH,
    resume: [{ Id: "r-movie", Type: "Movie", UserData: { PlayedPercentage: 40 } }],
    excludes: [],
    fails: () => false,
    requests: [],
  });
  global.fetch = jest.fn(serverFetch) as never;
  const stored: Record<string, string> = { jellyfin_server_url: SERVER, jellyfin_api_key: "key", jellyfin_user_id: "viewer", jellyfin_device_id: "device" };
  secureStore.getItemAsync.mockImplementation(async (key: string) => stored[key] ?? null);
  await refreshConfig();
  const { homeLayout, homeFavorites, homeNewInTitles } = DEFAULT_UI_PREFERENCES;
  updateUiPreferences({ homeLayout, homeFavorites, homeNewInTitles });
});
afterEach(() => {
  closeHome();
  resetHomeSnapshot();
  jest.useRealTimers();
  expect(unanswered).toEqual([]);
});

describe("the layout from the issue", () => {
  beforeEach(() => {
    server.favorites = ONE_OF_EACH.filter((item) => ["Movie", "Series", "TvChannel"].includes(item.Type));
    server.sections = slots("smalllibrarytiles", "resume", "favoritemovies", "latestmedia", "favoriteseries");
  });

  it("draws every row in the server's order, and not the favorites it did not send", async () => {
    await openHome();
    expect(titles()).toEqual(["Libraries", "Continue", "Favorite Movies", ...NEW_IN_LIBRARIES, "Favorite Shows"]);
    expect(cards("Favorite Movies")).toEqual(["f-movie"]);
    expect(cards("Favorite Shows")).toEqual(["f-series"]);
    expect(cards("New in 🔥 Trending movies")).toEqual(["new-trending-movies"]);
  });

  it("titles the libraries' rows with their names alone once the prefix is off, with no new request", async () => {
    await openHome();
    const asked = server.requests.length;
    act(() => updateUiPreferences({ homeNewInTitles: false }));
    expect(titles()).toEqual(["Libraries", "Continue", "Favorite Movies", ...LIBRARY_NAMES, "Favorite Shows"]);
    expect(server.requests).toHaveLength(asked);
  });

  it("follows the viewer's favorites choice as it changes", async () => {
    await openHome();
    act(() => updateUiPreferences({ homeFavorites: "together" }));
    await settle();
    expect(titles()).toEqual(["Libraries", "Continue", "Favorites", ...NEW_IN_LIBRARIES]);
    expect(cards("Favorites")).toEqual(["f-movie", "f-series", "f-channel"]);

    act(() => updateUiPreferences({ homeFavorites: "hidden" }));
    await settle();
    expect(titles()).toEqual(["Libraries", "Continue", ...NEW_IN_LIBRARIES]);

    act(() => updateUiPreferences({ homeFavorites: "byType" }));
    await settle();
    expect(titles()).toEqual(["Libraries", "Continue", "Favorite Movies", ...NEW_IN_LIBRARIES, "Favorite Shows"]);
  });

  it("asks for no favorites the server did not send", async () => {
    await openHome();
    const asked = server.requests.filter((url) => url.searchParams.get("Filters") === "IsFavorite").map((url) => url.searchParams.get("IncludeItemTypes"));
    expect(asked).toEqual(["Movie", "Series"]);
  });

  it("asks for no favorites while they are hidden", async () => {
    updateUiPreferences({ homeFavorites: "hidden" });
    await openHome();
    expect(server.requests.filter((url) => url.searchParams.get("Filters") === "IsFavorite")).toEqual([]);
  });

  it("leaves the Minimal Home alone and never asks it for sections", async () => {
    updateUiPreferences({ homeLayout: "tomo", homeFavorites: "together" });
    server.resume = [];
    await openHome();
    expect(titles()).toEqual(["Libraries", "Favorites", "New"]);
    expect(server.requests.some((url) => url.pathname.startsWith("/DisplayPreferences"))).toBe(false);
  });
});

describe("the markers", () => {
  it.each(Object.entries(MARKED_TITLES))("%s draws %s at its slot and no other kind", async (marker, title) => {
    server.sections = slots("smalllibrarytiles", "resume", marker, "nextup");
    await openHome();
    expect(titles()).toEqual(["Libraries", "Continue", title, "Next Up"]);
  });

  it("draws every kind at favorites, or all but the ones placed on their own", async () => {
    server.sections = slots("smalllibrarytiles", "favorites", "resume");
    await openHome();
    expect(titles()).toEqual(["Libraries", ...FAVORITE_ROWS, "Continue"]);
    closeHome();

    clearRequestCache();
    server.sections = slots("smalllibrarytiles", "favoritechannels", "favorites", "resume", "favoritemovies");
    await openHome();
    expect(titles()).toEqual(["Libraries", "Favorite Channels", ...FAVORITE_ROWS.filter((row) => !["Favorite Channels", "Favorite Movies"].includes(row)), "Continue", "Favorite Movies"]);
  });

  it("draws a marker sent twice once, in any letter case, and skips one it does not know", async () => {
    server.sections = slots("smalllibrarytiles", "FavoriteMovies", "favoritegames", "resume", "favoritemovies", "Favorites", "favorites");
    await openHome();
    expect(titles()).toEqual(["Libraries", "Favorite Movies", "Continue", ...FAVORITE_ROWS.slice(1)]);
  });

  it("draws a page of markers only, under the Libraries row", async () => {
    server.sections = slots("favorites", ...Object.keys(MARKED_TITLES).reverse());
    await openHome();
    expect(titles()).toEqual(["Libraries", ...FAVORITE_ROWS.slice().reverse()]);
  });

  it("leaves no row behind for a marked kind with no favorites", async () => {
    server.favorites = [{ Id: "f-series", Type: "Series" }];
    server.sections = slots("smalllibrarytiles", "favoritemovies", "favoriteseries", "resume");
    await openHome();
    expect(titles()).toEqual(["Libraries", "Favorite Shows", "Continue"]);
  });

  it("works beside Live TV sections and excluded libraries", async () => {
    server.views = [...VIEWS, LIVE_VIEW];
    server.excludes = ["trending-series", "added-movies", "added-series"];
    server.sections = slots("smalllibrarytiles", "livetv", "favoritechannels", "latestmedia", "favorites");
    await openHome();
    expect(titles()).toEqual(["Libraries", "On Now", "Favorite Channels", "New in 🔥 Trending movies", ...FAVORITE_ROWS.slice(0, -1)]);
  });

  it("gives the launch focus to a marked row on top, and to the next row with cards when it is empty", async () => {
    server.sections = slots("favoritemovies", "smalllibrarytiles", "resume");
    await openHome();
    expect(titles()).toEqual(["Favorite Movies", "Libraries", "Continue"]);
    expect(focusClaims()).toEqual(["Favorite Movies"]);
    closeHome();

    server.favorites = [];
    resetHomeSnapshot();
    await openHome();
    expect(titles()).toEqual(["Libraries", "Continue"]);
    expect(focusClaims()).toEqual(["Libraries"]);
  });
});

describe("a stock Jellyfin server", () => {
  it("draws its sections in its order with every favorites row at the bottom", async () => {
    server.sections = slots("nextup", "smalllibrarytiles", "latestmedia", "resume");
    await openHome();
    expect(titles()).toEqual(["Next Up", "Libraries", ...NEW_IN_LIBRARIES, "Continue", ...FAVORITE_ROWS]);
  });

  it("draws Jellyfin's default Home for an account that never set one", async () => {
    server.sections = {};
    await openHome();
    expect(titles()).toEqual(["Libraries", "Continue", "Next Up", ...NEW_IN_LIBRARIES, ...FAVORITE_ROWS]);
  });
});

describe("a server that changes or fails", () => {
  it("moves the rows, each still drawn once, when the server moves its markers", async () => {
    server.sections = slots("smalllibrarytiles", "favoritemovies", "resume", "favoriteseries");
    await openHome();
    await focusHome(false);
    server.sections = slots("smalllibrarytiles", "favoriteseries", "resume", "favorites", "nextup");
    clearRequestCache();
    await focusHome(true);
    expect(titles()).toEqual(["Libraries", "Favorite Shows", "Continue", ...FAVORITE_ROWS.filter((row) => row !== "Favorite Shows"), "Next Up"]);
  });

  it("drops a marked row when its last heart is removed, and the rows around it stay", async () => {
    server.sections = slots("smalllibrarytiles", "favoritemovies", "resume");
    await openHome();
    expect(titles()).toEqual(["Libraries", "Favorite Movies", "Continue"]);
    await act(async () => setVideoFavorite("f-movie", false));
    await settle();
    expect(titles()).toEqual(["Libraries", "Continue"]);
  });

  it("draws the default Home with favorites at the bottom when the sections cannot be read", async () => {
    server.fails = (url) => url.pathname.startsWith("/DisplayPreferences");
    await openHome();
    expect(titles()).toEqual(["Libraries", "Continue", "Next Up", ...NEW_IN_LIBRARIES, ...FAVORITE_ROWS]);
  });

  it("draws every other row when one kind of favorites cannot be read", async () => {
    server.sections = slots("smalllibrarytiles", "favoritemovies", "favoriteseries", "resume");
    server.fails = (url) => url.searchParams.get("IncludeItemTypes") === "Movie";
    await openHome();
    expect(titles()).toEqual(["Libraries", "Favorite Shows", "Continue"]);
  });

  it("keeps the marked places and their cards on a later launch that cannot reach the server", async () => {
    server.sections = slots("smalllibrarytiles", "favoriteseries", "latestmedia", "favoritemovies");
    await openHome();
    const before = titles();
    await act(async () => void (await jest.advanceTimersByTimeAsync(2500)));
    closeHome();

    resetHomeSnapshot();
    clearRequestCache();
    server.fails = (url) => url.pathname !== "/UserViews";
    await openHome();
    expect(titles()).toEqual(before);
    expect(before).toEqual(["Libraries", "Favorite Shows", ...NEW_IN_LIBRARIES, "Favorite Movies"]);
    expect(cards("Favorite Shows")).toEqual(["f-series"]);
  });
});
