import type { HomeFavorites, HomeLayout } from "@/services/uiPreferences";

/** `section` is the `homesectionN` value a server places the kind's row with: documented to server authors, never renamed. */
export const FAVORITE_GROUPS = [
  { id: "movies", section: "favoritemovies", types: ["Movie"] },
  { id: "shows", section: "favoriteseries", types: ["Series"] },
  { id: "episodes", section: "favoriteepisodes", types: ["Episode"] },
  { id: "videos", section: "favoritevideos", types: ["Video", "MusicVideo", "Trailer"] },
  { id: "collections", section: "favoritecollections", types: ["BoxSet"] },
  { id: "albums", section: "favoritealbums", types: ["MusicAlbum"] },
  { id: "songs", section: "favoritesongs", types: ["Audio", "AudioBook"] },
  { id: "channels", section: "favoritechannels", types: ["TvChannel"] },
] as const;
export type FavoriteGroupId = (typeof FAVORITE_GROUPS)[number]["id"];

const JELLYFIN_SECTIONS = ["smalllibrarytiles", "librarybuttons", "activerecordings", "resume", "resumeaudio", "resumebook", "latestmedia", "nextup", "livetv", "none"] as const;
type FavoriteSection = "favorites" | (typeof FAVORITE_GROUPS)[number]["section"];
export type HomeSection = (typeof JELLYFIN_SECTIONS)[number] | FavoriteSection;
const FAVORITE_SECTIONS: readonly HomeSection[] = ["favorites", ...FAVORITE_GROUPS.map((group) => group.section)];
export const HOME_SECTIONS: readonly HomeSection[] = [...JELLYFIN_SECTIONS, ...FAVORITE_SECTIONS];

/** The order an account that saved nothing gets, slot by slot. */
export const DEFAULT_HOME_SECTIONS: readonly HomeSection[] = ["smalllibrarytiles", "resume", "resumeaudio", "resumebook", "livetv", "nextup", "latestmedia", "none", "none", "none"];

/** The ten slots of `homesection0..9`: an unsaved slot takes its default, an unknown value draws nothing. */
export function parseHomeSections(customPrefs: Record<string, string | null> | null | undefined): HomeSection[] {
  return DEFAULT_HOME_SECTIONS.map((fallback, slot) => {
    const raw = customPrefs?.[`homesection${slot}`];
    if (typeof raw !== "string" || raw === "") return fallback;
    const value = raw.toLowerCase();
    if (value === "folders") return DEFAULT_HOME_SECTIONS[0];
    return HOME_SECTIONS.includes(value as HomeSection) ? (value as HomeSection) : "none";
  });
}

type FavoritesRow = { kind: "favorites"; group?: FavoriteGroupId };

export type HomeRow =
  | { kind: "libraries" }
  | { kind: "continue"; mediaTypes: string; nextUp: boolean }
  | { kind: "resumeAudio" }
  | { kind: "resumeBook" }
  | { kind: "nextUp" }
  | { kind: "onNow" }
  | { kind: "activeRecordings" }
  | { kind: "latest"; viewId?: string; viewName?: string }
  | FavoritesRow;

export interface HomeView {
  Id: string;
  Name?: string;
  CollectionType?: string;
}

const NO_LATEST_ROW = new Set(["playlists", "livetv", "boxsets", "channels", "folders"]);

export interface HomeRowsInput {
  layout: HomeLayout;
  favorites: HomeFavorites;
  sections: readonly HomeSection[];
  views: readonly HomeView[];
  latestExcludes: readonly string[];
}

/** The section a favorites row is drawn at: its kind's own marker, else `favorites`; the single row takes the first marker of any kind. */
function favoritesSection(row: FavoritesRow, sections: readonly HomeSection[]): HomeSection {
  const marker = row.group ? FAVORITE_GROUPS.find((group) => group.id === row.group)?.section : sections.find((section) => FAVORITE_SECTIONS.includes(section));
  return marker && sections.includes(marker) ? marker : "favorites";
}

/** The home page's rows, top to bottom. */
export function homeRows({ layout, favorites, sections, views, latestExcludes }: HomeRowsInput): HomeRow[] {
  const favoriteRows: FavoritesRow[] = favorites === "hidden" ? [] : favorites === "byType" ? FAVORITE_GROUPS.map((group) => ({ kind: "favorites", group: group.id })) : [{ kind: "favorites" }];
  if (layout === "tomo") return [{ kind: "libraries" }, { kind: "continue", mediaTypes: "Video,Audio", nextUp: true }, ...favoriteRows, { kind: "latest" }];

  const liveTv = views.some((view) => view.CollectionType === "livetv");
  const rows: HomeRow[] = [];
  const drawn = new Set<HomeSection>();
  for (const listed of sections) {
    const section = listed === "librarybuttons" ? "smalllibrarytiles" : listed;
    if (section === "none" || drawn.has(section)) continue;
    drawn.add(section);
    if (section === "smalllibrarytiles") rows.push({ kind: "libraries" });
    else if (section === "resume") rows.push({ kind: "continue", mediaTypes: "Video", nextUp: false });
    else if (section === "resumeaudio") rows.push({ kind: "resumeAudio" });
    else if (section === "resumebook") rows.push({ kind: "resumeBook" });
    else if (section === "nextup") rows.push({ kind: "nextUp" });
    else if (section === "livetv" && liveTv) rows.push({ kind: "onNow" });
    else if (section === "activerecordings" && liveTv) rows.push({ kind: "activeRecordings" });
    else if (section === "latestmedia") {
      for (const view of views) {
        if (latestExcludes.includes(view.Id) || (view.CollectionType && NO_LATEST_ROW.has(view.CollectionType))) continue;
        rows.push({ kind: "latest", viewId: view.Id, viewName: view.Name ?? "" });
      }
    } else rows.push(...favoriteRows.filter((row) => favoritesSection(row, sections) === section));
  }
  // Tomo has no other way into a library.
  if (!drawn.has("smalllibrarytiles")) rows.unshift({ kind: "libraries" });
  return sections.some((section) => FAVORITE_SECTIONS.includes(section)) ? rows : [...rows, ...favoriteRows];
}

export function rowKey(row: HomeRow): string {
  if (row.kind === "latest") return `latest:${row.viewId ?? "all"}`;
  if (row.kind === "favorites") return `favorites:${row.group ?? "all"}`;
  return row.kind;
}

export interface RowGate {
  /** The row may draw its cards. */
  revealed: boolean;
  /** The row's first card takes the launch focus. */
  claims: boolean;
}

/**
 * `settled[key]`: true once the row answered with cards, false with none, absent before its first
 * answer. A row waits only while no row above it holds cards and one above has yet to answer, and
 * claims when every row above answered empty and it did not. `waitOver` counts a row still silent as empty.
 */
export function rowGate(keys: readonly string[], settled: Readonly<Record<string, boolean | undefined>>, waitOver: boolean): RowGate[] {
  let aboveDrawn = false;
  let aboveSilent = false;
  let aboveAllEmpty = true;
  return keys.map((key) => {
    const state = settled[key] ?? (waitOver ? false : undefined);
    const gate = { revealed: aboveDrawn || !aboveSilent, claims: aboveAllEmpty && state !== false };
    if (state === true) aboveDrawn = true;
    if (state === undefined) aboveSilent = true;
    if (state !== false) aboveAllEmpty = false;
    return gate;
  });
}
