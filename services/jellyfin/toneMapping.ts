/** Whether the server converts HDR colors when it transcodes, from its encoding options. */
import { logger } from "@/utils/logger";
import { API_TIMEOUTS } from "./constants";
import { fetchWithTimeout } from "./http";
import { getAuthHeader, getConfig } from "./session";

export interface EncodingOptions {
  HardwareAccelerationType?: string;
  EnableTonemapping?: boolean;
  EnableVppTonemapping?: boolean;
  EnableVideoToolboxTonemapping?: boolean;
}

/** Null when the options do not settle it. Jellyfin's software filters tone map whatever the switches say. */
export function toneMappingEnabled(options: EncodingOptions): boolean | null {
  const hardware = options.HardwareAccelerationType?.toLowerCase();
  if (hardware === undefined) return null;
  if (hardware === "none" || hardware === "") return true;
  if (options.EnableTonemapping) return true;
  if (hardware === "videotoolbox") return options.EnableVideoToolboxTonemapping === true;
  if (hardware === "qsv") return options.EnableVppTonemapping === true;
  // VPP tone mapping under VAAPI is Intel only, and the options do not name the GPU.
  if (hardware === "vaapi") return options.EnableVppTonemapping ? null : false;
  return hardware === "nvenc" || hardware === "amf" || hardware === "rkmpp" ? false : null;
}

/** The signed-in server's answer; null when it cannot be read. */
export async function readServerToneMapping(): Promise<boolean | null> {
  try {
    const config = await getConfig();
    if (!config.server || !config.apiKey) return null;
    const response = await fetchWithTimeout(
      `${config.server}/System/Configuration/encoding`,
      { method: "GET", headers: { Accept: "application/json", Authorization: getAuthHeader(config.deviceId, config.apiKey) } },
      API_TIMEOUTS.QUICK,
    );
    if (!response.ok) throw new Error(`Failed to read encoding options: ${response.status}`);
    return toneMappingEnabled((await response.json()) as EncodingOptions);
  } catch (error) {
    logger.warn("Tone mapping read failed", error, { service: "ToneMapping" });
    return null;
  }
}
