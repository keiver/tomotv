/**
 * The viewer's choices for this device: one JSON document in the device's defaults, apart from any
 * server or account.
 */
import { GRID } from "@/constants/app";
import { type CardTheme, DEFAULT_CARD_THEME, parseCardTheme } from "@/services/cardTheme";
import { logger } from "@/utils/logger";
import { Settings } from "react-native";

export const UI_PREFERENCES_KEY = "app_ui_preferences";

/** What the server may be asked to transcode: every video above a quality, a slow link and unplayable files, unplayable files only, nothing. */
export type ServerTranscoding = "always" | "linkOrFile" | "fileOnly" | "never";
export const SERVER_TRANSCODING_LEVELS: readonly ServerTranscoding[] = ["always", "linkOrFile", "fileOnly", "never"];

/** The qualities Always converts down to, as indexes into QUALITY_PRESETS: 1080p, 720p, 480p. */
export type AlwaysQuality = 3 | 2 | 0;
export const ALWAYS_QUALITIES: readonly AlwaysQuality[] = [3, 2, 0];

export interface UiPreferences {
  version: 2;
  /** Cards the server left without a poster wear a keyframe the engine grabbed from the file. */
  devicePosters: boolean;
  /** Show a preview as the viewer moves along the video timeline. */
  scrubThumbnails: boolean;
  /** The server's own per-user permission caps every level (services/transcodePolicy.ts). */
  serverTranscoding: ServerTranscoding;
  /** The largest quality a video plays at while serverTranscoding is "always". */
  alwaysQuality: AlwaysQuality;
  /** A copy of the chosen theme, so the cards draw it from the first frame, offline, or after it was deleted elsewhere. */
  cardTheme: CardTheme;
  /** The canvas behind every screen: folder artwork over the light, the theme's tint on it, the clear light alone, or the viewer's picture. */
  background: BackgroundMode;
  /** The viewer's picture: its file name in the device's background folder. */
  customBackground: string | null;
  /** Where the server holds the viewer's picture; null for one that came from Photos. */
  customBackgroundSource: BackgroundSource | null;
  /** How strongly the viewer's picture is blurred: 0 is sharp. */
  customBackgroundBlur: BackgroundBlur;
  /** The music player follows a song's lyrics. */
  showLyrics: boolean;
  /** A song the server has no lyrics for is looked up on lrclib.net. */
  findLyrics: boolean;
  /** The device listens to a song to time its words, or to write lyrics for one that has none. */
  listenForLyrics: boolean;
  /** Lyrics found for a song are saved to the Jellyfin server, where the account may. */
  saveLyrics: boolean;
  /** A video with no subtitle in the wanted language is looked up outside the server too. */
  findSubtitles: boolean;
  /** Subtitles found for a video are saved to the Jellyfin server, where the account may. */
  saveSubtitles: boolean;
  /** Which of the server's Media Segments playback seeks past on its own. */
  autoSkip: AutoSkip;
  /** Every card's size as a share of its own, written by the Appearance stepper, a pinch or the Mac keys. */
  cardSize: number;
  /** Which marks cards wear in their picture's top left corner. */
  cardBadges: CardBadges;
  /** How a photo rests in the viewer: all of it, or scaled to cover the screen. */
  photoFit: PhotoFit;
  /** Home's rows: Tomo's own, or the sections and order the account set in Jellyfin. */
  homeLayout: HomeLayout;
  /** A library's row of new items is titled "New in" and the library's name; off, the name alone. */
  homeNewInTitles: boolean;
  /** Favorites on Home: one row, a row per kind, or none. */
  homeFavorites: HomeFavorites;
}

export type PhotoFit = "whole" | "fill";

export type HomeLayout = "tomo" | "jellyfin";
export const HOME_LAYOUTS: readonly HomeLayout[] = ["jellyfin", "tomo"];
export type HomeFavorites = "together" | "byType" | "hidden";
export const HOME_FAVORITES: readonly HomeFavorites[] = ["byType", "together", "hidden"];

export type BackgroundMode = "clear" | "accent" | "artwork" | "custom";
export const BACKGROUND_MODES: readonly BackgroundMode[] = ["artwork", "accent", "clear", "custom"];
const BACKGROUND_FILE_NAME = /^[\w-]+\.jpg$/;
export interface BackgroundSource {
  itemId: string;
  type: "Primary" | "Backdrop" | "Thumb";
  index: number;
  tag: string;
}
const BACKGROUND_SOURCE_TYPES: readonly BackgroundSource["type"][] = ["Primary", "Backdrop", "Thumb"];
const URL_SAFE = /^[\w-]+$/;
export type BackgroundBlur = 0 | 1 | 2 | 3;
export const BACKGROUND_BLURS: readonly BackgroundBlur[] = [0, 1, 2, 3];

export type AutoSkipKind = "intro" | "recap" | "preview" | "commercial";
export const AUTO_SKIP_KINDS: readonly AutoSkipKind[] = ["intro", "recap", "preview", "commercial"];
export type AutoSkip = Record<AutoSkipKind, boolean>;

/** A folder's item count, an episode or track number, and a channel or programme's mark (NOW, LIVE, REC, offline, a start time, a channel number). */
export type CardBadgeKind = "count" | "index" | "live";
export const CARD_BADGE_KINDS: readonly CardBadgeKind[] = ["count", "index", "live"];
export type CardBadges = Record<CardBadgeKind, boolean>;

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  version: 2,
  devicePosters: true,
  scrubThumbnails: true,
  serverTranscoding: "fileOnly",
  alwaysQuality: 3,
  cardTheme: DEFAULT_CARD_THEME,
  background: "artwork",
  customBackground: null,
  customBackgroundSource: null,
  customBackgroundBlur: 0,
  showLyrics: true,
  findLyrics: true,
  listenForLyrics: true,
  saveLyrics: true,
  findSubtitles: true,
  saveSubtitles: true,
  autoSkip: { intro: false, recap: false, preview: false, commercial: true },
  cardSize: 1,
  cardBadges: { count: true, index: true, live: true },
  photoFit: "whole",
  homeLayout: "jellyfin",
  homeNewInTitles: true,
  homeFavorites: "byType",
};

/** Before this document carried autoSkip, the commercial switch lived in the live TV preferences. */
const LIVE_TV_PREFERENCES_KEY = "app_live_tv_preferences";

let current: UiPreferences | null = null;
const listeners = new Set<() => void>();

function parseAutoSkip(raw: unknown, legacyCommercial: boolean | undefined): AutoSkip {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const parsed = { ...DEFAULT_UI_PREFERENCES.autoSkip };
  if (!source) {
    if (typeof legacyCommercial === "boolean") parsed.commercial = legacyCommercial;
    return parsed;
  }
  for (const kind of AUTO_SKIP_KINDS) {
    if (typeof source[kind] === "boolean") parsed[kind] = source[kind] as boolean;
  }
  return parsed;
}

/** A lone boolean is the single switch an earlier document stored: it sets every kind. */
function parseCardBadges(raw: unknown): CardBadges {
  if (typeof raw === "boolean") return { count: raw, index: raw, live: raw };
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const parsed = { ...DEFAULT_UI_PREFERENCES.cardBadges };
  for (const kind of CARD_BADGE_KINDS) {
    if (typeof source[kind] === "boolean") parsed[kind] = source[kind] as boolean;
  }
  return parsed;
}

function parseBackgroundSource(raw: unknown): BackgroundSource | null {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const { itemId, type, index, tag } = source;
  if (typeof itemId !== "string" || !URL_SAFE.test(itemId) || typeof tag !== "string" || !URL_SAFE.test(tag)) return null;
  if (!BACKGROUND_SOURCE_TYPES.includes(type as BackgroundSource["type"]) || typeof index !== "number" || !Number.isInteger(index) || index < 0) return null;
  return { itemId, type: type as BackgroundSource["type"], index, tag };
}

/**
 * Every field falls back to its default on its own, so a document from another build still reads.
 * `legacySkipCommercials` is the live TV document's switch, read only when this document has no autoSkip.
 */
export function parseUiPreferences(raw: unknown, legacySkipCommercials?: boolean): UiPreferences {
  let doc = raw;
  if (typeof raw === "string") {
    try {
      doc = JSON.parse(raw);
    } catch {
      doc = null;
    }
  }
  const source = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : {};
  const storedTranscoding = SERVER_TRANSCODING_LEVELS.includes(source.serverTranscoding as ServerTranscoding)
    ? (source.serverTranscoding as ServerTranscoding)
    : DEFAULT_UI_PREFERENCES.serverTranscoding;
  return {
    version: 2,
    devicePosters: typeof source.devicePosters === "boolean" ? source.devicePosters : DEFAULT_UI_PREFERENCES.devicePosters,
    scrubThumbnails: typeof source.scrubThumbnails === "boolean" ? source.scrubThumbnails : DEFAULT_UI_PREFERENCES.scrubThumbnails,
    // Version 1 saved its default "linkOrFile" with every change, so a stored one there is not a choice.
    serverTranscoding: storedTranscoding === "linkOrFile" && source.version !== 2 ? "fileOnly" : storedTranscoding,
    alwaysQuality: ALWAYS_QUALITIES.includes(source.alwaysQuality as AlwaysQuality) ? (source.alwaysQuality as AlwaysQuality) : DEFAULT_UI_PREFERENCES.alwaysQuality,
    cardTheme: parseCardTheme(source.cardTheme) ?? DEFAULT_UI_PREFERENCES.cardTheme,
    // Earlier documents: the mode's first name for clear, and before the mode, the retired
    // folder-colour switch, whose "off" meant the clear light.
    background: BACKGROUND_MODES.includes(source.background as BackgroundMode)
      ? (source.background as BackgroundMode)
      : source.background === "tomo" || source.folderTint === false
        ? "clear"
        : DEFAULT_UI_PREFERENCES.background,
    customBackground: typeof source.customBackground === "string" && BACKGROUND_FILE_NAME.test(source.customBackground) ? source.customBackground : null,
    customBackgroundSource: parseBackgroundSource(source.customBackgroundSource),
    customBackgroundBlur: BACKGROUND_BLURS.includes(source.customBackgroundBlur as BackgroundBlur) ? (source.customBackgroundBlur as BackgroundBlur) : DEFAULT_UI_PREFERENCES.customBackgroundBlur,
    showLyrics: typeof source.showLyrics === "boolean" ? source.showLyrics : DEFAULT_UI_PREFERENCES.showLyrics,
    findLyrics: typeof source.findLyrics === "boolean" ? source.findLyrics : DEFAULT_UI_PREFERENCES.findLyrics,
    listenForLyrics: typeof source.listenForLyrics === "boolean" ? source.listenForLyrics : DEFAULT_UI_PREFERENCES.listenForLyrics,
    saveLyrics: typeof source.saveLyrics === "boolean" ? source.saveLyrics : DEFAULT_UI_PREFERENCES.saveLyrics,
    findSubtitles: typeof source.findSubtitles === "boolean" ? source.findSubtitles : DEFAULT_UI_PREFERENCES.findSubtitles,
    saveSubtitles: typeof source.saveSubtitles === "boolean" ? source.saveSubtitles : DEFAULT_UI_PREFERENCES.saveSubtitles,
    autoSkip: parseAutoSkip(source.autoSkip, legacySkipCommercials),
    cardSize:
      typeof source.cardSize === "number" && Number.isFinite(source.cardSize) && source.cardSize >= GRID.CARD_ZOOM_MIN && source.cardSize <= GRID.CARD_ZOOM_MAX
        ? source.cardSize
        : DEFAULT_UI_PREFERENCES.cardSize,
    cardBadges: parseCardBadges(source.cardBadges),
    photoFit: source.photoFit === "fill" || source.photoFit === "whole" ? source.photoFit : DEFAULT_UI_PREFERENCES.photoFit,
    homeLayout: HOME_LAYOUTS.includes(source.homeLayout as HomeLayout) ? (source.homeLayout as HomeLayout) : DEFAULT_UI_PREFERENCES.homeLayout,
    homeNewInTitles: typeof source.homeNewInTitles === "boolean" ? source.homeNewInTitles : DEFAULT_UI_PREFERENCES.homeNewInTitles,
    homeFavorites: HOME_FAVORITES.includes(source.homeFavorites as HomeFavorites) ? (source.homeFavorites as HomeFavorites) : DEFAULT_UI_PREFERENCES.homeFavorites,
  };
}

function legacySkipCommercials(): boolean | undefined {
  try {
    const raw = Settings.get(LIVE_TV_PREFERENCES_KEY);
    const doc = typeof raw === "string" ? JSON.parse(raw) : raw;
    const value = doc && typeof doc === "object" ? (doc as Record<string, unknown>).skipCommercials : undefined;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

function persist(preferences: UiPreferences): void {
  try {
    Settings.set({ [UI_PREFERENCES_KEY]: JSON.stringify(preferences) });
  } catch (error) {
    logger.warn("UI preferences write failed", error, { service: "UiPreferences" });
  }
}

export function getUiPreferences(): UiPreferences {
  if (!current) {
    const legacy = legacySkipCommercials();
    current = parseUiPreferences(Settings.get(UI_PREFERENCES_KEY), legacy);
    if (legacy === false) persist(current);
  }
  return current;
}

export function updateUiPreferences(patch: Partial<Omit<UiPreferences, "version">>): void {
  current = { ...getUiPreferences(), ...patch };
  persist(current);
  for (const listener of listeners) listener();
}

export function subscribeUiPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
