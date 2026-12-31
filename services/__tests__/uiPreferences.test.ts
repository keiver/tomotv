/** The device preferences: posters on and the server asked only for unsupported files by default, a stored document reads back, a change persists and notifies. */
import { DEFAULT_UI_PREFERENCES, getUiPreferences, parseUiPreferences, subscribeUiPreferences, UI_PREFERENCES_KEY, updateUiPreferences } from "@/services/uiPreferences";
import { Settings } from "react-native";

jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

describe("uiPreferences", () => {
  it("starts with device generated posters on, server transcoding only for unsupported files, the gold cards and the folder colour on", () => {
    expect(DEFAULT_UI_PREFERENCES).toEqual({
      version: 2,
      devicePosters: true,
      scrubThumbnails: true,
      serverTranscoding: "fileOnly",
      alwaysQuality: 3,
      cardTheme: { id: "gold", name: "", accent: "#FFC312" },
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
    });
    expect(getUiPreferences().devicePosters).toBe(true);
    expect(getUiPreferences().serverTranscoding).toBe("fileOnly");
  });

  it("reads the home layout and the favorites choice, and falls back on the account's sections and a favorites row per kind otherwise", () => {
    expect(parseUiPreferences(JSON.stringify({ homeLayout: "tomo", homeFavorites: "together" }))).toEqual({ ...DEFAULT_UI_PREFERENCES, homeLayout: "tomo", homeFavorites: "together" });
    expect(parseUiPreferences(JSON.stringify({ homeFavorites: "hidden" })).homeFavorites).toBe("hidden");
    expect(parseUiPreferences(JSON.stringify({ homeLayout: "web", homeFavorites: 3 }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ devicePosters: false }))).toMatchObject({ homeLayout: "jellyfin", homeFavorites: "byType" });
  });

  it("reads back the library title switch, and falls back on it being on", () => {
    expect(parseUiPreferences(JSON.stringify({ homeNewInTitles: false })).homeNewInTitles).toBe(false);
    expect(parseUiPreferences(JSON.stringify({ homeNewInTitles: "off" })).homeNewInTitles).toBe(true);
  });

  it("reads a version 1 document's When needed as Only for unsupported files, and keeps every other level and every version 2 choice", () => {
    expect(parseUiPreferences(JSON.stringify({ version: 1, serverTranscoding: "linkOrFile" })).serverTranscoding).toBe("fileOnly");
    expect(parseUiPreferences(JSON.stringify({ serverTranscoding: "linkOrFile" })).serverTranscoding).toBe("fileOnly");
    expect(parseUiPreferences(JSON.stringify({ version: 1, serverTranscoding: "never" })).serverTranscoding).toBe("never");
    expect(parseUiPreferences(JSON.stringify({ version: 2, serverTranscoding: "linkOrFile" })).serverTranscoding).toBe("linkOrFile");
    expect(parseUiPreferences(JSON.stringify({ version: 1, serverTranscoding: "linkOrFile" })).version).toBe(2);
  });

  it("reads back Always and its own quality, and falls back on 1080p for one it does not offer", () => {
    expect(parseUiPreferences(JSON.stringify({ version: 2, serverTranscoding: "always", alwaysQuality: 0 }))).toMatchObject({ serverTranscoding: "always", alwaysQuality: 0 });
    for (const alwaysQuality of [1, 4, 5, "2"]) expect(parseUiPreferences(JSON.stringify({ alwaysQuality })).alwaysQuality).toBe(3);
  });

  it("reads the card size as any zoom from the smallest card up to the trusted largest, and falls back on 1 otherwise", () => {
    expect(parseUiPreferences(JSON.stringify({ cardSize: 1.25 }))).toEqual({ ...DEFAULT_UI_PREFERENCES, cardSize: 1.25 });
    expect(parseUiPreferences(JSON.stringify({ cardSize: 1.15 }))).toEqual({ ...DEFAULT_UI_PREFERENCES, cardSize: 1.15 });
    expect(parseUiPreferences(JSON.stringify({ cardSize: 0.75 }))).toEqual({ ...DEFAULT_UI_PREFERENCES, cardSize: 0.75 });
    expect(parseUiPreferences(JSON.stringify({ cardSize: 0.5 }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ cardSize: 9 }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ cardSize: "1.5" }))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads the picture canvas and its file name, and drops a name that is not a plain JPEG file name", () => {
    expect(parseUiPreferences(JSON.stringify({ background: "custom", customBackground: "1700000000000.jpg" }))).toEqual({
      ...DEFAULT_UI_PREFERENCES,
      background: "custom",
      customBackground: "1700000000000.jpg",
    });
    expect(parseUiPreferences(JSON.stringify({ customBackground: "../secret.jpg" }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackground: "picture.png" }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackground: 7 }))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads where the server holds the picture, and drops one with a part that is missing or not safe in a URL", () => {
    const source = { itemId: "m1", type: "Backdrop", index: 2, tag: "b1" };
    expect(parseUiPreferences(JSON.stringify({ customBackgroundSource: { ...source, name: "Film" } }))).toEqual({ ...DEFAULT_UI_PREFERENCES, customBackgroundSource: source });
    expect(parseUiPreferences(JSON.stringify({ customBackgroundSource: { ...source, itemId: "m1/../x" } }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackgroundSource: { ...source, tag: "b1&x=1" } }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackgroundSource: { ...source, type: "Logo" } }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackgroundSource: { ...source, index: -1 } }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackgroundSource: "m1" }))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads the picture's blur as one of its four strengths, and falls back on sharp otherwise", () => {
    expect(parseUiPreferences(JSON.stringify({ customBackgroundBlur: 3 }))).toEqual({ ...DEFAULT_UI_PREFERENCES, customBackgroundBlur: 3 });
    expect(parseUiPreferences(JSON.stringify({ customBackgroundBlur: 4 }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackgroundBlur: 1.5 }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ customBackgroundBlur: "2" }))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads the card badges kind by kind, each on unless stored off, and an earlier document's single switch as all three", () => {
    expect(parseUiPreferences(JSON.stringify({ cardBadges: { index: false } })).cardBadges).toEqual({ count: true, index: false, live: true });
    expect(parseUiPreferences(JSON.stringify({ cardBadges: { count: "no", live: false } })).cardBadges).toEqual({ count: true, index: true, live: false });
    expect(parseUiPreferences(JSON.stringify({ cardBadges: false })).cardBadges).toEqual({ count: false, index: false, live: false });
    expect(parseUiPreferences(JSON.stringify({ cardBadges: true }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ cardBadges: "no" }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({}))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads how a photo rests as whole or fill, and falls back on whole otherwise", () => {
    expect(parseUiPreferences(JSON.stringify({ photoFit: "fill" })).photoFit).toBe("fill");
    expect(parseUiPreferences(JSON.stringify({ photoFit: "whole" })).photoFit).toBe("whole");
    expect(parseUiPreferences(JSON.stringify({ photoFit: "cover" })).photoFit).toBe("whole");
    expect(parseUiPreferences(JSON.stringify({})).photoFit).toBe("whole");
  });

  it("reads the automatic skips field by field, and the old live TV commercial switch when the document has none", () => {
    const all = { intro: true, recap: true, preview: true, commercial: true };
    expect(parseUiPreferences(JSON.stringify({ autoSkip: all })).autoSkip).toEqual(all);
    expect(parseUiPreferences(JSON.stringify({ autoSkip: { intro: true, commercial: "no" } })).autoSkip).toEqual({ intro: true, recap: false, preview: false, commercial: true });
    expect(parseUiPreferences(JSON.stringify({ autoSkip: "all" })).autoSkip).toEqual(DEFAULT_UI_PREFERENCES.autoSkip);
    expect(parseUiPreferences(JSON.stringify({}), false).autoSkip).toEqual({ ...DEFAULT_UI_PREFERENCES.autoSkip, commercial: false });
    expect(parseUiPreferences(JSON.stringify({}), true).autoSkip).toEqual(DEFAULT_UI_PREFERENCES.autoSkip);
    expect(parseUiPreferences(JSON.stringify({ autoSkip: { commercial: true } }), false).autoSkip.commercial).toBe(true);
  });

  it("reads the canvas mode, and maps earlier documents: clear's first name and the folder-colour switch", () => {
    expect(parseUiPreferences(JSON.stringify({ background: "clear" }))).toEqual({ ...DEFAULT_UI_PREFERENCES, background: "clear" });
    expect(parseUiPreferences(JSON.stringify({ background: "accent" }))).toEqual({ ...DEFAULT_UI_PREFERENCES, background: "accent" });
    expect(parseUiPreferences(JSON.stringify({ background: "disco" }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ background: "tomo" }))).toEqual({ ...DEFAULT_UI_PREFERENCES, background: "clear" });
    expect(parseUiPreferences(JSON.stringify({ folderTint: false }))).toEqual({ ...DEFAULT_UI_PREFERENCES, background: "clear" });
    expect(parseUiPreferences(JSON.stringify({ folderTint: true }))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads the chosen theme, falling back on a malformed one", () => {
    const ember = { id: "t1", name: "Ember", accent: "#ff7043" };
    expect(parseUiPreferences(JSON.stringify({ cardTheme: ember }))).toEqual({ ...DEFAULT_UI_PREFERENCES, cardTheme: { ...ember, accent: "#FF7043" } });
    expect(parseUiPreferences(JSON.stringify({ cardTheme: { id: "t1", name: "x", accent: "orange" } }))).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("reads a stored document field by field, defaulting what is missing or malformed", () => {
    expect(parseUiPreferences(JSON.stringify({ devicePosters: false }))).toEqual({ ...DEFAULT_UI_PREFERENCES, devicePosters: false });
    expect(parseUiPreferences(JSON.stringify({ serverTranscoding: "never" }))).toEqual({ ...DEFAULT_UI_PREFERENCES, serverTranscoding: "never" });
    expect(parseUiPreferences(JSON.stringify({ serverTranscoding: "fileOnly" }))).toEqual({ ...DEFAULT_UI_PREFERENCES, serverTranscoding: "fileOnly" });
    expect(parseUiPreferences(JSON.stringify({ devicePosters: "yes", serverTranscoding: "sometimes" }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(JSON.stringify({ showLyrics: false }))).toEqual({ ...DEFAULT_UI_PREFERENCES, showLyrics: false });
    expect(parseUiPreferences(JSON.stringify({ showLyrics: "no" }))).toEqual(DEFAULT_UI_PREFERENCES);
    const lyricsOff = { findLyrics: false, listenForLyrics: false, saveLyrics: false };
    expect(parseUiPreferences(JSON.stringify(lyricsOff))).toEqual({ ...DEFAULT_UI_PREFERENCES, ...lyricsOff });
    expect(parseUiPreferences(JSON.stringify({ findLyrics: 0, listenForLyrics: "off", saveLyrics: null }))).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences("{not json")).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences(undefined)).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("keeps the scrub thumbnails choice, defaulting a missing or malformed one to on", () => {
    expect(parseUiPreferences({ version: 2 })).toMatchObject({ scrubThumbnails: true });
    expect(parseUiPreferences({ scrubThumbnails: false })).toMatchObject({ scrubThumbnails: false });
    expect(parseUiPreferences({ scrubThumbnails: 0 })).toMatchObject({ scrubThumbnails: true });
    updateUiPreferences({ scrubThumbnails: false });
    expect(parseUiPreferences(Settings.get(UI_PREFERENCES_KEY))).toMatchObject({ scrubThumbnails: false });
    updateUiPreferences({ scrubThumbnails: true });
  });

  it("persists a change and tells subscribers", () => {
    const listener = jest.fn();
    const unsubscribe = subscribeUiPreferences(listener);
    updateUiPreferences({ devicePosters: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getUiPreferences().devicePosters).toBe(true);
    expect(JSON.parse(Settings.get(UI_PREFERENCES_KEY) as string)).toEqual(DEFAULT_UI_PREFERENCES);
    updateUiPreferences({ serverTranscoding: "never" });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(JSON.parse(Settings.get(UI_PREFERENCES_KEY) as string).serverTranscoding).toBe("never");
    unsubscribe();
    updateUiPreferences({ devicePosters: false, serverTranscoding: "linkOrFile" });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
