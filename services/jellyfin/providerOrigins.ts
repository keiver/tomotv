/** Provider identity for server channels whose tuner playlist is unavailable on this network.
 * Keep only the broker key and matched source, never a stream URL, headers or a stand-in row. */
import { matchingTuner } from "@/services/liveSources";
import { getLiveTvPreferences, type LiveTvPreferences } from "@/services/liveTvPreferences";
import { cachedRequest, invalidateByPrefix } from "@/services/requestCache";
import type { JellyfinMediaSource } from "@/types/jellyfin";
import { originKeyOf, playlistChannelById, splitPipeHeaders, type PlaylistOrigin } from "@keiver/tomo-live";
import { API_TIMEOUTS } from "./constants";
import { fetchWithTimeout } from "./http";
import { RELAY_PATH } from "./liveInput";
import { getAuthHeader, getConfig } from "./session";

interface Provider {
  originKey: string;
  source: string | null;
}
const providers = new Map<string, Provider>();
const retryAfter = new Map<string, number>();
let recordingLimits: LiveTvPreferences["connectionLimits"] | undefined;
let generation = 0;

/** The app's recording watcher reconciles a newly identified provider before admission. */
const listeners = new Set<(originKey: string) => Promise<void>>();

export function subscribeProviderResolved(listener: (originKey: string) => Promise<void>): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function providerResolved(originKey: string): Promise<void> {
  const gen = generation;
  await Promise.all([...listeners].map((listener) => listener(originKey)));
  if (gen !== generation) throw new Error("Live provider changed during resolution");
}

export function resetProviderOrigins(): void {
  generation++;
  providers.clear();
  retryAfter.clear();
  recordingLimits = undefined;
}

export function hasResolvedProviders(): boolean {
  return providers.size > 0;
}

export function providerOrigin(channelId: string): string | undefined {
  return playlistChannelById(channelId)?.originKey ?? providers.get(channelId)?.originKey;
}

export function providerBudgetSources(): PlaylistOrigin[] {
  const origins: PlaylistOrigin[] = [];
  for (const [id, { originKey, source }] of providers) {
    if (source && !playlistChannelById(id)) origins.push({ originKey, channels: 1, sources: [source] });
  }
  return origins;
}

/** The stored tuner URL and full stream line determine Jellyfin's id, even on different ports.
 * Saved limits can be available before the first tuner config read completes. */
export async function rememberProvider(channelId: string, path: string, tunerUrls?: string[]): Promise<Provider> {
  const originKey = originKeyOf(splitPipeHeaders(path).url);
  const known = providers.get(channelId);
  if (known?.originKey === originKey && known.source) return known;
  const gen = generation;
  const limits = getLiveTvPreferences().connectionLimits;
  const candidates = [...new Set([...(tunerUrls ?? []), ...Object.keys(limits)])];
  const source = candidates.length ? await matchingTuner(channelId, path, candidates) : null;
  if (gen !== generation) throw new Error("Live provider changed during resolution");
  if (source === undefined && candidates.some((url) => limits[url])) throw new Error("Resolving saved playlist limits requires an updated native tuner module");
  const provider = { originKey, source: source ?? null };
  providers.set(channelId, provider);
  return provider;
}

/** Only a confirmed non-HTTP source can be ruled out. Failed metadata reads reject so
 * the request cache never treats an unidentified recording as a free connection. */
export async function recordingProvider(channelId: string): Promise<Provider | null> {
  const known = providers.get(channelId);
  const limits = getLiveTvPreferences().connectionLimits;
  if (known?.source || (known && !Object.keys(limits).length)) return known;
  // An unmatched result only rules out the playlists checked at the time of the lookup.
  if (recordingLimits !== limits) {
    invalidateByPrefix("recordingProvider:");
    recordingLimits = limits;
  }
  const gen = generation;
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId || gen !== generation) throw new Error("Recording provider unavailable");
  // A wall of cards shares one lookup. Back off failed reads across successive cards too.
  if ((retryAfter.get(channelId) ?? 0) > Date.now()) throw new Error("Recording provider lookup pending");
  retryAfter.delete(channelId);
  return cachedRequest(
    `recordingProvider:${gen}:${config.server}:${config.userId}:${channelId}`,
    async () => {
      const headers = { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };
      const response = await fetchWithTimeout(`${config.server}/Items/${channelId}/PlaybackInfo?UserId=${config.userId}`, { headers }, API_TIMEOUTS.SHORT);
      if (!response.ok) throw new Error(`Recording provider lookup failed (${response.status})`);
      const source: JellyfinMediaSource | undefined = (await response.json()).MediaSources?.[0];
      if (gen !== generation || !source?.Path || !source.Protocol || RELAY_PATH.test(source.Path)) throw new Error("Recording provider missing from PlaybackInfo");
      if (!/^https?$/i.test(source.Protocol)) return null;
      if (!/^https?:\/\//i.test(source.Path)) throw new Error("Recording provider URL unavailable");
      return rememberProvider(channelId, source.Path);
    },
    60_000,
  ).catch((error) => {
    if (gen === generation) retryAfter.set(channelId, Date.now() + 2_000);
    throw error;
  });
}
