/** Multiview's live tiles: the main at playback priority, satellites at ring priority, opened one at a time. */
import {
  engineLog,
  engineProgress,
  isConnectionBudgetFailure,
  LiveProviderFullError,
  nativeEmits,
  originConnectionLimit,
  originConnections,
  setLiveSessionPriority,
  setLiveWindow,
  stopLocalRemux,
  subscribeEngineFailure,
  subscribeEngineStage,
  subscribeEngineThroughput,
  subscribeOriginConnectionBudget,
} from "@keiver/tomo-engine";
import { AppState } from "react-native";
import { requiresSession } from "./channelOrigin";
import { startChannelSession } from "./channelSession";
import { liveChannels } from "./config";
import { setMultiviewFrameHold } from "./liveFrames";
import type { HotChannel, RingSession } from "./liveRing";
import { isPlaybackHeldBesides, MULTIVIEW_PLAYBACK_OWNER, onPlaybackHoldChange } from "./playbackHold";
import { playlistChannelById } from "./playlistChannels";

/** A tile session's window: disk, not playback, is what it bounds. */
export const LIVE_TILE_WINDOW_SECONDS = 20;
const PLAYING_WINDOW_SECONDS = 300;
/** Opens start this far apart, so tile opens never land as a burst. */
export const LIVE_TILE_OPEN_SPACING_MS = 1_000;
/** The main kept this long after playback takes the hold, so the player opening it can take its session. */
export const LIVE_TILE_HANDOFF_GRACE_MS = 5_000;

interface Tile {
  channelId: string;
  details: unknown;
  url: string;
  token: string;
  ready: boolean;
  originKey?: string;
  unsubscribe: () => void;
}

/** The channels on screen, the main first. */
let order: string[] = [];
const tiles = new Map<string, Tile>();
const starting = new Set<string>();
/** A recording, frame grab or player outside the grid may hold the last slot. */
const refused = new Set<string>();
let capacityTimer: ReturnType<typeof setTimeout> | null = null;
/** Failed tiles wait for their retry or a change in the grid. */
const failed = new Set<string>();
/** Dropped for memory: back once the main or the set changes. */
const dropped = new Set<string>();
/** Never a satellite while multiview is open: the channel needs a server open, or the engine cannot take it. */
const unavailable = new Set<string>();
/** Spots the viewer filled: opened as the player opens a channel. */
let chosen = new Set<string>();
/** The player plays the main: it is never opened as a tile, and a main tile waits only for the player to take it. */
let mainInPlayer = false;
let mainGrace: ReturnType<typeof setTimeout> | null = null;
/** The channel the player played until the sound moved: it hands that session back, so no tile opens it meanwhile. */
let handingBack: string | null = null;
let handBackGrace: ReturnType<typeof setTimeout> | null = null;
/** Playback other than multiview's own player holds the link. */
let linkHeld = false;
let foreground = true;
/** Each channel's provider, read off its resolve, so a provider with no room is known before the next open. */
const knownOrigins = new Map<string, string>();
let generation = 0;
/** The generation whose open loop is running. */
let openingFor: number | null = null;
/** A tile that failed is tried again after each of these, then left failed until the main or the set changes. */
export const LIVE_TILE_MAIN_RETRY_MS = [5_000, 15_000, 45_000] as const;
const retries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
let holdGrace: ReturnType<typeof setTimeout> | null = null;
let version = 0;
const listeners = new Set<() => void>();
let wired = false;

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function originKeyOf(channelId: string, details?: unknown): string | undefined {
  const channels = liveChannels();
  const fromItem = details !== undefined ? channels.originKey?.(details) : undefined;
  return fromItem ?? knownOrigins.get(channelId) ?? playlistChannelById(channelId)?.originKey ?? tiles.get(channelId)?.originKey;
}

function main(): string | undefined {
  return order[0];
}

/** The channels that should be live now, in open order. */
function wanted(): string[] {
  if (!foreground || order.length === 0 || isPlaybackHeldBesides(MULTIVIEW_PLAYBACK_OWNER)) return [];
  const live = (channelId: string) => !failed.has(channelId) && !refused.has(channelId);
  const head = main()!;
  // A spot the viewer filled is theirs to spend a server open or a tuner on; the others never are.
  const mayOpen = (channelId: string) => chosen.has(channelId) || (!unavailable.has(channelId) && !requiresSession(channelId));
  // Reserve the sound spot even while the inline player owns it or it is retrying.
  const mainKey = originKeyOf(head);
  const counts = new Map<string, number>();
  if (mainKey && (!failed.has(head) || retries.get(head)?.timer !== undefined || mainInPlayer)) counts.set(mainKey, 1);
  const result = live(head) && !mainInPlayer ? [head] : [];
  // A retry must not displace a healthy satellite if the limit fell while it waited.
  const satellites = order.slice(1).sort((a, b) => Number(tiles.has(b)) - Number(tiles.has(a)));
  for (const id of satellites) {
    if (!live(id) || dropped.has(id) || !mayOpen(id) || id === handingBack) continue;
    const key = originKeyOf(id);
    if (key) {
      const limit = originConnectionLimit(key);
      const used = counts.get(key) ?? 0;
      if (limit !== null && used >= limit) continue;
      counts.set(key, used + 1);
    }
    result.push(id);
  }
  return result;
}

function priorityOf(channelId: string): "playback" | "ring" {
  return channelId === main() ? "playback" : "ring";
}

function waitForCapacity(channelId: string): void {
  refused.add(channelId);
  scheduleCapacityCheck();
}

/** Check the local broker only. Resume one waiting tile per provider when a slot is available. */
function scheduleCapacityCheck(): void {
  if (capacityTimer || !foreground || linkHeld || !order.some((id) => refused.has(id) && originKeyOf(id))) return;
  const mine = generation;
  capacityTimer = setTimeout(async () => {
    capacityTimer = null;
    const checked = new Set<string>();
    for (const id of order) {
      if (!refused.has(id)) continue;
      const key = originKeyOf(id);
      if (!key || checked.has(key)) continue;
      checked.add(key);
      const state = await originConnections(key);
      if (mine !== generation) return;
      if (!state || state.held || (state.budget !== null && state.active >= state.budget)) continue;
      if (order.includes(id) && refused.delete(id)) reconcile();
    }
    scheduleCapacityCheck();
  }, LIVE_TILE_MAIN_RETRY_MS[0]);
}

function fail(channelId: string, retry = true): void {
  failed.add(channelId);
  if (!retry) return;
  const state = retries.get(channelId) ?? { attempts: 0 };
  const delay = LIVE_TILE_MAIN_RETRY_MS[state.attempts];
  if (state.timer || delay === undefined) return;
  state.attempts += 1;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    failed.delete(channelId);
    reconcile();
  }, delay);
  retries.set(channelId, state);
}

function clearRetry(channelId: string): void {
  const state = retries.get(channelId);
  if (state?.timer) clearTimeout(state.timer);
  retries.delete(channelId);
}

/** `freed`: false for a tile that lost its connection to the budget, which frees no slot for a refused tile. */
function endTile(tile: Tile, why: string, freed = true): void {
  if (tiles.get(tile.channelId) !== tile) return;
  tiles.delete(tile.channelId);
  tile.unsubscribe();
  // A failed pipeline stays in the engine's table until stopped, and counts against its session cap there.
  void stopLocalRemux(tile.token);
  // A main the server opened holds that open until it is closed, its session ended or not.
  const channels = liveChannels();
  if (channels.holdsOpen(tile.details)) void channels.close(tile.details);
  // A closed session may be the slot a refused tile was waiting for.
  if (freed) refused.clear();
  engineLog().debug("Live tile ended", { service: "LiveTile", channel: liveChannels().name(tile.details), why });
}

function watch(tile: Tile): void {
  const stopFailure = subscribeEngineFailure(tile.token, (failure) => {
    if (tiles.get(tile.channelId) !== tile) return;
    const budget = isConnectionBudgetFailure(failure.message);
    endTile(tile, failure.message, !budget);
    if (budget) waitForCapacity(tile.channelId);
    else fail(tile.channelId);
    reconcile();
    notify();
  });
  tile.unsubscribe = stopFailure;
  if (tile.ready) return;

  // A keyframe starts the segment. Only the completed primary file can feed the player.
  let stopStartup: (() => void) | undefined;
  const ready = () => {
    if (tile.ready) return;
    tile.ready = true;
    stopStartup?.();
    stopStartup = undefined;
    if (tiles.get(tile.channelId) === tile) notify();
  };
  const stopStage = subscribeEngineStage(tile.token, ({ stage }) => {
    if (stage === "first_segment") ready();
  });
  // Stage reports can replay synchronously before adopt puts this tile in the map.
  if (tile.ready) return stopStage();
  // An older binary can report a cut before the writer finishes. Check the actual
  // buffer, including a handoff whose original startup events have aged out.
  const checkBuffer = async () => {
    const progress = await engineProgress(tile.token);
    if (progress?.alive && (progress.bufferedSeconds ?? 0) > 0) ready();
  };
  const stopSegment = subscribeEngineThroughput(tile.token, checkBuffer);
  void checkBuffer();
  stopStartup = () => {
    stopStage();
    stopSegment();
  };
  tile.unsubscribe = () => {
    stopStartup?.();
    stopFailure();
  };
}

function adopt(channelId: string, details: unknown, url: string, token: string): Tile {
  const ready = !nativeEmits("onEngineStage") || !nativeEmits("onEngineFailed");
  const tile: Tile = { channelId, details, url, token, ready, originKey: originKeyOf(channelId, details), unsubscribe: () => {} };
  watch(tile);
  tiles.set(channelId, tile);
  return tile;
}

async function open(channelId: string, mine: number): Promise<void> {
  const priority = priorityOf(channelId);
  const current = () => mine === generation && priority === priorityOf(channelId) && wanted().includes(channelId) && !tiles.has(channelId);
  starting.add(channelId);
  try {
    // The main is what the viewer chose to watch: opened as the player opens it, on the server when it must be.
    const allow = (key?: string) => {
      if (key) knownOrigins.set(channelId, key);
      return wanted().includes(channelId);
    };
    const started = await startChannelSession(channelId, { windowSeconds: LIVE_TILE_WINDOW_SECONDS, priority, current, openOnServer: priority === "playback" || chosen.has(channelId), allow });
    if (started === "unavailable" && current()) {
      if (priority === "playback" || chosen.has(channelId)) fail(channelId, priority === "playback");
      else unavailable.add(channelId);
    }
    if (started === "held" && current()) waitForCapacity(channelId);
    if (typeof started === "string") return;
    if (!current()) {
      void stopLocalRemux(started.token);
      if (liveChannels().holdsOpen(started.details)) void liveChannels().close(started.details);
      return;
    }
    adopt(channelId, started.details, started.url, started.token);
    engineLog().info("Live tile session started", { service: "LiveTile", channel: liveChannels().name(started.details), priority });
  } catch (error) {
    if (!current()) return;
    const budget = error instanceof LiveProviderFullError || isConnectionBudgetFailure(error instanceof Error ? error.message : String(error));
    if (budget) waitForCapacity(channelId);
    else fail(channelId, priority === "playback" || retries.has(channelId));
    engineLog().debug("Live tile did not start", { service: "LiveTile", channelId, error: String(error) });
  } finally {
    starting.delete(channelId);
    // A quick return can request the same channel before its old open finishes.
    if (mine !== generation && order.includes(channelId)) void openWanted();
    notify();
  }
}

/** One loop per generation: a loop a stop outdated exits on its own and never holds the next one back. */
async function openWanted(): Promise<void> {
  const mine = generation;
  if (openingFor === mine) return;
  openingFor = mine;
  try {
    for (;;) {
      const next = wanted().find((channelId) => !tiles.has(channelId));
      if (!next || mine !== generation || starting.has(next)) return;
      await open(next, mine);
      if (mine !== generation) return;
      await new Promise((resolve) => setTimeout(resolve, LIVE_TILE_OPEN_SPACING_MS));
    }
  } finally {
    if (openingFor === mine) openingFor = null;
  }
}

/** Ends the tiles no longer wanted, sets each tile's priority to its spot, and opens what is missing. */
function reconcile(): void {
  const want = new Set(wanted());
  const head = main();
  for (const tile of [...tiles.values()]) {
    if (want.has(tile.channelId)) continue;
    if (mainInPlayer && tile.channelId === head && !linkHeld) {
      keepForPlayer(tile);
      continue;
    }
    endTile(tile, "not on screen live");
  }
  for (const tile of tiles.values()) void setLiveSessionPriority(tile.token, priorityOf(tile.channelId));
  notify();
  void openWanted();
  scheduleCapacityCheck();
}

/** A main tile the player plays from: kept the handoff grace for the player to take, then ended. */
function keepForPlayer(tile: Tile): void {
  if (mainGrace) return;
  mainGrace = setTimeout(() => {
    mainGrace = null;
    if (tiles.get(tile.channelId) === tile && mainInPlayer && tile.channelId === main()) endTile(tile, "the player did not take it");
  }, LIVE_TILE_HANDOFF_GRACE_MS);
}

function clearMainGrace(): void {
  if (mainGrace) clearTimeout(mainGrace);
  mainGrace = null;
}

/** Waits the handoff grace for the player to hand `channelId` back; a channel it never returns then opens as a tile. */
function awaitHandBack(channelId: string | null): void {
  if (handBackGrace) clearTimeout(handBackGrace);
  handBackGrace = null;
  handingBack = channelId;
  if (channelId === null) return;
  handBackGrace = setTimeout(() => {
    handBackGrace = null;
    if (handingBack !== channelId) return;
    handingBack = null;
    reconcile();
  }, LIVE_TILE_HANDOFF_GRACE_MS);
}

function stopAll(why: string, keep?: string): void {
  generation += 1;
  if (capacityTimer) clearTimeout(capacityTimer);
  capacityTimer = null;
  for (const tile of [...tiles.values()]) if (tile.channelId !== keep) endTile(tile, why);
}

function wire(): void {
  if (wired) return;
  wired = true;
  AppState.addEventListener("memoryWarning", () => {
    if (order.length === 0) return;
    for (const channelId of order.slice(1)) dropped.add(channelId);
    reconcile();
  });
  foreground = AppState.currentState !== "background" && AppState.currentState !== "inactive";
  AppState.addEventListener("change", (state) => {
    foreground = state === "active";
    if (order.length === 0) return;
    if (foreground) reconcile();
    else stopAll("app left the foreground");
  });
  // Multiview's own player plays alongside the tiles; any other playback takes the link from them.
  linkHeld = isPlaybackHeldBesides(MULTIVIEW_PLAYBACK_OWNER);
  onPlaybackHoldChange(() => {
    const held = isPlaybackHeldBesides(MULTIVIEW_PLAYBACK_OWNER);
    if (held === linkHeld) return;
    linkHeld = held;
    if (order.length === 0) return;
    if (!held) {
      reconcile();
      return;
    }
    // The player opening the main takes the hold before it takes the main's session: the main waits out the handoff.
    const head = main()!;
    const kept = tiles.get(head);
    stopAll("playback holds the link", head);
    if (!kept) return;
    if (holdGrace) clearTimeout(holdGrace);
    holdGrace = setTimeout(() => {
      holdGrace = null;
      if (tiles.get(head) === kept && isPlaybackHeldBesides(MULTIVIEW_PLAYBACK_OWNER)) endTile(kept, "the player did not take it");
    }, LIVE_TILE_HANDOFF_GRACE_MS);
  });
  // A limit set or lifted while multiview is open changes who may be live.
  subscribeOriginConnectionBudget(() => {
    if (order.length === 0) return;
    refused.clear();
    reconcile();
  });
}

/**
 * The channels multiview shows, the main first; an empty list ends every tile. A new main or set brings dropped tiles back.
 * `chosen`: spots the viewer filled, opened as the player opens a channel, a hardware tuner included.
 * `mainInPlayer`: the app's player plays the main, so only the satellites are tiles.
 */
export function setLiveTiles(channelIds: readonly string[], options: { chosen?: readonly string[]; mainInPlayer?: boolean } = {}): void {
  wire();
  const next = [...new Set(channelIds)];
  const nextChosen = new Set(options.chosen ?? []);
  const chosenChanged = nextChosen.size !== chosen.size || [...nextChosen].some((channelId) => !chosen.has(channelId));
  chosen = nextChosen;
  const playerChanged = (options.mainInPlayer === true) !== mainInPlayer;
  mainInPlayer = options.mainInPlayer === true && next.length > 0;
  if (next.join("\n") === order.join("\n")) {
    if (chosenChanged || playerChanged) reconcile();
    return;
  }
  const mainChanged = next[0] !== order[0];
  if (mainChanged || next.length === 0) clearMainGrace();
  // The sound moved off the channel the player plays, which stays on screen: the player hands its session back.
  const previous = order[0];
  if (mainChanged) awaitHandBack(mainInPlayer && playerChanged === false && previous !== undefined && next.includes(previous) ? previous : null);
  const setChanged = next.length !== order.length || next.some((channelId) => !order.includes(channelId));
  if (setChanged) {
    for (const id of retries.keys()) clearRetry(id);
  } else if (mainChanged) {
    clearRetry(next[0]);
  }
  if ((order.length === 0) !== (next.length === 0)) setMultiviewFrameHold(next.length > 0);
  if (mainChanged && next[0]) {
    failed.delete(next[0]);
    refused.delete(next[0]);
  }
  order = next;
  for (const id of refused) if (!next.includes(id)) refused.delete(id);
  dropped.clear();
  if (setChanged) failed.clear();
  if (order.length === 0) {
    stopAll("multiview closed");
    unavailable.clear();
    knownOrigins.clear();
    refused.clear();
    notify();
    return;
  }
  reconcile();
}

/** An engine URL can fail before its first picture. Only the current player can reset the retry count. */
export function noteLiveTilePlaying(channelId: string, url: string): void {
  if (tiles.get(channelId)?.url === url) clearRetry(channelId);
}

/** The tile's player failed or none was free: its session plays to nobody, so it ends and the tile shows its clip. */
export function noteLiveTileFailed(channelId: string): void {
  if (!tiles.has(channelId)) return;
  fail(channelId);
  reconcile();
}

/** The channel could not be opened live while the set on screen stays the same (a main between its retries included). */
export function liveTileFailed(channelId: string): boolean {
  return failed.has(channelId);
}

/** The channel is on its way to live: waiting its turn to open, opening, or coming back from the player. */
export function liveTileOpening(channelId: string): boolean {
  const tile = tiles.get(channelId);
  return tile ? !tile.ready : channelId === handingBack || wanted().includes(channelId);
}

/** A channel on screen that is neither live nor on its way: it failed, its provider has no connection left, or it was let go. */
export function liveTileOff(channelId: string): boolean {
  return order.includes(channelId) && !tiles.has(channelId) && !(mainInPlayer && channelId === main()) && !liveTileOpening(channelId);
}

/** The tile's live URL, null while it shows its clip or picture. */
export function liveTileUrl(channelId: string): string | null {
  const tile = tiles.get(channelId);
  return tile?.ready ? tile.url : null;
}

/** A channel that cannot be a satellite: a hardware tuner, one the server must open, or one the engine cannot take. */
export function liveTileUnavailable(channelId: string): boolean {
  return unavailable.has(channelId) || requiresSession(channelId);
}

/** Changes whenever a tile goes live or ends. */
export function liveTilesVersion(): number {
  return version;
}

export function subscribeLiveTiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The player takes the tile's session instead of opening the channel again; null when there is none. */
export function takeLiveTile<Item = unknown>(channelId: string): RingSession<Item> | null {
  const tile = tiles.get(channelId);
  if (!tile) return null;
  tiles.delete(channelId);
  tile.unsubscribe();
  void setLiveWindow(tile.token, PLAYING_WINDOW_SECONDS);
  void setLiveSessionPriority(tile.token, "playback");
  engineLog().info("Live tile adopted by the player", { service: "LiveTile", channel: liveChannels().name(tile.details) });
  notify();
  return { channelId, details: tile.details as Item, url: tile.url, token: tile.token, ready: tile.ready };
}

/** A channel the player leaves while multiview shows it plays on in its tile. False: stop it. */
export function retainLiveTile<Item = unknown>(channel: HotChannel<Item>): boolean {
  if (!order.includes(channel.channelId) || tiles.has(channel.channelId)) return false;
  if (handingBack === channel.channelId) awaitHandBack(null);
  adopt(channel.channelId, channel.details, channel.url, channel.token);
  void setLiveWindow(channel.token, LIVE_TILE_WINDOW_SECONDS);
  void setLiveSessionPriority(channel.token, priorityOf(channel.channelId));
  notify();
  return true;
}
