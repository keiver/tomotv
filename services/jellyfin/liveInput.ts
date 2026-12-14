/** The engine opens provider streams under the provider's connection budget. */
import { isOriginLaneAvailable, mergeOriginHeaders, originKeyOf, originReach, splitPipeHeaders } from "@keiver/tomo-live";
import type { JellyfinMediaSource } from "@/types/jellyfin";

export { originKeyOf, splitPipeHeaders };

export interface RawLiveInput {
  url: string;
  headers?: Record<string, string>;
  /** The provider whose connections the read counts against; the engine learns each provider's limit from its refusals. */
  originKey: string;
}

export const RELAY_PATH = /\/LiveTv\/LiveStreamFiles\//i;
const STREAM_PROTOCOLS = /^(?:udp|rtp|rtsp|rtmps?|mmsh|mmst):\/\/[^/?#\s]+/i;

/** A tuner with a stream limit or looping may require Jellyfin to open it first. */
export function rawLiveInput(source: JellyfinMediaSource, opened = false): RawLiveInput | null {
  if (!source.Path || (!opened && source.SupportsDirectPlay === false)) return null;
  const { url, headers: own } = splitPipeHeaders(source.Path);
  // Jellyfin can report MMS as Http or File. HDHomeRun's Udp entry carries an HTTP device address.
  if (STREAM_PROTOCOLS.test(url)) return { url, originKey: originKeyOf(url) };
  if (!opened && source.SupportsDirectPlay !== true) return null;
  if (!/^https?$/i.test(source.Protocol ?? "") || !/^https?:\/\//i.test(url) || /\.(?:m3u8?|mpd)(?:$|\?)/i.test(url) || RELAY_PATH.test(url)) return null;
  return { url, headers: mergeOriginHeaders(source.RequiredHttpHeaders, own), originKey: originKeyOf(url) };
}

/** Jellyfin's M3U tuner shares HTTP transport streams. It checks the MIME type for extensionless URLs. */
export async function needsSharedRelay(source: JellyfinMediaSource, input: RawLiveInput): Promise<boolean> {
  if (source.RequiresOpening === false || source.LiveStreamId || !/^https?:\/\//i.test(input.url) || !isOriginLaneAvailable()) return false;
  const path = input.url.split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/]+/i, "");
  if (/\.[^/]+$/.test(path) && !/\.(?:ts|tsv|m2t)$/i.test(path)) return false;
  // TCP only. Never use an HTTP or playback failure to retry against the same provider account.
  return (await originReach(input.url)) !== "reachable";
}
