/**
 * The remembered audio language: which stream it opens an item on, and when Jellyfin's settings name one.
 */
import { audioLanguageToStore, preferredAudioIndexIn, preferredAudioStreamIndex, readAudioPreference, rememberedAudioLanguage } from "@/services/audioPreference";
import * as trackSettings from "@/services/jellyfin/trackSettings";
import { JELLYFIN_DEFAULTS } from "@/services/jellyfin/trackSettings";

describe("readAudioPreference", () => {
  it("reads the stored settings without waiting for a refresh from the server", async () => {
    const read = jest.spyOn(trackSettings, "readTrackSettings").mockResolvedValue({ ...JELLYFIN_DEFAULTS, audioLanguage: "jpn", playDefaultAudio: false });
    await expect(readAudioPreference()).resolves.toBe("ja");
    expect(read).toHaveBeenCalledWith(0);
    read.mockRestore();
  });
});

// Naruto S01E001 as Jellyfin lists it: English default at 1, Japanese at 2.
const naruto = [
  { Index: 1, Language: "eng", IsDefault: true },
  { Index: 2, Language: "jpn", IsDefault: false },
];

describe("preferredAudioIndexIn", () => {
  it("picks an item's audio stream in the stored language, and leaves the default to the file otherwise", () => {
    const streams = [{ Type: "Video", Index: 0 }, ...naruto.map((track) => ({ ...track, Type: "Audio" }))];
    expect(preferredAudioIndexIn(streams, "ja")).toBe(2);
    expect(preferredAudioIndexIn(streams, "fre")).toBeUndefined();
    expect(preferredAudioIndexIn(streams, null)).toBeUndefined();
  });
});

describe("preferredAudioStreamIndex", () => {
  it("finds the stream in whichever spelling the preference was stored", () => {
    expect(preferredAudioStreamIndex(naruto, "ja")).toBe(2);
    expect(preferredAudioStreamIndex(naruto, "jpn")).toBe(2);
    expect(preferredAudioStreamIndex(naruto, "ja-JP")).toBe(2);
  });

  it("prefers the file's default among several streams in the language", () => {
    const commentaryFirst = [
      { Index: 1, Language: "eng", IsDefault: false },
      { Index: 2, Language: "eng", IsDefault: true },
    ];
    expect(preferredAudioStreamIndex(commentaryFirst, "en")).toBe(2);
  });

  it("leaves the file's default track when that track carries no language, though a later track is in the stored one", () => {
    const untaggedMainThenCommentary = [
      { Index: 1, Language: "und", IsDefault: true },
      { Index: 8, Language: "eng", IsDefault: false },
    ];
    expect(preferredAudioStreamIndex(untaggedMainThenCommentary, "en")).toBeNull();
    expect(
      preferredAudioStreamIndex(
        [
          { Index: 1, Language: "" },
          { Index: 8, Language: "eng" },
        ],
        "en",
      ),
    ).toBeNull();
  });

  it("takes the first match when none is flagged default", () => {
    expect(
      preferredAudioStreamIndex(
        [
          { Index: 3, Language: "spa" },
          { Index: 4, Language: "spa" },
        ],
        "es",
      ),
    ).toBe(3);
  });

  it("leaves the item alone when nothing is stored or nothing matches", () => {
    expect(preferredAudioStreamIndex(naruto, null)).toBeNull();
    expect(preferredAudioStreamIndex(naruto, "fr")).toBeNull();
  });

  it("never matches an undetermined language", () => {
    expect(preferredAudioStreamIndex([{ Index: 1, Language: "und" }], "und")).toBeNull();
  });
});

describe("audioLanguageToStore", () => {
  it("stores one spelling per language", () => {
    expect(audioLanguageToStore("jpn")).toBe("ja");
    expect(audioLanguageToStore("ja")).toBe("ja");
    expect(audioLanguageToStore("fre")).toBe("fr");
  });

  it("refuses a tag no other item could match", () => {
    expect(audioLanguageToStore("und")).toBeNull();
    expect(audioLanguageToStore("Unknown")).toBeNull();
    expect(audioLanguageToStore("mul")).toBeNull();
    expect(audioLanguageToStore("zxx")).toBeNull();
    expect(audioLanguageToStore("")).toBeNull();
    expect(audioLanguageToStore(undefined)).toBeNull();
  });
});

describe("rememberedAudioLanguage", () => {
  const settings = (audioLanguage: string | null, playDefaultAudio: boolean) => ({ ...JELLYFIN_DEFAULTS, audioLanguage, playDefaultAudio });

  it("follows the language once Jellyfin stops preferring the file's default track", () => {
    expect(rememberedAudioLanguage(settings("jpn", false))).toBe("ja");
  });

  it("remembers nothing while the file's default track wins, as Jellyfin does", () => {
    expect(rememberedAudioLanguage(settings("jpn", true))).toBeNull();
    expect(rememberedAudioLanguage(JELLYFIN_DEFAULTS)).toBeNull();
  });

  it("leaves OriginalLanguage and non-languages to the file", () => {
    expect(rememberedAudioLanguage(settings("OriginalLanguage", false))).toBeNull();
    expect(rememberedAudioLanguage(settings("und", false))).toBeNull();
    expect(rememberedAudioLanguage(settings(null, false))).toBeNull();
  });
});
