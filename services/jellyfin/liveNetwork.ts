import { AppState } from "react-native";
import { releaseLiveRing, resetOriginReach } from "@keiver/tomo-live";
import { subscribeNetworkPath } from "@/services/localNetworkIdentity";
import { invalidateByPrefix } from "@/services/requestCache";
import { fetchWithTimeout } from "./http";
import { getAuthHeader, type JellyfinConfig } from "./session";

let endpoint: { server: string; user: string; expires: number; outside: Promise<boolean | undefined> } | undefined;
let watching = false;
let generation = 0;

export function resetLiveNetwork(): void {
  generation++;
  if (endpoint) invalidateByPrefix("tunerGroups:");
  endpoint = undefined;
  resetOriginReach();
  void releaseLiveRing();
}

export function watchLiveNetwork(): void {
  if (watching) return;
  watching = true;
  // The first report describes the current path. Every later path can change reachability, even when still online.
  let initial = true;
  subscribeNetworkPath(() => {
    if (!initial) resetLiveNetwork();
    initial = false;
  });
  AppState.addEventListener("change", (state) => {
    if (state === "active") resetLiveNetwork();
  });
}

/** Only an explicit outside answer changes routing. Optional metadata cannot expire a login. */
async function readEndpoint(config: JellyfinConfig): Promise<boolean | undefined> {
  try {
    const headers = { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };
    const response = await fetchWithTimeout(`${config.server}/System/Endpoint`, { headers }, 1500);
    if (!response.ok) return;
    const info = await response.json();
    if (typeof info.IsInNetwork === "boolean") return !info.IsInNetwork && info.IsLocal !== true;
  } catch {
    // Older servers and reverse proxies can omit this endpoint.
  }
}

export async function outsideServerNetwork(config: JellyfinConfig): Promise<boolean> {
  watchLiveNetwork();
  const gen = generation;
  if (!endpoint || endpoint.server !== config.server || endpoint.user !== config.userId || endpoint.expires <= Date.now()) {
    endpoint = { server: config.server, user: config.userId, expires: Date.now() + 120_000, outside: readEndpoint(config) };
  }
  const current = endpoint;
  const outside = await current.outside;
  if (gen !== generation || current !== endpoint) throw new Error("Live network changed during resolution");
  if (outside === undefined) current.expires = Math.min(current.expires, Date.now() + 5000);
  return outside === true;
}
