/**
 * Whether this device's HDR copies would not open, so HDR video is re-encoded to SDR instead.
 *
 * An Apple TV on an SDR-only screen refuses an HDR copy: AVPlayer either never requests a segment or
 * fails the open (-11868, -12927). No display API tells the two screens apart (measured on an Apple TV 4K
 * on a 1080p SDR television: current and potential EDR headroom 1.0, availableHDRModes still HDR10,
 * eligibleForHDRPlayback true), so the app learns it from the failure and keeps the date. The
 * answer expires, so a new television gets the copy tried again.
 */
import { Settings } from "react-native";

export const HDR_FLATTEN_KEY = "app_hdr_flatten_at";

/** After this long an HDR copy is tried again, in case the screen changed. */
export const HDR_FLATTEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** True while a recorded HDR failure is younger than the expiry. */
export function hdrFlattenRemembered(now: number = Date.now()): boolean {
  const at = Settings.get(HDR_FLATTEN_KEY);
  return typeof at === "number" && at > 0 && now - at < HDR_FLATTEN_TTL_MS;
}

export function rememberHdrFlatten(now: number = Date.now()): void {
  Settings.set({ [HDR_FLATTEN_KEY]: now });
}

export function clearHdrFlatten(): void {
  Settings.set({ [HDR_FLATTEN_KEY]: 0 });
}
