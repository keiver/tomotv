/**
 * The store copy as data: applestore/listing.json holds the stable listing, and
 * applestore/whats-new/<version>.json holds one release's notes. The uploader
 * reads these so there is one source a human edits, not a second copy that can
 * drift. Prose is stored as arrays of lines, joined with a newline on read.
 */
import fs from "node:fs";
import path from "node:path";
import { readJsonFile as readJson } from "./cli.mjs";
import { PLATFORM_LABELS } from "./platforms.mjs";

export const LISTING = path.join("applestore", "listing.json");
export const WHATS_NEW_DIR = path.join("applestore", "whats-new");
export const whatsNewPath = (version) => path.join(WHATS_NEW_DIR, `${version}.json`);

/** ASC locale per language key, matching the screenshot pipeline's keys. */
export const STORE_LOCALES = { en: "en-US", de: "de-DE", fr: "fr-FR", es: "es-ES", ru: "ru" };

/** Apple's field limits. Keywords are counted in bytes, the rest in characters. */
export const LIMITS = { name: 30, subtitle: 30, promotionalText: 170, keywords: 100, description: 4000, whatsNew: 4000 };

/** Which ASC resource each field is written to. */
export const VERSION_FIELDS = ["description", "keywords", "promotionalText", "whatsNew"];
export const INFO_FIELDS = ["name", "subtitle"];

/** How a notes file names each platform. */
export { PLATFORM_LABELS } from "./platforms.mjs";

const STATIC_FIELDS = ["name", "subtitle", "promotionalText", "keywords", "description"];
/** "macOS" -> "MAC_OS", the internal platform key a notes label maps to. */
const PLATFORM_OF_LABEL = Object.fromEntries(Object.entries(PLATFORM_LABELS).map(([key, label]) => [label, key]));

const writeJson = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
/** A stored text value: an array of lines joined, or a plain string. */
const text = (value) => (Array.isArray(value) ? value.join("\n") : value);

/** Order an object's keys by `order`, appending any the list does not name. */
function ordered(obj, order) {
  const out = {};
  for (const key of order) if (key in obj) out[key] = obj[key];
  for (const key of Object.keys(obj)) if (!(key in out)) out[key] = obj[key];
  return out;
}

/**
 * Every language's copy for one app version, keyed by ASC locale: the stable
 * fields from listing.json and this version's What's New. A version with no
 * notes file yields the listing fields alone.
 */
export function readListing(root, version) {
  const locales = readJson(path.join(root, LISTING))?.locales;
  if (!locales || typeof locales !== "object" || Array.isArray(locales)) throw new Error(`${LISTING} has no "locales" object`);
  const notesFile = path.join(root, whatsNewPath(version));
  const notes = (fs.existsSync(notesFile) ? readJson(notesFile)?.notes : null) ?? {};
  const byLocale = {};
  for (const [locale, fields] of Object.entries(locales)) {
    if (!fields || typeof fields !== "object") throw new Error(`${LISTING}: locales.${locale} is not an object of fields`);
    const copy = {};
    for (const field of STATIC_FIELDS) {
      if (fields[field] !== undefined) copy[field] = text(fields[field]);
    }
    for (const [label, lines] of Object.entries(notes[locale] ?? {})) {
      copy[`whatsNew.${PLATFORM_OF_LABEL[label]}`] = text(lines);
    }
    byLocale[locale] = copy;
  }
  return byLocale;
}

/** The App Review notes with their placeholders, or null when the listing has none. */
export function readReviewNotes(root) {
  const reviewNotes = readJson(path.join(root, LISTING))?.reviewNotes;
  return reviewNotes?.length ? text(reviewNotes) : null;
}

/** The versions with a notes file, newest first. */
export function whatsNewVersions(root) {
  const dir = path.join(root, WHATS_NEW_DIR);
  if (!fs.existsSync(dir)) return [];
  const parts = (v) => v.split(".").map(Number);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.replace(/\.json$/, ""))
    .sort((a, b) => {
      const [pa, pb] = [parts(a), parts(b)];
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
      }
      return 0;
    });
}

/** Characters for every field but keywords, which Apple counts in bytes. */
export function measure(field, value) {
  return field === "keywords" ? Buffer.byteLength(value, "utf8") : [...value].length;
}

export function overLimit(field, value) {
  const size = measure(field, value);
  return size > LIMITS[field] ? `${size} over the ${LIMITS[field]} limit` : null;
}

/** Set one platform's What's New for one locale in a version's notes file. */
export function writeWhatsNew(root, version, platform, locale, value) {
  const file = path.join(root, whatsNewPath(version));
  const doc = fs.existsSync(file) ? readJson(file) : { $schema: "../whats-new.schema.json", version, notes: {} };
  const label = PLATFORM_LABELS[platform];
  doc.notes[locale] = ordered({ ...doc.notes[locale], [label]: value.split("\n") }, Object.values(PLATFORM_LABELS));
  doc.notes = ordered(doc.notes, Object.values(STORE_LOCALES));
  writeJson(file, doc);
}

/** Set one locale's promotional text in the listing. */
export function writePromotionalText(root, locale, value) {
  const file = path.join(root, LISTING);
  const doc = readJson(file);
  (doc.locales[locale] ??= {}).promotionalText = value;
  writeJson(file, doc);
}
