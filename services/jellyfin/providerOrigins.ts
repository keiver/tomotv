/** Provider identity for server channels whose tuner playlist is unavailable on this network.
 * Keep only the broker key and matched source, never a stream URL, headers or a stand-in row. */
import { matchingTuner } from "@/services/liveSources";
import { getLiveTvPreferences } from "@/services/liveTvPreferences";
import { cachedRequest } from "@/services/requestCache";
import type { JellyfinMediaSource } from "@/types/jellyfin";
import { originKeyOf, playlistChannelById, splitPipeHeaders, type PlaylistOrigin } from "@keiver/tomo-live";
import { API_TIMEOUTS } from "./constants";
import { fetchWithTimeout } from "./http";
import { getAuthHeader, getConfig } from "./session";

interface Provider {
  originKey: string;
  source: string | null;
}
const providers = new Map<string, Provider>();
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
  await Promise.all([...listeners].map((listener) => listener(originKey)));
}

export function resetProviderOrigins(): void {
  generation++;
  providers.clear();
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
  const candidates = tunerUrls ?? Object.keys(limits);
  const source = candidates.length ? await matchingTuner(channelId, path, candidates) : null;
  if (gen !== generation) throw new Error("Live provider changed during resolution");
  if (source === undefined && candidates.some((url) => limits[url])) throw new Error("Resolving saved playlist limits requires an updated native tuner module");
  const provider = { originKey, source: source ?? null };
  providers.set(channelId, provider);
  return provider;
}

/** A recording can occupy the only slot on another channel of the same provider. For
 * an unseen recording ask Jellyfin for metadata only, never a tune or provider probe. */
export async function recordingProvider(channelId: string): Promise<Provider | null> {
  const gen = generation;
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId || gen !== generation) return null;
  return cachedRequest(
    `recordingProvider:${gen}:${config.server}:${config.userId}:${channelId}`,
    async () => {
      const headers = { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };
      const response = await fetchWithTimeout(`${config.server}/Items/${channelId}/PlaybackInfo?UserId=${config.userId}`, { headers }, API_TIMEOUTS.SHORT);
      if (!response.ok) return null;
      const source: JellyfinMediaSource | undefined = (await response.json()).MediaSources?.[0];
      if (gen !== generation || !source?.Path || !/^https?$/i.test(source.Protocol ?? "") || !/^https?:\/\//i.test(source.Path)) return null;
      return rememberProvider(channelId, source.Path);
    },
    60_000,
  );
}
