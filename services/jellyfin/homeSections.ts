/**
 * The account's own home page as the server keeps it: which sections, in what order, and the
 * libraries left out of the latest rows. Display data: every read answers a fallback, never a throw.
 */
import { CACHE } from "@/constants/app";
import { cachedRequest } from "@/services/requestCache";
import { JellyfinItem } from "@/types/jellyfin";
import { DEFAULT_HOME_SECTIONS, type HomeSection, parseHomeSections } from "@/utils/homeRows";
import { logger } from "@/utils/logger";
import { API_TIMEOUTS } from "./constants";
import { getDisplayPreferences } from "./displayPreferences";
import { fetchWithTimeout } from "./http";
import { getAuthHeader, getConfig, throwRequestError } from "./session";

const SETTINGS_ID = "usersettings";
const SETTINGS_CLIENT = "emby";
const NEXT_UP_DAYS = 365;

export interface HomeSetup {
  sections: HomeSection[];
  latestExcludes: string[];
}

/** A read that fails answers `known`'s part, the setup last read from this account, else Jellyfin's default. */
export async function fetchHomeSetup(known?: HomeSetup): Promise<HomeSetup> {
  const config = await getConfig();
  const fallback = known ?? { sections: [...DEFAULT_HOME_SECTIONS], latestExcludes: [] };
  if (!config.server || !config.apiKey || !config.userId) return fallback;
  const account = `${config.server}:${config.userId}`;
  const headers = { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) };

  const sections = cachedRequest(`homeSections:${account}`, async () => parseHomeSections((await getDisplayPreferences(SETTINGS_ID, SETTINGS_CLIENT)).CustomPrefs), CACHE.DEFAULT_TTL_MS).catch(
    (error) => {
      logger.warn("Home sections read failed", error, { service: "JellyfinAPI" });
      return fallback.sections;
    },
  );
  const latestExcludes = cachedRequest(
    `homeLatestExcludes:${account}`,
    async () => {
      const response = await fetchWithTimeout(`${config.server}/Users/Me`, { headers }, API_TIMEOUTS.QUICK);
      if (!response.ok) throwRequestError(response, `Failed to read the user settings: ${response.status}`);
      const user = (await response.json()) as { Configuration?: { LatestItemsExcludes?: unknown } };
      const ids = user.Configuration?.LatestItemsExcludes;
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
    },
    CACHE.DEFAULT_TTL_MS,
  ).catch((error) => {
    logger.warn("Latest excludes read failed", error, { service: "JellyfinAPI" });
    return fallback.latestExcludes;
  });

  return { sections: await sections, latestExcludes: await latestExcludes };
}

/** The next unwatched episode of each series in progress, for a home row: null on failure. */
export async function fetchNextUpItems(limit = 24): Promise<JellyfinItem[] | null> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) return null;

  const query = new URLSearchParams({
    userId: config.userId,
    Limit: String(limit),
    Fields: "Path,ImageTags,PrimaryImageAspectRatio,ParentId",
    EnableUserData: "true",
    EnableTotalRecordCount: "false",
    EnableResumable: "false",
    EnableRewatching: "false",
    NextUpDateCutoff: new Date(Date.now() - NEXT_UP_DAYS * 24 * 60 * 60 * 1000).toISOString(),
  });

  try {
    const response = await fetchWithTimeout(
      `${config.server}/Shows/NextUp?${query.toString()}`,
      { method: "GET", headers: { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
      API_TIMEOUTS.QUICK,
    );
    if (!response.ok) throwRequestError(response, `Failed to fetch next up: ${response.status}`);
    const data = (await response.json()) as { Items?: JellyfinItem[] };
    return data.Items ?? [];
  } catch (error) {
    logger.warn("Failed to fetch next up", error, { service: "JellyfinAPI" });
    return null;
  }
}
