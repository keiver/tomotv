/**
 * When an item's subtitle choice is applied, and what counts as the viewer making one.
 */
import {
  classifyObservedChoice,
  forcedSubtitleLanguage,
  keepsCurrentPick,
  pinsCaptionsOn,
  planSubtitleApplication,
  renditionForPlan,
  startingSubtitleRendition,
  subtitleSelectionForReport,
} from "../videoPlayback/subtitleSession";

// Interstellar's shape: 74 PGS tracks, two of them English, one of those the file's default.
describe("startingSubtitleRendition", () => {
  const englishDefault = { index: 7, language: "eng", isDefault: true, isForced: false };
  const englishSdh = { index: 9, language: "eng", isDefault: false, isForced: false };
  const french = { index: 12, language: "fra", isDefault: false, isForced: false };
  const frenchForced = { index: 13, language: "fra", isDefault: false, isForced: true };
  const renditions = [englishDefault, englishSdh, french, frenchForced];

  it("takes the file's default when nothing is stored", () => {
    expect(startingSubtitleRendition({ kind: "system" }, renditions)).toBe(7);
  });

  it("takes the default track of a stored language that has one, else the language's full track", () => {
    expect(startingSubtitleRendition({ kind: "language", tag: "eng" }, renditions)).toBe(7);
    expect(startingSubtitleRendition({ kind: "language", tag: "fra" }, renditions)).toBe(12);
  });

  it("takes a language's only track", () => {
    expect(startingSubtitleRendition({ kind: "language", tag: "fra" }, [englishDefault, french])).toBe(12);
  });

  it("names nothing for subtitles off, a language the file lacks, or no default to follow", () => {
    expect(startingSubtitleRendition({ kind: "off" }, renditions)).toBeNull();
    expect(startingSubtitleRendition({ kind: "language", tag: "deu" }, renditions)).toBeNull();
    expect(startingSubtitleRendition({ kind: "system" }, [englishSdh, french])).toBeNull();
  });
});

// Mac log: a stored "eng" drew its track while AVKit's menu stayed on Off, its display type still Automatic.
describe("pinsCaptionsOn", () => {
  const english = { kind: "apply", preference: { kind: "language", tag: "eng" } } as const;
  const standing = { kind: "language", tag: "eng" } as const;

  it("pins for the account's standing language", () => {
    expect(pinsCaptionsOn(english, standing)).toBe(true);
  });

  it("leaves the file's own default and subtitles off alone", () => {
    expect(pinsCaptionsOn({ kind: "autoDefault", preference: { kind: "language", tag: "eng" }, tag: "eng" }, { kind: "system" })).toBe(false);
    expect(pinsCaptionsOn({ kind: "apply", preference: { kind: "off" } }, { kind: "off" })).toBe(false);
  });

  // Always-on shows a full track under same-language audio, which Smart never does.
  it("does not pin a language Smart chose for this item's audio", () => {
    expect(pinsCaptionsOn(english, { kind: "system" })).toBe(false);
  });
});

// Device log: AVPlayer picked English SDH at load, then a stored "eng" moved it to the plain track AVKit's Language list lacks.
describe("keepsCurrentPick", () => {
  const english = { kind: "apply", preference: { kind: "language", tag: "eng" } } as const;
  const sdh = { language: "eng", isForced: false };

  it("keeps the player's own non-forced pick in the stored language, whatever its spelling", () => {
    expect(keepsCurrentPick(english, sdh)).toBe(true);
    expect(keepsCurrentPick({ kind: "apply", preference: { kind: "language", tag: "en" } }, sdh)).toBe(true);
  });

  it("moves a forced pick that shares the language", () => {
    expect(keepsCurrentPick(english, { language: "eng", isForced: true })).toBe(false);
  });

  it("applies the preference over nothing selected or another language", () => {
    expect(keepsCurrentPick(english, null)).toBe(false);
    expect(keepsCurrentPick(english, { language: "spa", isForced: false })).toBe(false);
  });

  it("leaves the file's own default and subtitles off to their own paths", () => {
    expect(keepsCurrentPick({ kind: "autoDefault", preference: { kind: "language", tag: "eng" }, tag: "eng" }, sdh)).toBe(false);
    expect(keepsCurrentPick({ kind: "apply", preference: { kind: "off" } }, sdh)).toBe(false);
  });
});

describe("renditionForPlan", () => {
  const forced = { index: 2, language: "eng", isDefault: false, isForced: true };
  const sdh = { index: 3, language: "eng", isDefault: false, isForced: false };
  const english = { kind: "apply", preference: { kind: "language", tag: "eng" } } as const;

  it("lands a chosen language on its full track, never the forced one", () => {
    expect(renditionForPlan(english, [forced, sdh])).toBe(3);
    expect(renditionForPlan({ kind: "apply", preference: { kind: "language", tag: "en" } }, [forced, sdh])).toBe(3);
  });

  it("leaves a language with one track to the language match", () => {
    expect(renditionForPlan(english, [sdh, { index: 4, language: "spa", isDefault: false, isForced: false }])).toBeNull();
  });

  it("takes a language's first track when every one is forced", () => {
    expect(renditionForPlan(english, [forced, { ...forced, index: 5 }])).toBe(2);
  });

  it("selects the file's own default, forced or not", () => {
    const plan = { kind: "autoDefault", preference: { kind: "language", tag: "eng" }, tag: "eng" } as const;
    expect(renditionForPlan(plan, [sdh, { ...forced, isDefault: true }])).toBe(2);
  });

  it("has nothing to pick for subtitles off", () => {
    expect(renditionForPlan({ kind: "apply", preference: { kind: "off" } }, [forced, sdh])).toBeNull();
  });
});

describe("subtitleSelectionForReport", () => {
  const renditions = [
    { index: 4, name: "English" },
    { index: 7, name: "English SDH" },
  ];

  it("preserves the selected source track even when the player adds phantom entries", () => {
    expect(subtitleSelectionForReport(7, renditions, [{ index: 0 }, { index: 1, title: "English" }, { index: 2, title: "English SDH" }])).toEqual({ type: "index", value: "2" });
  });

  it("uses ordinals only when the reported group matches the published group", () => {
    expect(subtitleSelectionForReport(7, renditions, [{ index: 0 }, { index: 1 }])).toEqual({ type: "index", value: "1" });
    expect(subtitleSelectionForReport(7, renditions, [{ index: 0 }, { index: 1 }, { index: 2 }])).toBeNull();
  });

  it("does not select a missing track or an ambiguous duplicate name", () => {
    expect(subtitleSelectionForReport(9, renditions, [{ index: 0 }, { index: 1 }])).toBeNull();
    expect(
      subtitleSelectionForReport(7, renditions, [
        { index: 0, title: "English SDH" },
        { index: 1, title: "English SDH" },
      ]),
    ).toBeNull();
  });

  it("preserves subtitles off regardless of the new group", () => {
    expect(subtitleSelectionForReport(null, renditions, [{ index: 0 }, { index: 1 }])).toEqual({ type: "disabled" });
  });
});

describe("planSubtitleApplication", () => {
  it("applies a remembered language the item carries", () => {
    const plan = planSubtitleApplication({ stored: { kind: "language", tag: "eng" }, languages: ["eng", "spa"], defaultRenditionLanguage: undefined });
    expect(plan).toEqual({ kind: "apply", preference: { kind: "language", tag: "eng" } });
  });

  it("leaves a language the item does not carry alone, rather than selecting nil", () => {
    // Asking RCTPlayerOperations for a missing language switches subtitles OFF.
    const plan = planSubtitleApplication({ stored: { kind: "language", tag: "fra" }, languages: ["eng"], defaultRenditionLanguage: undefined });
    expect(plan).toEqual({ kind: "leave", reason: "languageMissing" });
  });

  it("applies a stored off", () => {
    expect(planSubtitleApplication({ stored: { kind: "off" }, languages: ["eng"], defaultRenditionLanguage: undefined })).toMatchObject({ kind: "apply" });
  });

  it("selects the file's own default when nothing is remembered", () => {
    // `system` is automatic selection, which follows the device rather than DEFAULT=YES.
    const plan = planSubtitleApplication({ stored: { kind: "system" }, languages: ["eng", "spa"], defaultRenditionLanguage: "spa" });
    expect(plan).toEqual({ kind: "autoDefault", preference: { kind: "language", tag: "spa" }, tag: "spa" });
  });

  it.each([
    ["the file flags no default", undefined],
    ["the default track has no language of its own", "und"],
    ["the default's language is not in the report", "fra"],
  ])("leaves automatic selection alone when %s", (_label, defaultRenditionLanguage) => {
    const plan = planSubtitleApplication({ stored: { kind: "system" }, languages: ["eng"], defaultRenditionLanguage });
    expect(plan).toEqual({ kind: "leave", reason: "noDefault" });
  });

  it("selects the forced track's language under system when the file flags no default", () => {
    const plan = planSubtitleApplication({ stored: { kind: "system" }, languages: ["eng", "spa"], defaultRenditionLanguage: undefined, forcedLanguage: "eng" });
    expect(plan).toEqual({ kind: "autoDefault", preference: { kind: "language", tag: "eng" }, tag: "eng" });
  });

  it("keeps the file's default over a forced track under system", () => {
    const plan = planSubtitleApplication({ stored: { kind: "system" }, languages: ["eng", "spa"], defaultRenditionLanguage: "spa", forcedLanguage: "eng" });
    expect(plan).toEqual({ kind: "autoDefault", preference: { kind: "language", tag: "spa" }, tag: "spa" });
  });

  it("ignores a forced track when subtitles are off or a language is stored", () => {
    expect(planSubtitleApplication({ stored: { kind: "off" }, languages: ["eng"], defaultRenditionLanguage: undefined, forcedLanguage: "eng" })).toEqual({
      kind: "apply",
      preference: { kind: "off" },
    });
    expect(planSubtitleApplication({ stored: { kind: "language", tag: "spa" }, languages: ["eng", "spa"], defaultRenditionLanguage: undefined, forcedLanguage: "eng" })).toEqual({
      kind: "apply",
      preference: { kind: "language", tag: "spa" },
    });
  });
});

describe("forcedSubtitleLanguage", () => {
  const forcedEnglish = { language: "eng", isForced: true };
  const fullEnglish = { language: "eng", isForced: false };
  const forcedSpanish = { language: "spa", isForced: true };

  it("names the forced track in the playing audio's language, whatever the spelling", () => {
    expect(forcedSubtitleLanguage([fullEnglish, forcedSpanish, forcedEnglish], "en", false)).toBe("eng");
  });

  it("names nothing when no forced track matches the playing audio", () => {
    expect(forcedSubtitleLanguage([fullEnglish, forcedSpanish], "eng", false)).toBeUndefined();
    expect(forcedSubtitleLanguage([fullEnglish], "eng", false)).toBeUndefined();
  });

  it("names nothing when the playing audio has no known language", () => {
    expect(forcedSubtitleLanguage([fullEnglish, forcedSpanish, forcedEnglish], "und", false)).toBeUndefined();
    expect(forcedSubtitleLanguage([forcedEnglish], undefined, false)).toBeUndefined();
  });

  it("names nothing when the player already has a text track selected", () => {
    expect(forcedSubtitleLanguage([forcedEnglish], "eng", true)).toBeUndefined();
  });
});

describe("renditionForPlan on a forced track applied for the viewer", () => {
  const plan = { kind: "autoDefault", preference: { kind: "language", tag: "eng" }, tag: "eng" } as const;

  it("lands on the forced track, not the language's full one, when the file flags no default", () => {
    expect(
      renditionForPlan(plan, [
        { index: 4, language: "eng", isDefault: false, isForced: false },
        { index: 5, language: "eng", isDefault: false, isForced: true },
      ]),
    ).toBe(5);
  });
});

describe("planSubtitleApplication across lanes", () => {
  // AVFoundation reports an HLS rendition's LANGUAGE verbatim and an MP4 track as 639-1 (tvOS 26 sim).
  it("applies a preference stored on the engine lane in the MP4's own spelling", () => {
    const plan = planSubtitleApplication({ stored: { kind: "language", tag: "eng" }, languages: ["en", "ja"], defaultRenditionLanguage: undefined });
    expect(plan).toEqual({ kind: "apply", preference: { kind: "language", tag: "en" } });
  });

  it("applies a preference stored on direct play in the playlist's own spelling", () => {
    const plan = planSubtitleApplication({ stored: { kind: "language", tag: "en" }, languages: ["eng", "jpn"], defaultRenditionLanguage: undefined });
    expect(plan).toEqual({ kind: "apply", preference: { kind: "language", tag: "eng" } });
  });

  it("selects the file's default in the reported spelling", () => {
    const plan = planSubtitleApplication({ stored: { kind: "system" }, languages: ["en"], defaultRenditionLanguage: "eng" });
    expect(plan).toEqual({ kind: "autoDefault", preference: { kind: "language", tag: "en" }, tag: "en" });
  });
});

describe("classifyObservedChoice", () => {
  it("reads an echo in another spelling as the same default", () => {
    expect(classifyObservedChoice({ settled: { kind: "language", tag: "eng" }, autoApplied: "en" })).toBe("echoOfDefault");
  });

  it("reads an echo of the default this session applied as the player agreeing, not a choice", () => {
    expect(classifyObservedChoice({ settled: { kind: "language", tag: "spa" }, autoApplied: "spa" })).toBe("echoOfDefault");
  });

  it("reads a move off that default as the viewer taking over", () => {
    expect(classifyObservedChoice({ settled: { kind: "language", tag: "eng" }, autoApplied: "spa" })).toBe("viewerChoice");
  });

  it("reads turning subtitles off as a choice even while a default was applied", () => {
    expect(classifyObservedChoice({ settled: { kind: "off" }, autoApplied: "spa" })).toBe("viewerChoice");
  });

  it("reads any selection as a choice when nothing was applied for the viewer", () => {
    expect(classifyObservedChoice({ settled: { kind: "language", tag: "spa" }, autoApplied: null })).toBe("viewerChoice");
  });
});
