import type { ChannelAccess, ChannelOrigin } from "./channelOrigin";

/** How an app's channels reach the live services: resolution, opening, and the engine session it starts for an item. */
export interface LiveChannels<Item = unknown> {
  /** A playable item for the channel, opening it on the source when it must. */
  resolve(channelId: string, options: { quiet: true; allowOpen?: (originKey?: string) => boolean }): Promise<Item>;
  /** A playable item when the channel needs no open; null otherwise. */
  resolveWithoutOpen(channelId: string): Promise<Item | null>;
  /** The origin a frame grab reads; "untuned" when the source carries no tuner for it, "tuner" when only a hardware tuner the server opens does. */
  resolveOrigin(channelId: string): Promise<ChannelOrigin | "untuned" | "tuner" | null>;
  /** "session" requires active playback. { frame } permits an independent card read only. */
  resolveAccess?(channelId: string): Promise<ChannelAccess>;
  open(channelId: string, options: { quiet: true }): Promise<Item>;
  /** Releases whatever the source holds open for the item. */
  close(item: Item): Promise<void>;
  /** Whether the item holds an open on the source that `close` releases. */
  holdsOpen(item: Item): boolean;
  /** An active session that may not be kept as a warm neighbour after playback. */
  sessionOnly?(item: Item): boolean;
  streamUrl(item: Item): string | undefined;
  name(item: Item): string;
  canPlayOnDevice(item: Item): Promise<boolean>;
  /** The provider whose connection budget the item's reads spend; the stream URL's host when absent. */
  originKey?(item: Item): string | undefined;
  /** The known provider for a channel, including channels missing from the local playlist. */
  providerOrigin?(channelId: string): string | undefined;
  /** Starts an engine session for the item; resolves to its master playlist URL. */
  startSession(item: Item, options: { prewarm: true; liveWindowSeconds: number; livePriority?: "preview" | "ring" | "playback" }): Promise<string>;
  /** Fires when the channel list on screen changes, so grabs for the old list stop. */
  subscribeListChange(listener: () => void): () => void;
}

/** One of the app's channels a guide may be asked about, with every name the app may ask by. */
export interface GuideChannelCandidate {
  channelId: string;
  tvgId?: string;
  tvgName?: string;
  names: string[];
}

let channels: LiveChannels | null = null;
let guideChannels: (() => Promise<GuideChannelCandidate[] | null>) | null = null;

/**
 * `guideChannels` lists every channel the app can ask a guide about: a guide then keeps only the
 * programmes of channels on that list. Without it, or when it answers null, a guide keeps them all.
 */
export function configureLive<Item>(next: { channels: LiveChannels<Item>; guideChannels?: () => Promise<GuideChannelCandidate[] | null> }): void {
  channels = next.channels as unknown as LiveChannels;
  guideChannels = next.guideChannels ?? null;
}

export function liveGuideChannels(): (() => Promise<GuideChannelCandidate[] | null>) | null {
  return guideChannels;
}

export function liveChannels(): LiveChannels {
  if (!channels) throw new Error("configureLive has not been called.");
  return channels;
}
