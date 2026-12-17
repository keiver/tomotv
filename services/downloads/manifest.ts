/**
 * manifest.ts
 *
 * The record of what is on the device, held as one JSON file beside the media.
 *
 * A file rather than SecureStore: iOS caps a keychain value's practical size, and this grows
 * with the library. Each entry carries the whole Jellyfin item, so the Downloads screen and
 * offline playback need no server at all, which is the point of the feature.
 */

import type { JellyfinVideoItem } from "@/types/jellyfin";
import type { ConversionRung } from "./convert";
import { logger } from "@/utils/logger";
import { writeAsStringAsync } from "expo-file-system/legacy";
import { downloadsSupported, ensureDownloadsRoot, manifestFile, resolveItemFile } from "./paths";

export type DownloadState = "queued" | "downloading" | "repackaging" | "paused" | "ready" | "failed";

/**
 * No resume handle is stored here, on purpose.
 *
 * `DownloadTask.savable()` carries the request headers, the URL and iOS's opaque resume blob
 * (NetworkTasks.ts:388), and the access token is inside all three: the header directly, the
 * stream URL as `ApiKey`, and the blob as an archived copy of the original request. This file
 * is plaintext in the app container while the token otherwise lives only in SecureStore, so
 * the manager holds resume state in memory for the life of the process and a paused transfer
 * restarts after a relaunch.
 */
export interface DownloadEntry {
  itemId: string;
  /** `file://` URI of the finished media, or of the file being written into. */
  fileUri: string;
  artworkUri: string | null;
  bytesWritten: number;
  /** -1 when neither the item nor the server declared a size. */
  totalBytes: number;
  state: DownloadState;
  error?: string;
  addedAt: number;
  /** A resume position played with no server to tell; replayed by offlineProgress. */
  pendingProgress?: { ticks: number; played: boolean; at: number };
  /**
   * The container this came down with, recorded at enqueue rather than guessed from the item.
   * An album downloaded whole is one row on the Downloads screen instead of twenty; a single
   * item downloaded on its own has none and stands alone.
   */
  group?: { id: string; name: string };
  /**
   * The file on disk is an MP4 this app wrote, not the container the server holds. Every
   * codec and subtitle fact for playback comes off the local file from here, because
   * the item's Jellyfin metadata still describes the source.
   */
  repackaged?: boolean;
  /** The source a rewrap replaced, deleted only after the manifest naming the rewrap is on disk. */
  replacedFileUri?: string;
  /**
   * The source itself can never become an MP4 this app writes (VP9 video, image
   * subtitles, no carryable audio). Set once and never retried; a decline this build
   * could undo on the next one leaves it unset so the heal sweep picks the file up.
   */
  repackageDeclined?: boolean;
  /** Re-encoded by the server at this rung on the way down: `item` describes the MP4 that lands. */
  converted?: ConversionRung;
  /** The subtitle stream a conversion burns into the picture: the shown track, when it is PGS, DVD or DVB. */
  burnedSubtitle?: number;
  /** Bounds the heal sweep, so a file that fails every time stops being retried. */
  repackageAttempts?: number;
  /**
   * Source stream indices of the subtitle tracks the MP4 carries, in its own track order.
   * The player reports a selection by position, and this is what turns that back into a
   * Jellyfin stream index.
   */
  subtitleStreamIndices?: number[];
  /** Which of those are bitmap tracks, carried as empty tx3g and drawn by the app. */
  imageSubtitleIndices?: number[];
  /** The full item: the list, the queue and the player all read it instead of the server. */
  item: JellyfinVideoItem;
}

type Manifest = Record<string, DownloadEntry>;

/**
 * Progress arrives at 10 Hz per transfer (the native delegate's own throttle,
 * FileSystemDownloadTask.swift:334). Serialising the whole manifest and writing it on every
 * tick put a growing synchronous file write on the JS thread twenty times a second, so
 * position updates stay in memory and the file is written on this interval instead.
 */
const WRITE_INTERVAL_MS = 2000;

let entries: Manifest = {};
let loading: Promise<Manifest> | null = null;
// Serialized so two whole-file writes can never interleave.
let writeChain: Promise<boolean> | null = null;
let lastWriteLanded = true;
let pendingWrite: ReturnType<typeof setTimeout> | null = null;
let batchDepth = 0;
let batchDirty = false;

/**
 * Coalesces the burst writes inside `run` (a folder enqueue's puts) into one at the end;
 * state transitions still land at once.
 */
export async function withManifestBatch<T>(run: () => Promise<T>): Promise<T> {
  batchDepth += 1;
  try {
    return await run();
  } finally {
    batchDepth -= 1;
    if (batchDepth === 0 && batchDirty) writeNow();
  }
}

/** Reads the manifest once per launch. A missing or unparseable file starts empty. */
export function loadManifest(): Promise<Manifest> {
  // A promise, not a boolean: a second caller during the read used to be handed the still
  // empty object and conclude nothing was downloaded.
  if (loading) return loading;
  loading = (async () => {
    if (!downloadsSupported()) return entries;
    try {
      const file = manifestFile();
      if (!file.exists) return entries;
      const parsed = JSON.parse(await file.text());
      // Merged, not assigned: an entry added while the read was in flight must survive it.
      if (parsed && typeof parsed === "object") entries = { ...(parsed as Manifest), ...entries };
    } catch (error) {
      logger.warn("Downloads manifest unreadable, starting empty", error, { service: "Downloads" });
    }
    return entries;
  })();
  return loading;
}

export function manifestEntries(): DownloadEntry[] {
  return Object.values(entries);
}

export function manifestEntry(itemId: string): DownloadEntry | undefined {
  return entries[itemId];
}

/**
 * The one thing playback asks: is this item on disk and complete?
 *
 * The path is rebuilt and the file is stat-ed rather than trusted. A stored URI outlives the
 * container it was written in, and handing playback a dead path costs a stalled session
 * instead of an immediate fall back to the server.
 */
export function readyFileUri(itemId: string): string | null {
  const entry = entries[itemId];
  if (entry?.state !== "ready") return null;
  const file = resolveItemFile(itemId, entry.fileUri);
  return file.exists ? file.uri : null;
}

export function putEntry(entry: DownloadEntry): void {
  entries[entry.itemId] = entry;
  scheduleWrite("burst");
}

/**
 * `soon` marks a change worth an immediate write (a state transition). Byte counts pass
 * false and ride the next interval.
 */
export function patchEntry(itemId: string, patch: Partial<DownloadEntry>, soon = true): DownloadEntry | undefined {
  const current = entries[itemId];
  if (!current) return undefined;
  const next = { ...current, ...patch };
  entries[itemId] = next;
  scheduleWrite(soon ? "transition" : "interval");
  return next;
}

export function removeEntry(itemId: string): void {
  delete entries[itemId];
  scheduleWrite("transition");
}

/** Drops the in-memory manifest without touching disk. Remove All, and the tests. */
export function resetManifestCache(): void {
  entries = {};
  loading = null;
  if (pendingWrite) clearTimeout(pendingWrite);
  pendingWrite = null;
  batchDirty = false;
  lastWriteLanded = true;
}

/** A burst is a batched enqueue's put; a transition (pause, ready, failed, removal) is worth
 *  landing at once even inside a batch; byte counts ride the interval. */
function scheduleWrite(urgency: "burst" | "transition" | "interval" = "transition"): void {
  if (batchDepth > 0 && urgency !== "transition") {
    batchDirty = true;
    return;
  }
  if (urgency !== "interval") {
    if (pendingWrite) {
      clearTimeout(pendingWrite);
      pendingWrite = null;
    }
    writeNow();
    return;
  }
  if (pendingWrite) return;
  pendingWrite = setTimeout(() => {
    pendingWrite = null;
    writeNow();
  }, WRITE_INTERVAL_MS);
}

function writeNow(): void {
  batchDirty = false;
  const snapshot = JSON.stringify(entries);
  const run = (writeChain ?? Promise.resolve(true))
    .then(async () => {
      await ensureDownloadsRoot();
      // Legacy module: its write is async and atomic, where File.write blocks the JS thread.
      await writeAsStringAsync(manifestFile().uri, snapshot);
      return true;
    })
    .catch((error) => {
      logger.warn("Downloads manifest write failed", error, { service: "Downloads" });
      return false;
    });
  writeChain = run;
  void run.then((landed) => {
    lastWriteLanded = landed;
    if (writeChain === run) writeChain = null;
  });
}

/** Waits for the manifest's newest write, running any interval write still pending. False when that write failed. */
export async function flushManifest(): Promise<boolean> {
  if (pendingWrite || batchDirty) {
    if (pendingWrite) clearTimeout(pendingWrite);
    pendingWrite = null;
    writeNow();
  }
  return writeChain ? await writeChain : lastWriteLanded;
}
