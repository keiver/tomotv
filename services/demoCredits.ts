/**
 * The demo server's credits: every clip, album, book, photo, show and Live TV source it
 * holds, with its maker, license, source page and picture. The app ships the manifest the
 * server published when it was built (constants/demo-credits.json, `npm run demo-credits`)
 * and asks the server for a newer one when the Media Licenses screen opens.
 */
import bundled from "@/constants/demo-credits.json";
import { logger } from "@/utils/logger";
import { DEMO_SERVER_URL } from "./jellyfin/constants";
import { fetchWithTimeout } from "./jellyfin/http";

export interface DemoCredit {
  library: string;
  title: string;
  by: string;
  year: number | null;
  license: string;
  licenseUrl: string;
  source: string;
  /** The poster, cover or photo the server cut for a list row; null when it has none. */
  image: string | null;
}

export interface DemoCredits {
  /** When the server built the list, ISO 8601 UTC. */
  generated: string;
  items: DemoCredit[];
}

export interface DemoCreditLibrary {
  library: string;
  items: DemoCredit[];
}

export interface DemoLicense {
  license: string;
  licenseUrl: string;
}

export const DEMO_CREDITS_URL = `${DEMO_SERVER_URL}/credits.json`;
const LIBRARY_ORDER = ["Space", "Music", "Books", "Photos", "Shows", "Live TV"];
const FETCH_TIMEOUT_MS = 10000;

export const BUNDLED_DEMO_CREDITS: DemoCredits = parseDemoCredits(bundled) ?? { generated: "", items: [] };

function filled(field: unknown): field is string {
  return typeof field === "string" && field.length > 0;
}

/** One manifest item, or null when a field is missing; a manifest may spell the license fields `licence` and `licenceUrl`. */
function readCredit(value: unknown): DemoCredit | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  const { library, title, by, source } = item;
  const license = item.license ?? item.licence;
  const licenseUrl = item.licenseUrl ?? item.licenceUrl;
  const year = item.year ?? null;
  const image = item.image ?? null;
  if (!filled(library) || !filled(title) || !filled(by) || !filled(license) || !filled(licenseUrl) || !filled(source)) return null;
  if (year !== null && typeof year !== "number") return null;
  if (image !== null && !filled(image)) return null;
  return { library, title, by, year, license, licenseUrl, source, image };
}

/** The manifest when `value` has its full shape, else null. */
export function parseDemoCredits(value: unknown): DemoCredits | null {
  if (typeof value !== "object" || value === null) return null;
  const manifest = value as Record<string, unknown>;
  if (typeof manifest.generated !== "string" || !Array.isArray(manifest.items)) return null;
  const items = manifest.items.map(readCredit);
  return items.every((item) => item !== null) ? { generated: manifest.generated, items } : null;
}

/** The fetched manifest when it was generated after the current one, else the current one. */
export function newerManifest(current: DemoCredits, fetched: DemoCredits | null): DemoCredits {
  return fetched && fetched.generated > current.generated ? fetched : current;
}

/** Items by library, in the order the demo lists them; a library the order does not name comes last. */
export function creditLibraries(items: DemoCredit[]): DemoCreditLibrary[] {
  const libraries = new Map<string, DemoCredit[]>();
  for (const item of items) libraries.set(item.library, [...(libraries.get(item.library) ?? []), item]);
  const rank = (library: string) => (LIBRARY_ORDER.includes(library) ? LIBRARY_ORDER.indexOf(library) : LIBRARY_ORDER.length);
  return [...libraries.entries()].sort(([a], [b]) => rank(a) - rank(b)).map(([library, group]) => ({ library, items: group }));
}

/** The license's short name for a row's edge: its first clause, "CC BY 4.0", "Public domain", "CC0 1.0". */
export function licenseShortName(license: string): string {
  return license
    .split(/[;,]/)[0]
    .replace(/\s+text$/i, "")
    .trim();
}

/** Each license the items name once, with its page, in the order it first appears. */
export function distinctLicenses(items: DemoCredit[]): DemoLicense[] {
  const seen = new Map<string, string>();
  for (const item of items) if (!seen.has(item.license)) seen.set(item.license, item.licenseUrl);
  return [...seen.entries()].map(([license, licenseUrl]) => ({ license, licenseUrl }));
}

/** The server's manifest, or null when it cannot be read; the caller keeps what it has. */
export async function fetchDemoCredits(): Promise<DemoCredits | null> {
  try {
    const response = await fetchWithTimeout(DEMO_CREDITS_URL, { headers: { Accept: "application/json" } }, FETCH_TIMEOUT_MS);
    if (!response.ok) return null;
    return parseDemoCredits(await response.json());
  } catch (error) {
    logger.warn("Demo credits not refreshed", error, { service: "demoCredits" });
    return null;
  }
}
