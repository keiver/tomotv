/**
 * Server recordings on a one-connection provider: the engine learns which providers a recording reads and,
 * at a limit of 1, opens nothing on them.
 */
import { cancelTimer, deleteItem, deleteRecording, fetchInProgressRecording, fetchTimers, readRecordingStart } from "@/services/jellyfinApi";
import { hasResolvedProviders, providerOrigin, recordingProvider, subscribeProviderResolved } from "./jellyfin/providerOrigins";
import { ensureProviderBudget } from "./liveConnectionLimits";
import { getLiveTvPreferences } from "./liveTvPreferences";
import { t } from "@/services/i18n";
import { getRecordingStatus, recordingWindow, refreshRecordingStatus, subscribeRecordingStatus } from "@/services/recordingStatus";
import { hideRefusedRecording } from "@/services/refusedRecordings";
import { showToast } from "@/services/toast";
import type { JellyfinItem, JellyfinTimer } from "@/types/jellyfin";
import { activeRecordTimer, adjacentChannelId, isActiveTimer } from "@/utils/guide";
import { logger } from "@/utils/logger";
import { learnOriginConnectionBudget, LiveProviderFullError, originConnectionLimit, originConnections, originHeld, setOriginRecording, subscribeOriginHolds } from "@keiver/tomo-engine";
import { playlistChannelById, providerStreamsInUse, subscribePlaylistChannels } from "@keiver/tomo-live";

const WARN_AHEAD_MS = 60_000;
const PLAYING_REFRESH_MS = 60_000;
const DRAIN_TIMEOUT_MS = 10_000;
const PENDING_TTL_MS = 120_000;
const POLL_MS = 250;
/** MPEG-TS sync byte: the first byte of a recording that got the stream. */
const TS_SYNC = 0x47;
const START_CHECK_MS = 30_000;

export function channelOrigin(channelId: string | null | undefined): string | null {
  return (channelId && providerOrigin(channelId)) || null;
}

/** Whether a recording held the channel's provider at the engine's last answer. */
export function channelHeld(channelId: string): boolean {
  return originHeld(channelOrigin(channelId));
}

/** The next channel in `direction` whose provider no recording holds; null when every other one is held. */
export function adjacentPlayableChannelId<T extends { Id: string }>(ring: T[], fromId: string, direction: 1 | -1, isHeld: (channelId: string) => boolean = channelHeld): string | null {
  let id: string | null = fromId;
  for (let step = 0; step < ring.length; step++) {
    id = adjacentChannelId(ring, id, direction);
    if (!id || id === fromId) return null;
    if (!isHeld(id)) return id;
  }
  return null;
}

let heldPredicate = (channelId: string) => channelHeld(channelId);

/** `channelHeld` as a value whose identity changes with every hold change, for a screen that skips held channels. */
export function getHeldPredicate(): (channelId: string) => boolean {
  return heldPredicate;
}

export function subscribeHolds(listener: () => void): () => void {
  return subscribeOriginHolds(() => {
    heldPredicate = (channelId: string) => channelHeld(channelId);
    listener();
  });
}

/** Recording now, or inside its padded span. */
function holdsNow(timer: JellyfinTimer, nowMs: number): boolean {
  if (!isActiveTimer(timer)) return false;
  if (timer.Status === "InProgress") return true;
  const { startMs, endMs } = recordingWindow(timer);
  return startMs <= nowMs && nowMs < endMs;
}

/** The providers a recording holds at `nowMs`. */
export function recordingOrigins(timers: JellyfinTimer[], nowMs: number): Set<string> {
  const origins = new Set<string>();
  for (const timer of timers) {
    const originKey = channelOrigin(timer.ChannelId);
    if (originKey && holdsNow(timer, nowMs)) origins.add(originKey);
  }
  return origins;
}

/** The next moment the held providers or a warning change by themselves; null when nothing is ahead. */
export function nextHoldEdge(timers: JellyfinTimer[], nowMs: number): number | null {
  let next: number | null = null;
  const consider = (edge: number) => {
    if (Number.isFinite(edge) && edge > nowMs && (next === null || edge < next)) next = edge;
  };
  for (const timer of timers) {
    if (!isActiveTimer(timer) || !channelOrigin(timer.ChannelId)) continue;
    const { startMs, endMs } = recordingWindow(timer);
    consider(startMs - WARN_AHEAD_MS);
    consider(startMs);
    consider(endMs);
  }
  return next;
}

/** A timer can be the first use of a channel. Resolve it without opening it, including its saved limit. */
async function resolveRecordingOrigin(channelId: string): Promise<string | null> {
  const row = playlistChannelById(channelId);
  if (row) return row.originKey;
  const provider = await recordingProvider(channelId);
  if (!provider) return null;
  await ensureProviderBudget(provider.originKey, provider.source);
  if (channelOrigin(channelId) !== provider.originKey) throw new Error("Recording provider changed during resolution");
  return provider.originKey;
}

/** Whether a recording on the channel takes its provider's only connection. */
export async function recordsOnOneConnection(channelId: string): Promise<boolean> {
  const originKey = await resolveRecordingOrigin(channelId);
  return !!originKey && (await oneConnection(channelId, originKey));
}

/** Each provider's limit as its account API stated it this session. */
const statedLimits = new Map<string, number>();

/** The viewer's limit, else the engine's, else the provider's account API, whose 1 the engine then learns. */
async function oneConnection(channelId: string, originKey = channelOrigin(channelId)): Promise<boolean> {
  if (!originKey) return false;
  if (originConnectionLimit(originKey) === 1) return true;
  const budget = (await originConnections(originKey))?.budget ?? null;
  if (budget !== null) return budget === 1;
  const row = playlistChannelById(channelId);
  if (!row) return false;
  let stated = statedLimits.get(originKey);
  if (stated === undefined) {
    stated = (await providerStreamsInUse(row.streamUrl, row.headers))?.max;
    if (stated === undefined) return false;
    statedLimits.set(originKey, stated);
  }
  if (stated !== 1) return false;
  await learnOriginConnectionBudget(originKey, 1);
  return true;
}

let pushed = new Set<string>();
// Origins with a hold or clear in flight to the engine, so a second sync does not issue the same call twice.
const inflight = new Map<string, Promise<unknown>>();
const pending = new Map<string, number>();
const warned = new Set<string>();
/** One-connection providers let go at a scheduled recording's warning, with the timer that starts on them. */
const leading = new Map<string, JellyfinTimer>();
/** Providers whose new recording is being checked for the stream, with the run that checks it. */
const checking = new Map<string, { run: number; timer: JellyfinTimer }>();
let checkRun = 0;
const checkListeners = new Set<() => void>();
let edgeTimer: ReturnType<typeof setTimeout> | null = null;

function clearEdge(): void {
  if (edgeTimer) clearTimeout(edgeTimer);
  edgeTimer = null;
}

let checkVersion = 0;

function notifyChecks(): void {
  checkVersion += 1;
  for (const listener of checkListeners) listener();
}

export function getRecordingCheckVersion(): number {
  return checkVersion;
}

/** Tells the engine each provider a recording starts or stops holding, warns a minute ahead, and arms the next edge. */
export function syncRecordingHolds(nowMs = Date.now()): void {
  const { active, running } = getRecordingStatus();
  const runningOrigins = new Set(running.map((timer) => channelOrigin(timer.ChannelId)).filter((key): key is string => !!key));
  for (const [originKey, atMs] of pending) {
    if (runningOrigins.has(originKey) || nowMs - atMs >= PENDING_TTL_MS) pending.delete(originKey);
  }

  const next = recordingOrigins(active, nowMs);
  for (const [originKey, timer] of leading) {
    const live = active.find((candidate) => candidate.Id === timer.Id);
    if (!live || !isActiveTimer(live) || nowMs >= recordingWindow(live).endMs) {
      leading.delete(originKey);
      continue;
    }
    if (!holdsNow(live, nowMs)) {
      next.add(originKey);
      continue;
    }
    // Let go at the warning, so this device was the reader: the started recording is checked for the stream.
    leading.delete(originKey);
    if (!checking.has(originKey)) void checkRecording(originKey, live);
  }
  for (const originKey of pending.keys()) next.add(originKey);
  for (const originKey of checking.keys()) next.add(originKey);
  for (const originKey of next) {
    if (pushed.has(originKey) || inflight.has(originKey)) continue;
    const starting = pending.has(originKey) || checking.has(originKey) ? null : active.find((timer) => channelOrigin(timer.ChannelId) === originKey && holdsNow(timer, nowMs));
    pushHold(originKey, starting ?? null);
  }
  for (const originKey of [...pushed]) {
    if (!next.has(originKey) && !inflight.has(originKey)) pushClear(originKey);
  }

  for (const timer of active) {
    if (!isActiveTimer(timer) || timer.Status === "InProgress" || warned.has(timer.Id)) continue;
    const originKey = channelOrigin(timer.ChannelId);
    const { startMs } = recordingWindow(timer);
    if (!originKey || nowMs < startMs - WARN_AHEAD_MS || nowMs >= startMs) continue;
    warned.add(timer.Id);
    void oneConnection(timer.ChannelId ?? "").then(async (one) => {
      if (!one) return;
      showToast({ title: t("player.limitedConnections"), message: t("liveTv.recordingSoon").replace("{channel}", timer.ChannelName ?? timer.Name) });
      if (((await originConnections(originKey))?.active ?? 0) === 0) return;
      leading.set(originKey, timer);
      syncRecordingHolds();
    });
  }

  clearEdge();
  const edges = [nextHoldEdge(active, nowMs), ...[...pending.values()].map((atMs) => atMs + PENDING_TTL_MS)].filter((edge): edge is number => edge !== null && Number.isFinite(edge));
  if (edges.length > 0) edgeTimer = setTimeout(() => syncRecordingHolds(), Math.max(0, Math.min(...edges) - nowMs));
}

/** Holds the provider; a scheduled recording that starts while this device reads it is checked for the stream. */
async function holdOrigin(originKey: string, starting: JellyfinTimer | null): Promise<void> {
  if (starting?.ChannelId) await oneConnection(starting.ChannelId);
  const before = starting ? await originConnections(originKey) : null;
  await setOriginRecording(originKey, true);
  if (!starting || !before || before.active === 0 || before.budget !== 1) return;
  void checkRecording(originKey, starting);
}

// The engine resolves setOriginRecording even when it could not apply the change, so its own held state, not the
// promise settling, decides whether the push took. A hold it did not take, or a clear it did not apply, is left
// for the next sync to retry.
function reconcilePushed(originKey: string): void {
  if (originHeld(originKey)) pushed.add(originKey);
  else pushed.delete(originKey);
}

/** Pushes a hold to the engine and records it as pushed only if the engine then reports the origin held; else the next sync retries. */
function pushHold(originKey: string, starting: JellyfinTimer | null): void {
  const task = holdOrigin(originKey, starting)
    .catch((error) => logger.warn("Recording hold push failed", error, { service: "RecordingHold" }))
    .finally(() => {
      inflight.delete(originKey);
      reconcilePushed(originKey);
    });
  inflight.set(originKey, task);
}

/** Clears a hold on the engine and drops it from pushed only if the engine then reports the origin free; else it stays and the next sync retries. */
function pushClear(originKey: string): void {
  const task = setOriginRecording(originKey, false)
    .catch((error) => logger.warn("Recording hold clear failed", error, { service: "RecordingHold" }))
    .finally(() => {
      inflight.delete(originKey);
      reconcilePushed(originKey);
    });
  inflight.set(originKey, task);
}

/** Resolve each unseen recording independently. Return IDs known to use a different
 * protocol so a hardware recording doesn't block HTTP providers. */
async function identifyRecordings(): Promise<Set<string>> {
  const { running } = getRecordingStatus();
  const nonHttp = new Set<string>();
  const missing = new Set(running.map((timer) => timer.ChannelId).filter((id): id is string => !!id && !channelOrigin(id)));
  await Promise.all(
    [...missing].map(async (id) => {
      try {
        if (!(await resolveRecordingOrigin(id))) nonHttp.add(id);
      } catch {
        // Other timers can still establish real holds. Never invent a hold that revokes playback.
        logger.debug("Recording provider unresolved", { service: "RecordingHold", channelId: id });
      }
    }),
  );
  return nonHttp;
}

/** The first request can be the one that identifies a recording's provider. Wait for the native hold. */
async function ensureRecordingHold(originKey: string): Promise<void> {
  if (!getRecordingStatus().running.length) {
    await inflight.get(originKey);
    return;
  }
  // Check the local broker only. An unrelated unlimited provider never waits on Jellyfin.
  if (originConnectionLimit(originKey) !== 1 && (await originConnections(originKey))?.budget !== 1) return;
  const nonHttp = await identifyRecordings();
  syncRecordingHolds();
  await inflight.get(originKey);
  // Re-read after the await: a recording may have ended or its channel may have arrived meanwhile.
  const { running, active } = getRecordingStatus();
  if (running.some(({ ChannelId }) => !ChannelId || (!channelOrigin(ChannelId) && !nonHttp.has(ChannelId)))) {
    throw new LiveProviderFullError("Cannot confirm a free connection while a recording's provider is unknown");
  }
  // The native bridge can resolve without taking a hold. Leave the next read free to retry it.
  if (!originHeld(originKey) && recordingOrigins(active, Date.now()).has(originKey)) {
    throw new Error("Could not confirm the recording hold on the provider");
  }
}

export function watchRecordingHolds(): () => void {
  const update = () => {
    syncRecordingHolds();
    if (!hasResolvedProviders() || !getRecordingStatus().running.some((timer) => timer.ChannelId && !channelOrigin(timer.ChannelId))) return;
    if (Object.values(getLiveTvPreferences().connectionLimits).includes(1)) {
      void identifyRecordings()
        .then(() => syncRecordingHolds())
        .catch((error) => logger.warn("Recording provider lookup failed", error, { service: "RecordingHold" }));
    }
  };
  const stopStatus = subscribeRecordingStatus(update);
  const stopProviders = subscribeProviderResolved(ensureRecordingHold);
  const stopPlaylists = subscribePlaylistChannels(() => syncRecordingHolds());
  update();
  return () => {
    stopStatus();
    stopProviders();
    stopPlaylists();
    clearEdge();
  };
}

/** While a channel on a one-connection provider plays, timers made on another device are read every minute. */
export function watchRecordingsWhilePlaying(channelId: string): () => void {
  // Playback may identify the provider after the screen mounts. Check the current key on each tick.
  const timer = setInterval(() => {
    void oneConnection(channelId).then((one) => (one ? refreshRecordingStatus() : undefined));
  }, PLAYING_REFRESH_MS);
  return () => clearInterval(timer);
}

/**
 * The timer recording on the channel's provider now, including one still starting; null when none is.
 * A hook passes the status and check version it read, so a memoizing compiler recomputes when either moves.
 */
export function heldRecording(channelId: string, status = getRecordingStatus(), _checkVersion = checkVersion, nowMs = Date.now()): JellyfinTimer | null {
  const originKey = channelOrigin(channelId);
  if (!originKey) return null;
  const { running, active } = status;
  return [...running, ...active].find((timer) => channelOrigin(timer.ChannelId) === originKey && holdsNow(timer, nowMs)) ?? checking.get(originKey)?.timer ?? null;
}

/** Whether a recording holds the channel's provider, as the engine answers now. */
export async function isChannelHeld(channelId: string): Promise<boolean> {
  const originKey = channelOrigin(channelId);
  if (!originKey) return false;
  return (await originConnections(originKey))?.held ?? originHeld(originKey);
}

/** Whether the recording on the channel's provider is still being checked for the stream. */
export function recordingChecking(channelId: string): boolean {
  const originKey = channelOrigin(channelId);
  return !!originKey && checking.has(originKey);
}

export function subscribeRecordingChecks(listener: () => void): () => void {
  checkListeners.add(listener);
  return () => checkListeners.delete(listener);
}

/** A recording already reads the provider's only connection. */
export class AnotherRecordingError extends Error {}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Reservation {
  /** The slot is free and the timer may be written; false when the viewer cancelled or the span ended first. */
  free: boolean;
  /** Drops the hold when no timer was written. */
  release: () => void;
}

/**
 * Ends this device's reads on a one-connection provider, then waits for it to count the slot free; null for any other
 * provider. Throws AnotherRecordingError rather than wait out a recording.
 */
export async function reserveForRecording(channelId: string, options: { signal?: AbortSignal; endMs?: number } = {}): Promise<Reservation | null> {
  const endMs = options.endMs ?? Number.POSITIVE_INFINITY;
  const stillWanted = () => !options.signal?.aborted && Date.now() < endMs;
  const cancelled = { free: false, release: () => {} };
  if (!stillWanted()) return cancelled;
  let originKey: string | null;
  try {
    originKey = await resolveRecordingOrigin(channelId);
  } catch (error) {
    if (Object.values(getLiveTvPreferences().connectionLimits).includes(1)) throw error;
    logger.warn("Recording provider unresolved, no one-connection limit is set", error, { service: "RecordingHold", channelId });
    originKey = null;
  }
  const needsSlot = !!originKey && (await oneConnection(channelId, originKey));
  const current = needsSlot ? await recordingToReplace(channelId) : null;
  if (!stillWanted()) return cancelled;
  if (!originKey || !needsSlot) return null;
  if (current) throw new AnotherRecordingError();
  // The mark holds the provider for as long as the wait runs; its TTL starts once the timer is written.
  pending.set(originKey, Number.POSITIVE_INFINITY);
  syncRecordingHolds();
  const release = () => {
    pending.delete(originKey);
    syncRecordingHolds();
  };
  try {
    await inflight.get(originKey);
    await waitForSlot(channelId, originKey, stillWanted);
  } catch (error) {
    release();
    throw error;
  }
  const free = stillWanted();
  if (free) pending.set(originKey, Date.now());
  else release();
  return { free, release };
}

/** Until this device's reads on the provider have closed, then until the provider counts a stream free. */
async function waitForSlot(channelId: string, originKey: string, stillWanted: () => boolean): Promise<void> {
  const waiting = () => stillWanted() && !heldRecording(channelId);
  while (waiting()) {
    const connections = await originConnections(originKey);
    if (!connections?.held) throw new Error("Could not confirm the recording hold on the provider");
    if (connections.active === 0) break;
    await wait(POLL_MS);
  }
  await waitForProviderFree(channelId, waiting);
  if (stillWanted() && heldRecording(channelId)) throw new AnotherRecordingError();
}

/**
 * Resolves once the channel's provider counts a stream free, read through its account API with no stream opened, so
 * the recorder never opens into a stream the provider still counts and saves its refusal. At once for a provider
 * without that API; a provider whose API answered keeps being asked through a failed read.
 */
async function waitForProviderFree(channelId: string, stillWanted: () => boolean): Promise<void> {
  const row = playlistChannelById(channelId);
  if (!row) return;
  let answered = false;
  while (stillWanted()) {
    const streams = await providerStreamsInUse(row.streamUrl, row.headers);
    if (streams ? streams.active < streams.max : !answered && !statedLimits.has(row.originKey)) return;
    answered = true;
    await wait(POLL_MS);
  }
}

/** The live timer on a channel now, the one a write just made. */
async function currentTimer(channelId: string, programId?: string): Promise<JellyfinTimer | null> {
  return activeRecordTimer(await fetchTimers(), { programId, channelId }, Date.now());
}

/** Observe the original timer only. A recording can appear before FFmpeg flushes its first packet. */
export async function checkNewRecording(channelId: string, programId?: string): Promise<void> {
  const originKey = channelOrigin(channelId);
  if (!originKey) return;
  try {
    const timer = await currentTimer(channelId, programId);
    if (timer) await checkRecording(originKey, timer);
  } catch (error) {
    logger.warn("New recording timer read failed", error, { service: "RecordingHold" });
  }
}

async function readsVideo(itemId: string): Promise<boolean> {
  return (await readRecordingStart(itemId))[0] === TS_SYNC;
}

/** Startup checks are read-only, including when another device stops the recording during a read. */
async function checkRecording(originKey: string, timer: JellyfinTimer): Promise<void> {
  const run = ++checkRun;
  const mine = () => checking.get(originKey)?.run === run;
  checking.set(originKey, { run, timer });
  notifyChecks();
  syncRecordingHolds();
  const deadline = Math.min(recordingWindow(timer).endMs, Date.now() + START_CHECK_MS);
  try {
    while (mine() && Date.now() < deadline) {
      const live = (await fetchTimers()).find((candidate) => candidate.Id === timer.Id);
      if (!live || !holdsNow(live, Date.now()) || !mine()) return;
      if (live.Status === "InProgress") {
        const item = await fetchInProgressRecording(timer.Id);
        if (item && (await readsVideo(item.Id))) return;
      }
      await wait(1_000);
    }
  } catch (error) {
    logger.warn("Recording check failed", error, { service: "RecordingHold" });
  } finally {
    if (mine()) await refreshRecordingStatus().catch((error) => logger.warn("Recording status read failed", error, { service: "RecordingHold" }));
    if (mine()) {
      checking.delete(originKey);
      notifyChecks();
      syncRecordingHolds();
    }
  }
}

/** The recording on the channel's provider once its startup check ends; null when there is none to play. */
export async function recordingWhenReady(channelId: string): Promise<JellyfinItem | null> {
  if (recordingChecking(channelId)) {
    await new Promise<void>((resolve) => {
      const stop = subscribeRecordingChecks(() => {
        if (recordingChecking(channelId)) return;
        stop();
        resolve();
      });
    });
  }
  const timer = heldRecording(channelId);
  return timer ? fetchInProgressRecording(timer.Id) : null;
}

/** Ends the check on the channel's provider: its recording was stopped on purpose. */
export function stopRecordingCheck(channelId: string): void {
  const originKey = channelOrigin(channelId);
  if (!originKey || !checking.delete(originKey)) return;
  notifyChecks();
}

/** The recording the timer is writing, to play instead of the held channel; null while it has none. */
export async function recordingInProgress(timer: JellyfinTimer): Promise<JellyfinItem | null> {
  return fetchInProgressRecording(timer.Id);
}

/** How long a one-connection channel keeps opening again on the provider's refusal before its error shows. */
export const ADMIT_WAIT_MS = 20_000;

let admitting: string | null = null;
let admittingSince = 0;

/** The channel to open again on every refusal until it plays, for at most ADMIT_WAIT_MS from its first admit. */
export function admitUntilPlaying(channelId: string | null, nowMs = Date.now()): void {
  if (channelId !== admitting) admittingSince = nowMs;
  admitting = channelId;
}

/**
 * Before a channel opens, from one read of the engine's counts: true when a recording holds its provider. Otherwise a channel
 * on a one-connection provider opens again on every refusal until it plays: the slot is this device's to wait for.
 */
export async function admitOnOneConnection(channelId: string): Promise<boolean> {
  const originKey = channelOrigin(channelId);
  if (!originKey) return false;
  const connections = await originConnections(originKey);
  if (connections?.held ?? originHeld(originKey)) return true;
  if (originConnectionLimit(originKey) === 1 || connections?.budget === 1) admitUntilPlaying(channelId);
  return false;
}

export function isAdmitting(channelId: string, nowMs = Date.now()): boolean {
  return admitting === channelId && nowMs - admittingSince < ADMIT_WAIT_MS;
}

/**
 * A recording whose file is a provider's refusal: its file is deleted where the account may, else its entry is dropped
 * and hidden, since the server adds the file back on its next folder refresh.
 */
export async function clearRefusedRecording(itemId: string): Promise<void> {
  try {
    await deleteItem(itemId);
    return;
  } catch (error) {
    logger.info("Refused recording kept on disk, entry dropped", { service: "RecordingHold", itemId, error: String(error) });
  }
  hideRefusedRecording(itemId);
  await deleteRecording(itemId).catch((error) => logger.warn("Refused recording entry drop failed", error, { service: "RecordingHold" }));
}

/** Stops a recording; once the server has written its file out, a refusal is cleared. */
export async function cancelRecording(timerId: string): Promise<void> {
  const item = await fetchInProgressRecording(timerId).catch(() => null);
  if (!item) {
    await cancelTimer(timerId, undefined, true);
    return;
  }
  await cancelTimer(timerId, item.Id);
  void clearIfRefused(item.Id, timerId);
}

async function clearIfRefused(itemId: string, timerId: string): Promise<void> {
  try {
    while (await fetchInProgressRecording(timerId)) await wait(POLL_MS);
    if (!(await readsVideo(itemId))) await clearRefusedRecording(itemId);
  } catch (error) {
    logger.warn("Stopped recording read failed", error, { service: "RecordingHold" });
  }
}

/** The recording a new one on the channel's one-connection provider would have to replace; null when there is none. */
export async function recordingToReplace(channelId: string): Promise<JellyfinTimer | null> {
  if (getRecordingStatus().running.length) await identifyRecordings();
  return heldRecording(channelId);
}

/** Stops the recording and lets its provider's hold go, so a new recording can take its own. */
export async function stopRecording(timer: JellyfinTimer, channelId: string): Promise<void> {
  stopRecordingCheck(channelId);
  await cancelRecording(timer.Id);
  try {
    await refreshRecordingStatus();
  } catch (error) {
    logger.warn("Recording status read failed", error, { service: "RecordingHold" });
  }
  syncRecordingHolds();
  await inflight.get(channelOrigin(channelId) ?? "");
}

/** Stops the recording; resolves once its provider is free for the channel asked for. */
export async function stopRecordingAndPlay(timer: JellyfinTimer, channelId: string): Promise<void> {
  await stopRecording(timer, channelId);
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  while (Date.now() < deadline && (await isChannelHeld(channelId))) await wait(POLL_MS);
  admitUntilPlaying(null);
  admitUntilPlaying(channelId);
}

export function resetRecordingHoldsForTests(): void {
  clearEdge();
  pushed = new Set();
  inflight.clear();
  pending.clear();
  warned.clear();
  leading.clear();
  statedLimits.clear();
  checking.clear();
  checkListeners.clear();
  admitting = null;
}
