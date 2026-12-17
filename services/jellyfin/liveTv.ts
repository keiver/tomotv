/** Live TV uses the provider stream or Jellyfin's shared tuner stream as input to the local engine. */
import { JellyfinItem, JellyfinMediaSource, JellyfinProgram, JellyfinSeriesTimer, JellyfinTimer, JellyfinVideoItem } from "@/types/jellyfin";
import { CACHE } from "@/constants/app";
import { closeRelay, engineCodecAllowlists, LiveProviderFullError, reserveRelay } from "@keiver/tomo-engine";
import { activeGuideUrls, fetchExternalAiringPrograms } from "@/services/externalGuide";
import { channelListKey, favoriteKey, getLiveTvPreferences, type ChannelFavorite, type LiveTvCategory } from "@/services/liveTvPreferences";
import { setPlaybackStage } from "@/services/playbackStage";
import { ensureProviderBudget } from "@/services/liveConnectionLimits";
import { withoutRefusedRecordings } from "@/services/refusedRecordings";
import { cachedRequest } from "@/services/requestCache";
import { logger } from "@/utils/logger";
import { invalidateItemRemoved, invalidateRecordingReads } from "./cacheKeys";
import { applyChannelEdits } from "./channelEdits";
import * as SecureStore from "expo-secure-store";
import { getSavedAccounts } from "./accountIndex";
import { accountTokenKey, API_TIMEOUTS } from "./constants";
import { fetchWithTimeout } from "./http";
import { serverLoopback } from "./liveAddresses";
import { isHttpTransportStream, needsSharedRelay, originKeyOf, rawLiveInput, RELAY_PATH } from "./liveInput";
import { recordClose, recordedOpens, recordOpen } from "./liveOpens";
import { playlistPlayable, playlistStandIn, playlistStandInsAllowed, standInItem } from "./playlistItems";
import { didConfigReadFail, getAuthHeader, getConfig, throwRequestError, type JellyfinConfig } from "./session";
import { lastKnownTunerData } from "./tunerGroups";
import { providerOrigin, providerResolved, rememberProvider } from "./providerOrigins";
import { type ChannelAccess, type ChannelOrigin, clearOpenFailure, manifestDrm, mergeOriginHeaders, playlistChannelById, splitPipeHeaders } from "@keiver/tomo-live";

export type { ChannelOrigin };
export { dashProtection, drmKeyFormat, noteOpenFailed, openRecentlyFailed } from "@keiver/tomo-live";

const LIVE_BITRATE_CAP = 200_000_000;

function liveDeviceProfile() {
  const { video, audio } = engineCodecAllowlists();
  return {
    Name: "Tomo TV live",
    MaxStreamingBitrate: LIVE_BITRATE_CAP,
    MaxStaticBitrate: LIVE_BITRATE_CAP,
    DirectPlayProfiles: [
      { Type: "Video", Container: "ts,mpegts", VideoCodec: video.join(","), AudioCodec: audio.join(",") },
      { Type: "Audio", Container: "ts,mpegts,mp3,aac,adts", AudioCodec: audio.join(",") },
    ],
    TranscodingProfiles: [],
    ContainerProfiles: [],
    CodecProfiles: [],
    SubtitleProfiles: [],
  };
}

/** A channel only a hardware tuner carries: HdHomerunHost.GetMediaSource names it Protocol Udp with the device's HTTP base URL as Path. */
export function isHardwareTunerSource(source: JellyfinMediaSource): boolean {
  return /^udp$/i.test(source.Protocol ?? "") && /^https?:\/\//i.test(source.Path ?? "");
}

/** The server writes its own bind address into Path; the client reaches it on the address it signed into. */
export function liveStreamUrlFor(server: string, apiKey: string, path: string): string {
  let relative = path.replace(/^https?:\/\/[^/]+/, "");
  if (!relative.startsWith("/")) relative = `/${relative}`;
  return `${server}${relative}${relative.includes("?") ? "&" : "?"}ApiKey=${apiKey}`;
}

/** The server never marks a manifest (HLS or DASH) direct play; its Path is the origin URL, untouched. */
function isManifestSource(source: JellyfinMediaSource): boolean {
  if (!source.Path || !/^https?:\/\//i.test(source.Path) || !/^https?$/i.test(source.Protocol ?? "")) return false;
  return source.Container === "hls" || source.Container === "dash" || /\.(?:m3u8?|mpd)(?:$|[?|])/i.test(source.Path);
}

function manifestOrigin(source: JellyfinMediaSource): ChannelOrigin {
  const { url, headers: own } = splitPipeHeaders(source.Path!);
  const headers = mergeOriginHeaders(source.RequiredHttpHeaders, own);
  return { url, ...(headers ? { headers } : {}) };
}

async function manifestInput(source: JellyfinMediaSource): Promise<ChannelOrigin> {
  const origin = manifestOrigin(source);
  if (isDashSource(source)) {
    const system = await manifestDrm(origin.url, origin.headers, API_TIMEOUTS.SHORT);
    if (system) throw new Error(`channel is DRM protected (${system})`);
  }
  return origin;
}

function isDashSource(source: JellyfinMediaSource): boolean {
  return source.Container === "dash" || /\.mpd(?:$|[?|])/i.test(source.Path ?? "");
}

const CATEGORY_PARAMS: Record<LiveTvCategory, string> = { news: "isNews", sports: "isSports", kids: "isKids", movie: "isMovie", series: "isSeries" };

/** Channels listed with no current programme get the one airing now from the device guides already open.
 *  Bounded by the page the caller fetched; any failure leaves the page as the server sent it. */
export async function fillAiringFromGuides<T extends JellyfinVideoItem>(channels: T[]): Promise<T[]> {
  const bare = channels.filter((channel) => channel.Type === "TvChannel" && !channel.CurrentProgram);
  if (bare.length === 0) return channels;
  try {
    const data = lastKnownTunerData();
    const urls = activeGuideUrls(getLiveTvPreferences(), data?.tvgUrls ?? []);
    if (urls.length === 0) return channels;
    const requests = bare.map((channel) => ({ channelId: channel.Id, tvgId: data?.tvgById[channel.Id], tvgName: data?.tvgNameById[channel.Id], name: channel.Name ?? "" }));
    const airing = await fetchExternalAiringPrograms(urls, requests, Date.now());
    if (airing.length === 0) return channels;
    const byChannel = new Map(airing.map((program) => [program.ChannelId, program]));
    return channels.map((channel) => (byChannel.has(channel.Id) ? { ...channel, CurrentProgram: byChannel.get(channel.Id) } : channel));
  } catch {
    return channels;
  }
}

/** One page of channels in the server's channel order; the whole list when no page is asked for.
 *  `fetched` counts the server's rows before hidden channels are dropped: the next page starts there. */
export async function fetchChannels(
  page: { startIndex?: number; limit?: number; sortBy?: "SortName" | "Name"; favorite?: boolean } = {},
): Promise<{ items: JellyfinItem[]; total?: number; fetched: number }> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const query = new URLSearchParams({
    userId: config.userId,
    addCurrentProgram: "true",
    enableUserData: "true",
    enableImages: "true",
    enableTotalRecordCount: "true",
    fields: "ChannelInfo,PrimaryImageAspectRatio",
    ...(page.startIndex !== undefined ? { startIndex: String(page.startIndex) } : {}),
    ...(page.limit !== undefined ? { limit: String(page.limit) } : {}),
    ...(page.sortBy ? { sortBy: page.sortBy } : {}),
    ...(page.favorite ? { isFavorite: "true" } : {}),
  });
  const response = await fetchWithTimeout(
    `${config.server}/LiveTv/Channels?${query.toString()}`,
    { headers: { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
    API_TIMEOUTS.NORMAL,
  );
  if (!response.ok) throwRequestError(response, `Failed to fetch channels: ${response.status}`);
  const json = await response.json();
  const rows = (json.Items ?? []) as JellyfinItem[];
  return { items: applyChannelEdits(await fillAiringFromGuides(rows)), total: json.TotalRecordCount, fetched: rows.length };
}

/**
 * The whole lineup in the order the guide shows for the sort, held to a category when given; ids and names
 * only. Measured 0.2 s and 2.9 MB on an 11k-channel server, where the full read took 5.5 s and timed out cold.
 */
export async function fetchChannelOrder(order: { sortBy?: "SortName" | "Name"; category?: LiveTvCategory } = {}): Promise<JellyfinItem[]> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const query = new URLSearchParams({
    userId: config.userId,
    addCurrentProgram: "false",
    enableUserData: "false",
    enableImages: "false",
    enableTotalRecordCount: "false",
    ...(order.sortBy ? { sortBy: order.sortBy } : {}),
    ...(order.category ? { [CATEGORY_PARAMS[order.category]]: "true" } : {}),
  });
  const response = await fetchWithTimeout(
    `${config.server}/LiveTv/Channels?${query.toString()}`,
    { headers: { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
    API_TIMEOUTS.NORMAL,
  );
  if (!response.ok) throwRequestError(response, `Failed to fetch channel order: ${response.status}`);
  const json = await response.json();
  return applyChannelEdits(((json.Items ?? []) as JellyfinItem[]).map(({ Id, Name, Type, ChannelNumber }) => ({ Id, Name, Type, ...(ChannelNumber ? { ChannelNumber } : {}) }) as JellyfinItem));
}

/** Category flags move only when guide data refreshes, so mounts share one read for a while; the guide's refresh drops it. */
const CATEGORY_CHANNELS_TTL_MS = 60 * 60 * 1000;

/** The ids of the server's channels in a category, in the guide's order for the sort. */
export async function fetchCategoryChannelIds(category: LiveTvCategory, sortBy: "SortName" | "Name"): Promise<string[]> {
  const config = await getConfig();
  return cachedRequest(
    `guide:category:${config.server}:${config.userId}:${category}:${sortBy}`,
    async () => (await fetchChannelOrder({ sortBy, category })).map((channel) => channel.Id),
    CATEGORY_CHANNELS_TTL_MS,
  );
}

const LISTED_CHANNEL_FIELDS = "ChannelInfo,PrimaryImageAspectRatio";
/** Ids per /Items call, keeping the query string short. */
const IDS_PER_REQUEST = 100;

async function fetchChannelItems(params: Record<string, string>): Promise<JellyfinItem[]> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const query = new URLSearchParams({ userId: config.userId, includeItemTypes: "TvChannel", fields: LISTED_CHANNEL_FIELDS, enableImages: "true", enableUserData: "true", ...params });
  const response = await fetchWithTimeout(
    `${config.server}/Items?${query.toString()}`,
    { headers: { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
    API_TIMEOUTS.NORMAL,
  );
  if (!response.ok) throwRequestError(response, `Failed to fetch channels: ${response.status}`);
  const json = await response.json();
  return (json.Items ?? []) as JellyfinItem[];
}

/** The channels with these ids, in the ids' order. An id the server does not know yet stands in
 *  as the device's own playlist parse of it; one no playlist carries either is dropped. */
export async function fetchChannelsByIds(ids: readonly string[]): Promise<JellyfinItem[]> {
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += IDS_PER_REQUEST) chunks.push(ids.slice(start, start + IDS_PER_REQUEST));
  // Without includeItemTypes the server drops most live channels from an ids query.
  const pages = await Promise.all(chunks.map((chunk) => fetchChannelItems({ ids: chunk.join(",") })));
  const byId = new Map<string, JellyfinItem>();
  for (const item of pages.flat()) if (item.Type === "TvChannel") byId.set(item.Id, item);
  const standIns = ids.some((id) => !byId.has(id) && playlistChannelById(id)) && (await playlistStandInsAllowed());
  return applyChannelEdits(
    ids.flatMap((id) => {
      const row = byId.has(id) || !standIns ? null : playlistChannelById(id);
      const item = byId.get(id) ?? (row ? standInItem(row) : null);
      return item ? [item] : [];
    }),
  );
}

/** These channels in this order, each with its art, number and the programme it airs now. */
export async function fetchChannelWindow(ids: readonly string[]): Promise<JellyfinItem[]> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const query = new URLSearchParams({ userId: config.userId, channelIds: ids.join(","), isAiring: "true", enableImages: "false", enableUserData: "false", enableTotalRecordCount: "false" });
  const [channels, response] = await Promise.all([
    fetchChannelsByIds(ids),
    fetchWithTimeout(
      `${config.server}/LiveTv/Programs?${query.toString()}`,
      { headers: { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
      API_TIMEOUTS.NORMAL,
    ),
  ]);
  if (!response.ok) throwRequestError(response, `Failed to fetch airing programmes: ${response.status}`);
  const airing = new Map(((await response.json()).Items as JellyfinProgram[] | undefined)?.map((program) => [program.ChannelId, program]) ?? []);
  return fillAiringFromGuides(channels.map((channel) => ({ ...channel, CurrentProgram: airing.get(channel.Id) ?? null })));
}

/**
 * The channels a list names, in its order, without paging the catalog. Stored ids come back by id;
 * an entry whose id answers for another channel here (ids repeat across servers) is found by name.
 */
export async function fetchListedChannels(list: readonly ChannelFavorite[]): Promise<JellyfinItem[]> {
  if (list.length === 0) return [];
  const byKey = new Map<string, JellyfinItem>();
  for (const item of await fetchChannelsByIds(list.flatMap((entry) => (entry.id ? [entry.id] : [])))) byKey.set(channelListKey(item), item);
  const missing = list.filter((entry) => !byKey.has(favoriteKey(entry)));
  const found = await Promise.all(
    missing.map(async (entry) => {
      const matches = await fetchChannelItems({ recursive: "true", searchTerm: entry.name, limit: "20" });
      return matches.find((item) => channelListKey(item) === favoriteKey(entry));
    }),
  );
  for (const item of found) if (item) byKey.set(channelListKey(item), item);
  return applyChannelEdits(
    list.flatMap((entry) => {
      const item = byKey.get(favoriteKey(entry));
      return item ? [item] : [];
    }),
  );
}

/**
 * A channel described for playback. A manifest origin, or a raw TS stream the server lets clients read directly,
 * comes off the read-only PlaybackInfo and goes to the engine with no server open; any other source is opened on
 * the server. `info` is that PlaybackInfo when the caller already holds it.
 */
export async function resolveChannel(
  channelId: string,
  item?: JellyfinVideoItem,
  options: { quiet?: boolean; allowOpen?: (originKey?: string) => boolean; info?: { MediaSources?: JellyfinMediaSource[]; PlaySessionId?: string } } = {},
): Promise<JellyfinVideoItem> {
  const described = await describeChannel(channelId, item, options);
  return described.playable ?? openChannel(channelId, described.channel, { quiet: options.quiet, originKey: described.originKey, relayOnly: described.relayOnly, allowOpen: options.allowOpen });
}

/** The channel as the engine reads it without a server open, or null when only an open reads it (a preview's terms). */
export async function resolveChannelWithoutOpen(channelId: string): Promise<JellyfinVideoItem | null> {
  return (await describeChannel(channelId, undefined, { quiet: true })).playable;
}

/** A recording may be missing from the playlist even when this channel already has a row. */
async function prepareProvider(channelId: string, source: JellyfinMediaSource): Promise<void> {
  const row = playlistChannelById(channelId);
  if (row) return providerResolved(row.originKey);
  if (!source.Path || !/^https?:\/\//i.test(source.Path) || isHardwareTunerSource(source) || RELAY_PATH.test(source.Path)) return;
  const { originKey, source: tuner } = await rememberProvider(channelId, source.Path, lastKnownTunerData()?.tunerUrls);
  await ensureProviderBudget(originKey, tuner);
  await providerResolved(originKey);
}

async function describeChannel(
  channelId: string,
  item: JellyfinVideoItem | undefined,
  options: { quiet?: boolean; info?: { MediaSources?: JellyfinMediaSource[]; PlaySessionId?: string } },
): Promise<{ channel: JellyfinVideoItem; playable: JellyfinVideoItem | null; originKey?: string; relayOnly?: boolean }> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const headers = { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };
  const [itemResponse, infoResponse] = await Promise.all([
    item ? null : fetchWithTimeout(`${config.server}/Items/${channelId}?userId=${config.userId}&EnableUserData=true`, { headers }, API_TIMEOUTS.NORMAL),
    options.info ? null : fetchWithTimeout(`${config.server}/Items/${channelId}/PlaybackInfo?UserId=${config.userId}`, { headers }, API_TIMEOUTS.NORMAL),
  ]);
  // An id the server has not ingested yet plays off the device's own playlist parse of the tuner.
  const playable = itemResponse?.status === 404 || infoResponse?.status === 404 ? await playlistPlayable(channelId) : null;
  if (playable) {
    logger.info("Live channel resolved from the playlist table", { service: "LiveTv", channel: playable.Name });
    return { channel: playable, playable };
  }
  if (itemResponse && !itemResponse.ok) throwRequestError(itemResponse, `Failed to fetch channel: ${itemResponse.status}`);
  if (infoResponse && !infoResponse.ok) throwRequestError(infoResponse, `Failed to fetch channel playback info: ${infoResponse.status}`);
  // The player's Info tab shows the airing programme's rating and genre.
  const [channel] = await fillAiringFromGuides<JellyfinVideoItem>([item ?? (await itemResponse!.json())]);
  const info = options.info ?? (await infoResponse!.json());
  const source: JellyfinMediaSource | undefined = info.MediaSources?.[0];
  if (source) await prepareProvider(channelId, source);
  const described = { ...channel, MediaSources: info.MediaSources, MediaStreams: source?.MediaStreams ?? [], PlaySessionId: info.PlaySessionId };
  if (source && !isManifestSource(source)) {
    const raw = rawLiveInput(source);
    if (!raw) {
      // The device address identifies the tuner for admission, but is not a playable stream.
      const originKey = source.Path && isHardwareTunerSource(source) ? originKeyOf(source.Path) : rawLiveInput(source, true)?.originKey;
      return { channel, playable: null, originKey };
    }
    if (await needsSharedRelay(source, raw, config)) return { channel, playable: null, originKey: raw.originKey, relayOnly: true };
    logger.info("Live channel resolved without a server open", { service: "LiveTv", channel: channel.Name });
    return {
      channel,
      playable: {
        ...described,
        liveStreamUrl: raw.url,
        liveOriginKey: raw.originKey,
        ...(raw.headers ? { liveHttpHeaders: raw.headers } : {}),
      },
    };
  }
  if (!source) return { channel, playable: null };

  if (serverLoopback(source.Path!, config.server)) return { channel, playable: null, relayOnly: true };
  if (!options.quiet) setPlaybackStage("opening");
  const origin = await manifestInput(source);
  logger.info("Live channel resolved to its origin", { service: "LiveTv", channel: channel.Name });
  return {
    channel,
    playable: { ...described, liveStreamUrl: origin.url, ...(origin.headers ? { liveHttpHeaders: origin.headers } : {}), ...(isDashSource(source) ? {} : { livePlaylist: true }) },
  };
}

/**
 * A channel's origin for a frame grab, off the read-only PlaybackInfo: nothing is opened on the
 * server, and the playlist goes as given (the engine picks the variant a card needs, through its
 * own HTTP, which App Transport Security does not gate). Null for a channel the server carries,
 * "untuned" for one it lists that no tuner carries, "tuner" when a viewer must open the tuner first.
 */
export async function resolveChannelOrigin(channelId: string): Promise<ChannelOrigin | "untuned" | "tuner" | null> {
  const access = await resolveChannelAccess(channelId);
  if (access === "session" || (access && typeof access === "object" && "frame" in access)) return null;
  return access;
}

export async function resolveChannelAccess(channelId: string): Promise<ChannelAccess> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const headers = { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };
  const response = await fetchWithTimeout(`${config.server}/Items/${channelId}/PlaybackInfo?UserId=${config.userId}`, { headers }, API_TIMEOUTS.NORMAL);
  if (!response.ok) {
    // An id the server has not ingested yet: its origin is the playlist entry the device parsed.
    const row = response.status === 404 ? await playlistStandIn(channelId) : null;
    if (row) return { url: row.streamUrl, originKey: row.originKey, ...(Object.keys(row.headers).length > 0 ? { headers: row.headers } : {}) };
    throwRequestError(response, `Failed to fetch channel playback info: ${response.status}`);
  }
  const info = await response.json();
  const source: JellyfinMediaSource | undefined = info.MediaSources?.[0];
  // Jellyfin's placeholder when no tuner lists the channel (LiveTvMediaSourceProvider.cs): the item's own id, no path.
  if (source && !source.Path && source.Id === channelId) return "untuned";
  if (!source) return null;
  await prepareProvider(channelId, source);
  if (!isManifestSource(source)) {
    const raw = rawLiveInput(source);
    if (!raw) return "tuner";
    if (!(await needsSharedRelay(source, raw, config))) return raw;
    if (!source.Id || source.LiveStreamId || !isHttpTransportStream(raw.url)) return "session";
    // Static pass-through spends a provider connection. Let the grabber acquire it under
    // the same key as playback, without an open, a direct attempt or provider headers.
    return {
      frame: {
        url: `${config.server}/Videos/${encodeURIComponent(channelId)}/stream?Static=true&MediaSourceId=${encodeURIComponent(source.Id)}`,
        headers: { Authorization: headers.Authorization },
        originKey: raw.originKey,
      },
    };
  }
  return serverLoopback(source.Path!, config.server) ? "session" : manifestOrigin(source);
}

// A relay spends a connection before the local engine sees its URL. Keep the slot through its close.
interface RelayReservation {
  token: string;
  streamId?: string;
}
const providerOpens = new Map<string, RelayReservation>();

async function releaseReservation(channelId: string, reservation: RelayReservation): Promise<void> {
  if (providerOpens.get(channelId) !== reservation) return;
  providerOpens.delete(channelId);
  await closeRelay(reservation.token);
}

interface ChannelOpenOptions {
  quiet?: boolean;
  originKey?: string;
  relayOnly?: boolean;
  allowOpen?: (originKey?: string) => boolean;
}

/** Open a tuner once. Only its shared stream or the original provider URL can feed the engine. */
export async function openChannel(channelId: string, item?: JellyfinVideoItem, options: ChannelOpenOptions = {}): Promise<JellyfinVideoItem> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  // A flip back can overtake an old reservation or POST. Let that attempt register its close first.
  const previous = openingByChannel.get(channelId);
  if (previous && options.allowOpen) await previous.catch(() => undefined);
  // Every open of a channel gets the same LiveStreamId, and the server keeps one stream per id: an open landing before
  // the last one's close would leave the older stream, and its tuner, past any close.
  // Bounded: an open the server never answers would otherwise hold every later open of the channel.
  await waitAtMost(closingByChannel.get(channelId), API_TIMEOUTS.EXTENDED);
  const pending = reserveAndOpen(config, channelId, item, options);
  openingByChannel.set(channelId, pending);
  try {
    return await pending;
  } finally {
    if (openingByChannel.get(channelId) === pending) openingByChannel.delete(channelId);
  }
}

async function reserveAndOpen(config: JellyfinConfig, channelId: string, item: JellyfinVideoItem | undefined, options: ChannelOpenOptions): Promise<JellyfinVideoItem> {
  // A shared stream URL names Jellyfin, so account for the provider before the server opens it.
  const originKey = options.originKey ?? providerOrigin(channelId);
  if (options.allowOpen && !options.allowOpen(originKey)) throw new LiveProviderFullError("Channel no longer admitted for playback");
  if (!options.quiet) setPlaybackStage("opening");
  let reservation: RelayReservation | undefined;
  if (originKey) {
    // A recording may have started while the previous open was closing.
    await providerResolved(originKey);
    if (options.allowOpen && !options.allowOpen(originKey)) throw new LiveProviderFullError("Channel no longer admitted for playback");
    const token = await reserveRelay(originKey);
    if (!token) throw new LiveProviderFullError("No connection left on the provider");
    if (providerOpens.has(channelId) || (options.allowOpen && !options.allowOpen(originKey))) {
      await closeRelay(token);
      throw new LiveProviderFullError("Channel no longer admitted for playback");
    }
    reservation = { token };
    providerOpens.set(channelId, reservation);
  }
  try {
    const opened = await requestChannel(config, channelId, item, originKey, options.relayOnly, reservation);
    if (options.allowOpen && !options.allowOpen(originKey)) {
      void closeLiveStream(opened.LiveStreamId);
      throw new LiveProviderFullError("Channel no longer admitted for playback");
    }
    if (reservation?.streamId) opened.liveRelayToken = reservation.token;
    return opened;
  } finally {
    if (reservation && !reservation.streamId) {
      const closing = closingByChannel.get(channelId);
      if (closing) {
        // Keep late-response cleanup, but a POST that never answers cannot hold the provider indefinitely.
        void waitAtMost(closing, API_TIMEOUTS.EXTENDED).then(() => {
          if (reservation.streamId) return;
          if (closingByChannel.get(channelId) === closing) closingByChannel.delete(channelId);
          return releaseReservation(channelId, reservation);
        });
      } else {
        await releaseReservation(channelId, reservation);
      }
    }
  }
}

// A timed-out POST can finish after a replacement POST starts. Let the replacement claim its stream ID first.
const openingByChannel = new Map<string, Promise<JellyfinVideoItem>>();

async function requestChannel(
  config: JellyfinConfig,
  channelId: string,
  item?: JellyfinVideoItem,
  originKey?: string,
  relayOnly?: boolean,
  reservation?: RelayReservation,
): Promise<JellyfinVideoItem> {
  const headers = { Accept: "application/json", "Content-Type": "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };
  const origin: LiveOrigin = { server: config.server, deviceId: config.deviceId, apiKey: config.apiKey };
  const body = {
    UserId: config.userId,
    DeviceProfile: liveDeviceProfile(),
    EnableDirectPlay: true,
    EnableDirectStream: true,
    EnableTranscoding: false,
    AutoOpenLiveStream: true,
    MaxStreamingBitrate: LIVE_BITRATE_CAP,
  };
  // Let late opens finish so the timeout handler can close them.
  const infoRequest = fetch(`${config.server}/Items/${channelId}/PlaybackInfo?UserId=${config.userId}`, { method: "POST", headers, body: JSON.stringify(body) });
  // The item's failure surfaces at once; an open that still goes through beside it is released as it lands, and the
  // channel's next open waits for that.
  const releaseOpenWhenItLands = () => {
    const released = infoRequest.then((response) => (response.ok ? closeOpenedStream(response, origin, channelId, reservation) : undefined)).catch(() => {});
    closingByChannel.set(channelId, released);
    void released.finally(() => {
      if (closingByChannel.get(channelId) === released) closingByChannel.delete(channelId);
    });
  };
  let itemResponse: Response | null = null;
  try {
    itemResponse = item ? null : await fetchWithTimeout(`${config.server}/Items/${channelId}?userId=${config.userId}&EnableUserData=true`, { headers }, API_TIMEOUTS.NORMAL);
  } catch (error) {
    releaseOpenWhenItLands();
    throw error;
  }
  if (itemResponse && !itemResponse.ok) {
    releaseOpenWhenItLands();
    throwRequestError(itemResponse, `Failed to fetch channel: ${itemResponse.status}`);
  }
  let deadline: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), API_TIMEOUTS.EXTENDED);
  });
  let infoResponse: Response;
  try {
    infoResponse = await Promise.race([infoRequest, late]);
  } catch (error) {
    releaseOpenWhenItLands();
    throw error;
  } finally {
    if (deadline) clearTimeout(deadline);
  }
  if (!infoResponse.ok) throwRequestError(infoResponse, `Failed to open channel: ${infoResponse.status}`);
  const [channel] = await fillAiringFromGuides<JellyfinVideoItem>([item ?? (await itemResponse!.json())]);
  const info = await infoResponse.json();
  const source: JellyfinMediaSource | undefined = info.MediaSources?.[0];
  if (!source) throw new Error(`The server did not open ${channel.Name}${info.ErrorCode ? ` (${info.ErrorCode})` : ""}`);
  if (source.LiveStreamId) {
    openOrigins.set(source.LiveStreamId, origin);
    channelOfStream.set(source.LiveStreamId, channelId);
    recordOpen(source.LiveStreamId, { server: config.server, deviceId: config.deviceId });
    if (reservation && source.Path && RELAY_PATH.test(source.Path)) reservation.streamId = source.LiveStreamId;
  }
  let input: { url: string; headers?: Record<string, string>; originKey?: string; via: "relay" | "manifest" | "origin" } | null = null;
  try {
    if (relayOnly && (!source.LiveStreamId || !source.Path || !RELAY_PATH.test(source.Path))) {
      throw new Error("Jellyfin did not provide a shared live stream");
    }
    if (source.Path && RELAY_PATH.test(source.Path)) {
      input = { url: liveStreamUrlFor(config.server, config.apiKey, source.Path), originKey, via: "relay" };
    } else if (source.Path && serverLoopback(source.Path, config.server)) {
      throw new Error("Jellyfin returned its own loopback instead of a shared live stream");
    } else if (isManifestSource(source)) {
      input = { ...(await manifestInput(source)), via: "manifest" };
    } else {
      const raw = rawLiveInput(source, true);
      if (raw) input = { ...raw, via: "origin" };
    }
    if (!input) throw new Error(`The server gave the engine nothing to read for ${channel.Name}${info.ErrorCode ? ` (${info.ErrorCode})` : ""}`);
  } catch (error) {
    // Even a rejected source can hold a tuner until Jellyfin confirms the close.
    if (reservation && source.LiveStreamId) reservation.streamId = source.LiveStreamId;
    void closeLiveStream(source.LiveStreamId, origin, channelId);
    throw error;
  }
  clearOpenFailure(channelId);
  logger.info("Live channel opened", {
    service: "LiveTv",
    channel: channel.Name,
    container: source.Container,
    via: input.via,
    liveStreamId: source.LiveStreamId,
    streams: (source.MediaStreams ?? []).map((stream) => `${stream.Type}:${stream.Codec}`).join(","),
  });
  return {
    ...channel,
    MediaSources: info.MediaSources,
    MediaStreams: source.MediaStreams ?? [],
    PlaySessionId: info.PlaySessionId,
    LiveStreamId: source.LiveStreamId ?? undefined,
    liveStreamUrl: input.url,
    ...(input.via === "relay" ? { liveSessionOnly: true } : {}),
    liveHttpHeaders: input.headers && Object.keys(input.headers).length > 0 ? input.headers : undefined,
    liveOriginKey: input.originKey,
    ...(input.via === "manifest" && !isDashSource(source) ? { livePlaylist: true } : {}),
  };
}

/** The live stream an open's PlaybackInfo answer names, closed; nothing when it named none. */
async function closeOpenedStream(infoResponse: Response, origin: LiveOrigin, channelId: string, reservation?: RelayReservation): Promise<void> {
  try {
    const info = (await infoResponse.json()) as { MediaSources?: JellyfinMediaSource[] };
    const id = info.MediaSources?.[0]?.LiveStreamId;
    if (!id) return;
    const pending = openingByChannel.get(channelId);
    if (pending) await pending.catch(() => undefined);
    if (openOrigins.get(id)?.server === origin.server) return;
    if (reservation && providerOpens.get(channelId) === reservation) reservation.streamId = id;
    channelOfStream.set(id, channelId);
    await closeLiveStream(id, origin, channelId);
  } catch (error) {
    logger.warn("Live open could not be read back for its close", error, { service: "LiveTv" });
  }
}

type LiveOrigin = { server: string; deviceId: string; apiKey: string };

/** The server and credentials each open this run made went out on; a switch must not redirect its close. */
const openOrigins = new Map<string, LiveOrigin>();

function waitAtMost(work: Promise<void> | undefined, ms: number): Promise<void> {
  if (!work) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** The channel each open this run made is of, so its next open waits for the close. */
const channelOfStream = new Map<string, string>();
/** Per channel, the close in flight that its next open waits for. */
const closingByChannel = new Map<string, Promise<void>>();

/**
 * Release the tuner on the server that opened it; the server holds it for every open that never closes.
 * Keep the reservation until Jellyfin confirms closure or reports the stream gone.
 */
export function closeLiveStream(liveStreamId: string | null | undefined, origin?: LiveOrigin, channelId?: string): Promise<void> {
  const channel = channelId ?? (liveStreamId ? channelOfStream.get(liveStreamId) : undefined);
  const reservation = channel ? providerOpens.get(channel) : undefined;
  const closing = sendClose(liveStreamId, origin).then(async (confirmed) => {
    if (!liveStreamId) return;
    if (!confirmed) {
      // A late response bypassed normal playback registration. Keep it for the next close sweep.
      if (origin && !recordedOpens()[liveStreamId]) recordOpen(liveStreamId, { server: origin.server, deviceId: origin.deviceId });
      return;
    }
    await forgetStream(liveStreamId, channel, reservation);
  });
  if (channel) {
    closingByChannel.set(channel, closing);
    void closing.finally(() => {
      if (closingByChannel.get(channel) === closing) closingByChannel.delete(channel);
    });
  }
  return closing;
}

async function forgetStream(liveStreamId: string, channel?: string, reservation?: RelayReservation): Promise<void> {
  recordClose(liveStreamId);
  channelOfStream.delete(liveStreamId);
  if (channel && reservation?.streamId === liveStreamId) await releaseReservation(channel, reservation);
}

async function sendClose(liveStreamId: string | null | undefined, origin?: LiveOrigin): Promise<boolean> {
  if (!liveStreamId) return false;
  try {
    const config = origin ?? openOrigins.get(liveStreamId) ?? (await getConfig());
    if (!config.server || !config.apiKey) return false;
    const response = await fetchWithTimeout(
      `${config.server}/LiveStreams/Close?liveStreamId=${encodeURIComponent(liveStreamId)}`,
      { method: "POST", headers: { Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
      API_TIMEOUTS.SHORT,
    );
    // A failed close remains recorded for the foreground sweep.
    openOrigins.delete(liveStreamId);
    if (!response.ok && response.status !== 404 && response.status !== 410) {
      logger.warn("Live stream close not taken", { service: "LiveTv", status: response.status, liveStreamId });
      return false;
    }
    return true;
  } catch (error) {
    openOrigins.delete(liveStreamId);
    logger.warn("Live stream close failed", error, { service: "LiveTv", liveStreamId });
    return false;
  }
}

/**
 * Recorded opens this run does not hold are closed: on the signed-in server with its token, on another server with
 * that account's saved token, and forgotten only when no saved account can reach them. Run at launch and on foreground.
 */
export async function closeLeftoverOpens(): Promise<void> {
  const held = recordedOpens();
  const ids = Object.keys(held).filter((liveStreamId) => !openOrigins.has(liveStreamId));
  if (ids.length === 0) return;
  const config = await getConfig();
  // Credentials that could not be read are not credentials for another server: the records wait.
  if (didConfigReadFail()) return;
  let accounts: Awaited<ReturnType<typeof getSavedAccounts>> | null = null;
  for (const liveStreamId of ids) {
    const open = held[liveStreamId];
    if (open.server === config.server && config.apiKey) {
      await closeLiveStream(liveStreamId, { ...open, apiKey: config.apiKey });
      continue;
    }
    try {
      accounts ??= await getSavedAccounts();
    } catch {
      // A temporarily unavailable keychain cannot establish that the account was removed.
      return;
    }
    const trimmed = open.server.replace(/\/+$/, "");
    const account = accounts.find((a) => a.deviceId === open.deviceId && a.serverUrl.replace(/\/+$/, "") === trimmed);
    const token = account ? await SecureStore.getItemAsync(accountTokenKey(account.serverId, account.userId)).catch(() => undefined) : null;
    if (token === undefined || openOrigins.has(liveStreamId)) continue;
    if (token) await closeLiveStream(liveStreamId, { ...open, apiKey: token });
    else {
      const channel = channelOfStream.get(liveStreamId);
      await forgetStream(liveStreamId, channel, channel ? providerOpens.get(channel) : undefined);
    }
  }
  const kept = ids.filter((liveStreamId) => liveStreamId in recordedOpens()).length;
  logger.info("Live opens left by a previous run", { service: "LiveTv", count: ids.length, kept });
}

async function liveTvRequest(path: string, init: RequestInit = {}, timeout: number = API_TIMEOUTS.NORMAL, expected?: JellyfinConfig): Promise<Response> {
  const config = await getConfig();
  if (expected && (expected.server !== config.server || expected.userId !== config.userId || expected.apiKey !== config.apiKey)) throw new Error("Recording session changed");
  if (!config.server || !config.apiKey || !config.userId) throw new Error("Jellyfin server not configured.");
  const headers = { Accept: "application/json", "Content-Type": "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey), ...(init.headers ?? {}) };
  const response = await fetchWithTimeout(`${config.server}${path}`, { ...init, headers }, timeout);
  if (!response.ok) throwRequestError(response, `Live TV request failed: ${response.status}`);
  return response;
}

async function userQuery(extra: Record<string, string> = {}): Promise<string> {
  const config = await getConfig();
  return new URLSearchParams({ userId: config.userId ?? "", ...extra }).toString();
}

export interface GuideWindow {
  /** Channels whose programs to load; every channel when empty. */
  channelIds: string[];
  startMs: number;
  endMs: number;
}

/** Every program overlapping the window, by start time; image tags for the cell's thumbnail, no user data. */
export async function fetchGuidePrograms({ channelIds, startMs, endMs }: GuideWindow): Promise<JellyfinProgram[]> {
  const config = await getConfig();
  const body = {
    UserId: config.userId,
    ChannelIds: channelIds.length > 0 ? channelIds : undefined,
    MinEndDate: new Date(startMs).toISOString(),
    MaxStartDate: new Date(endMs).toISOString(),
    SortBy: ["StartDate"],
    EnableImages: true,
    EnableUserData: false,
    EnableTotalRecordCount: false,
    Fields: ["ChannelInfo", "Genres", "PrimaryImageAspectRatio"],
  };
  const response = await liveTvRequest("/LiveTv/Programs", { method: "POST", body: JSON.stringify(body) }, API_TIMEOUTS.EXTENDED);
  const json = await response.json();
  return (json.Items ?? []) as JellyfinProgram[];
}

/** When the server's guide ends: the start of its last program, or null for a guide with none. */
export async function fetchGuideHorizon(): Promise<number | null> {
  const config = await getConfig();
  const body = {
    UserId: config.userId,
    SortBy: ["StartDate"],
    SortOrder: ["Descending"],
    Limit: 1,
    EnableImages: false,
    EnableUserData: false,
    EnableTotalRecordCount: false,
    Fields: [],
  };
  const response = await liveTvRequest("/LiveTv/Programs", { method: "POST", body: JSON.stringify(body) });
  const json = await response.json();
  const start = ((json.Items ?? []) as JellyfinProgram[])[0]?.StartDate;
  return start ? Date.parse(start) : null;
}

export async function fetchTimers(): Promise<JellyfinTimer[]> {
  const response = await liveTvRequest("/LiveTv/Timers");
  const json = await response.json();
  return (json.Items ?? []) as JellyfinTimer[];
}

export async function fetchSeriesTimers(): Promise<JellyfinSeriesTimer[]> {
  const response = await liveTvRequest("/LiveTv/SeriesTimers");
  const json = await response.json();
  return (json.Items ?? []) as JellyfinSeriesTimer[];
}

/** The server's prefilled timer for a program; the same body creates a single timer or a series rule. */
export async function fetchTimerDefaults(programId?: string): Promise<JellyfinSeriesTimer> {
  const query = programId ? `?programId=${encodeURIComponent(programId)}` : "";
  const response = await liveTvRequest(`/LiveTv/Timers/Defaults${query}`);
  return (await response.json()) as JellyfinSeriesTimer;
}

/** A timer write starts or stops a recording, so cached recording reads go stale at once. */
async function invalidateAfterTimerWrite(recordingItemId?: string): Promise<void> {
  const config = await getConfig();
  invalidateRecordingReads(config.userId, recordingItemId);
}

export async function createTimer(defaults: JellyfinSeriesTimer): Promise<void> {
  await liveTvRequest("/LiveTv/Timers", { method: "POST", body: JSON.stringify(defaults) });
  await invalidateAfterTimerWrite();
}

export async function createSeriesTimer(defaults: JellyfinSeriesTimer): Promise<void> {
  await liveTvRequest("/LiveTv/SeriesTimers", { method: "POST", body: JSON.stringify(defaults) });
  await invalidateAfterTimerWrite();
}

// Jellyfin can acknowledge DELETE before FFmpeg exits. On this server a ten-second shutdown
// timeout requeued the same timer one minute later. Only cancel a pending retry of that ID.
const STOP_SETTLE_MS = 12_000;
const RECORDING_REFRESH_MS = 2_000;

export async function cancelTimer(timerId: string, recordingItemId?: string, running = !!recordingItemId): Promise<void> {
  const session = await getConfig();
  const path = `/LiveTv/Timers/${encodeURIComponent(timerId)}`;
  const remove = async () => {
    await liveTvRequest(path, { method: "DELETE" }, API_TIMEOUTS.EXTENDED, session);
    invalidateRecordingReads(session.userId, recordingItemId);
  };
  const remaining = async () => {
    const response = await liveTvRequest("/LiveTv/Timers", {}, API_TIMEOUTS.NORMAL, session);
    const { Items } = (await response.json()) as { Items: JellyfinTimer[] };
    return Items.find((timer) => timer.Id === timerId && timer.Status !== "Cancelled" && timer.Status !== "Completed");
  };

  await remove();
  if (!running) return;
  // DELETE can return while Jellyfin still reports a zero-byte item. Refresh the library
  // during shutdown, then again on confirmation so an early read cannot leave the grid stale.
  const refresh = setTimeout(() => invalidateRecordingReads(session.userId, recordingItemId), RECORDING_REFRESH_MS);
  try {
    await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));
  } finally {
    clearTimeout(refresh);
  }
  const timer = await remaining();
  if (!timer) {
    invalidateRecordingReads(session.userId, recordingItemId);
    return;
  }
  const untilStart = Date.parse(timer.StartDate) - Date.now();
  if (timer.Status === "New" && untilStart > 0 && untilStart <= 60_000) {
    await remove();
    if (!(await remaining())) return;
  }
  throw new Error("Jellyfin still lists the stopped recording timer");
}

export async function cancelSeriesTimer(seriesTimerId: string): Promise<void> {
  await liveTvRequest(`/LiveTv/SeriesTimers/${encodeURIComponent(seriesTimerId)}`, { method: "DELETE" });
  await invalidateAfterTimerWrite();
}

/** Whether the account may schedule and cancel recordings; the server answers 403 to timer writes without it. */
export async function fetchLiveTvManagement(): Promise<boolean> {
  const response = await liveTvRequest("/Users/Me");
  const user = (await response.json()) as { Policy?: { EnableLiveTvManagement?: boolean } };
  return user.Policy?.EnableLiveTvManagement === true;
}

/** Every recordings library's folder id, the CollectionFolder an item's Ancestors name as its library. */
export async function fetchRecordingFolderIds(): Promise<string[]> {
  const config = await getConfig();
  return cachedRequest(
    `recordingFolders:${config.server}:${config.userId}`,
    async () => {
      const response = await liveTvRequest(`/LiveTv/Recordings/Folders?${await userQuery()}`, {}, API_TIMEOUTS.QUICK);
      const json = (await response.json()) as { Items?: { Id: string }[] };
      return (json.Items ?? []).map((folder) => folder.Id);
    },
    CACHE.DEFAULT_TTL_MS,
  );
}

/** Finished recordings, ordinary playable items in the server's recordings library. */
export async function fetchRecordings(): Promise<{ items: JellyfinItem[]; total?: number }> {
  const response = await liveTvRequest(
    `/LiveTv/Recordings?${await userQuery({ enableImages: "true", enableUserData: "true", fields: "PrimaryImageAspectRatio,Overview,MediaSources", sortBy: "StartDate", sortOrder: "Descending" })}`,
  );
  const json = await response.json();
  return { items: withoutRefusedRecordings((json.Items ?? []) as JellyfinItem[]), total: json.TotalRecordCount };
}

/** The recordings being written now, for a home row: null on failure, never a throw. */
export async function fetchActiveRecordings(limit = 12): Promise<JellyfinItem[] | null> {
  try {
    const query = await userQuery({ isInProgress: "true", limit: String(limit), enableImages: "true", enableUserData: "true", fields: "PrimaryImageAspectRatio", enableTotalRecordCount: "false" });
    const response = await liveTvRequest(`/LiveTv/Recordings?${query}`, {}, API_TIMEOUTS.QUICK);
    const json = (await response.json()) as { Items?: JellyfinItem[] };
    return withoutRefusedRecordings(json.Items ?? []);
  } catch (error) {
    logger.warn("Failed to fetch active recordings", error, { service: "LiveTv" });
    return null;
  }
}

/** The recording a timer is writing now; null while it has none. */
export async function fetchInProgressRecording(timerId: string): Promise<JellyfinItem | null> {
  const response = await liveTvRequest(`/LiveTv/Recordings?${await userQuery({ isInProgress: "true" })}`, {}, API_TIMEOUTS.QUICK);
  const json = (await response.json()) as { Items?: (JellyfinItem & { TimerId?: string })[] };
  return json.Items?.find((item) => item.TimerId === timerId) ?? null;
}

/** Drops a recording's library entry under the Live TV permission; the server leaves its file on disk. */
export async function deleteRecording(itemId: string): Promise<void> {
  await liveTvRequest(`/LiveTv/Recordings/${encodeURIComponent(itemId)}`, { method: "DELETE" });
  await invalidateAfterTimerWrite(itemId);
  invalidateItemRemoved((await getConfig()).userId, itemId);
}

/** The first bytes of a recording's file as written so far; empty while nothing has reached disk (the server answers 416). */
export async function readRecordingStart(itemId: string): Promise<Uint8Array> {
  const config = await getConfig();
  if (!config.server || !config.apiKey) throw new Error("Jellyfin server not configured.");
  const response = await fetchWithTimeout(
    `${config.server}/Items/${encodeURIComponent(itemId)}/Download`,
    { headers: { Authorization: getAuthHeader(config.deviceId, config.apiKey), Range: "bytes=0-187" } },
    API_TIMEOUTS.QUICK,
  );
  if (response.status === 416) return new Uint8Array(0);
  if (!response.ok) throwRequestError(response, `Recording read failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function fetchProgram(programId: string): Promise<JellyfinProgram> {
  const response = await liveTvRequest(`/LiveTv/Programs/${encodeURIComponent(programId)}?${await userQuery({ fields: "PrimaryImageAspectRatio" })}`);
  return (await response.json()) as JellyfinProgram;
}
