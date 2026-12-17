/**
 * When an item's subtitle choice is applied, and what counts as the viewer making one.
 * The preference vocabulary itself lives in services/subtitlePreference.ts.
 */
import { canonicalLanguage, knownLanguage, reportedSpelling, type ObservedSubtitle, type SubtitlePreference } from "@/services/subtitlePreference";

export function subtitleSelectionForReport(
  streamIndex: number | null,
  renditions: { index: number; name: string }[],
  tracks: { index: number; title?: string }[],
): { type: "disabled" } | { type: "index"; value: string } | null {
  if (streamIndex === null) return { type: "disabled" };
  const ordinal = renditions.findIndex((rendition) => rendition.index === streamIndex);
  if (ordinal < 0) return null;
  const named = tracks.filter((track) => track.title === renditions[ordinal].name);
  const position = named.length === 1 ? named[0].index : named.length === 0 && tracks.length === renditions.length ? tracks[ordinal]?.index : undefined;
  return position === undefined ? null : { type: "index", value: String(position) };
}

export interface ApplyInput {
  /** What the viewer's stored choice says. */
  stored: SubtitlePreference;
  /** Languages this item reported, which is the only list a selection can be made in. */
  languages: string[];
  /** Language of the rendition the file itself flags default, if any. */
  defaultRenditionLanguage: string | undefined;
  /** Language of the forced rendition to show under "system" when the file flags no default. */
  forcedLanguage?: string;
}

/** The forced track in the playing audio's language, when the player has no text track selected. */
export function forcedSubtitleLanguage(renditions: { language: string; isForced: boolean }[], audioLanguage: string | null | undefined, textTrackSelected: boolean): string | undefined {
  if (textTrackSelected) return undefined;
  const audio = knownLanguage(audioLanguage);
  if (!audio) return undefined;
  return renditions.find((rendition) => rendition.isForced && knownLanguage(rendition.language) === audio)?.language;
}

export type ApplyPlan =
  /** Leave automatic selection alone: nothing stored and no usable default, or a language this item lacks. */
  | { kind: "leave"; reason: "noDefault" | "languageMissing" }
  /** Select the file's own default FOR the viewer; an echo of it is not a choice. */
  | { kind: "autoDefault"; preference: SubtitlePreference; tag: string }
  | { kind: "apply"; preference: SubtitlePreference };

/**
 * `system` maps to selectMediaOptionAutomatically, which follows the device's captioning
 * settings rather than the playlist's DEFAULT=YES (it held a default PGS track and dropped a
 * default SUBRIP one in the same session). A file that says which subtitle it wants gets it
 * SELECTED instead. Language is the key: an index would have to survive a re-resolve of the
 * legible group, which is the thing that goes wrong here.
 */
export function planSubtitleApplication(input: ApplyInput): ApplyPlan {
  if (input.stored.kind === "system") {
    const tag = input.defaultRenditionLanguage ?? input.forcedLanguage ?? "";
    const reported = tag && tag !== "und" ? reportedSpelling(tag, input.languages) : null;
    if (!reported) return { kind: "leave", reason: "noDefault" };
    return { kind: "autoDefault", preference: { kind: "language", tag: reported }, tag: reported };
  }
  if (input.stored.kind === "off") return { kind: "apply", preference: input.stored };

  // RCTPlayerOperations matches extendedLanguageTag exactly (HLS "eng", MP4 "en") and selects nil,
  // subtitles OFF, on a miss, so the item's own spelling is what gets applied.
  const reported = reportedSpelling(input.stored.tag, input.languages);
  if (!reported) return { kind: "leave", reason: "languageMissing" };
  return { kind: "apply", preference: { kind: "language", tag: reported } };
}

/**
 * The stream a plan lands on when its language has several renditions, or null when a language
 * match is unambiguous. A chosen language gets its first non-forced track; the file's default stays itself.
 */
export function renditionForPlan(plan: Exclude<ApplyPlan, { kind: "leave" }>, renditions: { index: number; language: string; isDefault: boolean; isForced: boolean }[]): number | null {
  if (plan.preference.kind !== "language") return null;
  const wanted = canonicalLanguage(plan.preference.tag);
  const matches = renditions.filter((rendition) => canonicalLanguage(rendition.language) === wanted);
  if (matches.length < 2) return null;
  const chosen =
    plan.kind === "autoDefault"
      ? (matches.find((rendition) => rendition.isDefault) ?? matches.find((rendition) => rendition.isForced))
      : (matches.find((rendition) => !rendition.isForced) ?? matches[0]);
  return chosen?.index ?? null;
}

/**
 * The track the stored choice will land on once the player reports, for the engine to decode
 * from the start: the default rendition in that language, else the plan's track, else the
 * language's first. Null when the choice leaves selection to the player or turns subtitles off.
 */
export function startingSubtitleRendition(stored: SubtitlePreference, renditions: { index: number; language: string; isDefault: boolean; isForced: boolean }[]): number | null {
  const plan = planSubtitleApplication({
    stored,
    languages: renditions.map((rendition) => rendition.language),
    defaultRenditionLanguage: renditions.find((rendition) => rendition.isDefault)?.language,
  });
  if (plan.kind === "leave" || plan.preference.kind !== "language") return null;
  const wanted = canonicalLanguage(plan.preference.tag);
  const matches = renditions.filter((rendition) => canonicalLanguage(rendition.language) === wanted);
  return matches.find((rendition) => rendition.isDefault)?.index ?? renditionForPlan(plan, renditions) ?? matches[0]?.index ?? null;
}

/** The player's own non-forced pick in the stored language stays; a forced one still yields to the full track. */
export function keepsCurrentPick(plan: Exclude<ApplyPlan, { kind: "leave" }>, current: { language: string; isForced: boolean } | null): boolean {
  if (plan.kind !== "apply" || plan.preference.kind !== "language" || current === null || current.isForced) return false;
  return canonicalLanguage(current.language) === canonicalLanguage(plan.preference.tag);
}

/**
 * AVKit's On/Off row follows the caption display type, not a track selected in code, so the account's
 * standing language pins it on. One Smart chose for this item's audio does not: always-on outlives the item.
 */
export function pinsCaptionsOn(plan: Exclude<ApplyPlan, { kind: "leave" }>, standing: SubtitlePreference): boolean {
  return plan.kind === "apply" && plan.preference.kind === "language" && standing.kind === "language";
}

/**
 * A report echoing back the default this session applied FOR the viewer is the player
 * agreeing with us, not somebody choosing. Once the value moves off it the viewer has taken
 * over, and everything after is theirs to keep, including switching back to that track.
 */
export function classifyObservedChoice(input: { settled: ObservedSubtitle; autoApplied: string | null }): "echoOfDefault" | "viewerChoice" {
  if (input.autoApplied !== null && input.settled.kind === "language" && canonicalLanguage(input.settled.tag) === canonicalLanguage(input.autoApplied)) return "echoOfDefault";
  return "viewerChoice";
}
