/**
 * The last Home one account saw, kept on the device: the sections, the libraries and each row's
 * first cards. Home paints from it at launch and each row then reads the server.
 */
import { getCachedConfig, type HomeSetup } from "@/services/jellyfinApi";
import type { HomeLayout } from "@/services/uiPreferences";
import { JellyfinItem } from "@/types/jellyfin";
import { logger } from "@/utils/logger";
import { File, Paths } from "expo-file-system";

export const HOME_SNAPSHOT_FILENAME = "home-snapshot.json";
export const HOME_SNAPSHOT_ROW_CARDS = 12;
const WRITE_DELAY_MS = 2000;
/** Rows whose cards describe this minute: held for this run, never written. */
const UNWRITTEN_ROWS: ReadonlySet<string> = new Set(["onNow", "activeRecordings"]);

export interface HomeSnapshot {
  version: 1;
  account: string;
  layout: HomeLayout;
  setup: HomeSetup | null;
  views: JellyfinItem[];
  rows: Record<string, unknown[]>;
}

let doc: HomeSnapshot | null = null;
let loaded = false;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

function snapshotFile(): File {
  return new File(Paths.cache, HOME_SNAPSHOT_FILENAME);
}

function accountKey(): string {
  const { server, userId } = getCachedConfig();
  return server && userId ? `${server}|${userId}` : "";
}

function load(): HomeSnapshot | null {
  if (loaded) return doc;
  loaded = true;
  try {
    const file = snapshotFile();
    if (!file.exists) return doc;
    const raw = JSON.parse(file.textSync()) as Partial<HomeSnapshot> | null;
    if (raw && raw.version === 1 && typeof raw.account === "string" && Array.isArray(raw.views) && raw.rows && typeof raw.rows === "object") {
      doc = { version: 1, account: raw.account, layout: raw.layout === "tomo" ? "tomo" : "jellyfin", setup: raw.setup ?? null, views: raw.views, rows: raw.rows };
    }
  } catch (error) {
    logger.warn("Home snapshot read failed", error, { service: "HomeSnapshot" });
  }
  return doc;
}

function write(): void {
  writeTimer = null;
  if (!doc) return;
  try {
    const rows = Object.fromEntries(Object.entries(doc.rows).filter(([key]) => !UNWRITTEN_ROWS.has(key)));
    const file = snapshotFile();
    if (file.exists) file.delete();
    file.create();
    file.writeSync(JSON.stringify({ ...doc, rows }));
  } catch (error) {
    logger.warn("Home snapshot write failed", error, { service: "HomeSnapshot" });
  }
}

/** The document for the signed-in account and this layout, started empty when the stored one is another's. */
function own(layout: HomeLayout): HomeSnapshot | null {
  const account = accountKey();
  if (!account) return null;
  const stored = load();
  if (!stored || stored.account !== account || stored.layout !== layout) doc = { version: 1, account, layout, setup: null, views: [], rows: {} };
  return doc;
}

function changed(): void {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(write, WRITE_DELAY_MS);
}

function withoutSources<T>(item: T): T {
  if (!item || typeof item !== "object" || !("MediaSources" in item)) return item;
  const { MediaSources: _dropped, ...rest } = item as T & { MediaSources?: unknown };
  return rest as T;
}

/** The stored Home of the signed-in account in this layout, or null. */
export function readHomeSnapshot(layout: HomeLayout): HomeSnapshot | null {
  const stored = load();
  return stored && stored.account === accountKey() && stored.layout === layout ? stored : null;
}

/** A row's stored cards; undefined when the row was never stored. */
export function homeRowSeed<T>(layout: HomeLayout, key: string): T[] | undefined {
  return readHomeSnapshot(layout)?.rows[key] as T[] | undefined;
}

export function saveHomeSetup(layout: HomeLayout, setup: HomeSetup): void {
  const target = own(layout);
  if (!target) return;
  target.setup = setup;
  changed();
}

export function saveHomeViews(layout: HomeLayout, views: JellyfinItem[]): void {
  const target = own(layout);
  if (!target) return;
  target.views = views;
  changed();
}

/** A row's cards as its last server answer gave them; a card is the item itself or holds it as `video`. */
export function saveHomeRow(layout: HomeLayout, key: string, cards: readonly unknown[]): void {
  const target = own(layout);
  if (!target) return;
  target.rows[key] = cards.slice(0, HOME_SNAPSHOT_ROW_CARDS).map((card) => {
    const slim = withoutSources(card);
    if (!slim || typeof slim !== "object" || !("video" in slim)) return slim;
    return { ...slim, video: withoutSources((slim as { video: unknown }).video) };
  });
  changed();
}

/** Forgets what this run read and drops a pending write. */
export function resetHomeSnapshot(): void {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = null;
  doc = null;
  loaded = false;
}
