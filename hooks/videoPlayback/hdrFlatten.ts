/**
 * HDR video on a screen that refuses it. The engine copies an HDR source into a PQ or HLG variant;
 * an Apple TV on an SDR-only screen does not play it. AVPlayer either never requests a segment, or fails
 * the open with one of the codes below. The app learns the screen from that failure (no display API
 * tells the two apart, see services/hdrFlatten.ts) and asks the engine for an SDR picture instead.
 */
import { REQUEST_STAGES } from "@keiver/tomo-engine";
import { sourceVideoRange } from "@/services/jellyfin/media";
import type { JellyfinVideoItem } from "@/types/jellyfin";
import { PLAYBACK_ERROR_IDS } from "@/utils/errorIds";
import type { PlaybackMode } from "./machine";

/** AVFoundation -11868 "cannot open" and CoreMedia -12927 "PQ in a variant that does not say so", measured on an Apple TV 4K. */
export const HDR_OPEN_REFUSAL_CODES = [-11868, -12927];

/** The source carries PQ or HLG video, which the engine copies unless told to flatten it. */
export function isHdrSource(item: JellyfinVideoItem | null | undefined): boolean {
  const range = sourceVideoRange(item);
  return range === "PQ" || range === "HLG";
}

/** The player never opened the HDR copy in time, or AVPlayer refused it outright. */
export function isHdrCopyRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errorId, code } = error as { errorId?: unknown; code?: unknown };
  return errorId === PLAYBACK_ERROR_IDS.OPEN_TIMEOUT || (typeof code === "number" && HDR_OPEN_REFUSAL_CODES.includes(code));
}

/** One restart on the engine with the picture flattened to SDR, only for a copy of an HDR source that failed this way. */
export function shouldFlattenHdr(input: { live: boolean; engineLane: boolean; hdrCopy: boolean; error: unknown }): boolean {
  return !input.live && input.engineLane && input.hdrCopy && isHdrCopyRefusal(input.error);
}

/**
 * Whether the open deadline bounds this play. A movie on the engine over a link the server cannot relieve
 * waits out a slow open, because a slow link is not the engine's fault. Once the engine has produced its first
 * segment in realtime the link is cleared, so an open that still does not happen is the player's.
 */
export function boundsOpen(input: { live: boolean; gateway: boolean; mode: PlaybackMode; linkHeld: boolean; engineProven: boolean }): boolean {
  if (input.live) return true;
  if (!(input.gateway || input.mode === "localRemux" || input.mode === "direct")) return false;
  return !(input.mode === "localRemux" && input.linkHeld && !input.engineProven);
}

/** How long a player may hold the media playlist without asking for the video init or a segment before the copy counts as refused. */
export const HDR_FIRST_REQUEST_GRACE_MS = 8_000;

/**
 * The early refusal signal. AVPlayer reads the master and the media playlist of an HDR copy it will not play, then
 * asks for no init and no segment, while the engine has the data ready. This watch calls `onRefused` once the grace
 * passes after the media playlist went out with no video request, instead of waiting for the open deadline.
 */
export function watchHdrRefusal(onRefused: () => void, graceMs: number = HDR_FIRST_REQUEST_GRACE_MS) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let asked = false;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return {
    stage(stage: string) {
      if (stage === REQUEST_STAGES.firstMediaRequest) {
        asked = true;
        clear();
      } else if (stage === REQUEST_STAGES.mediaPlaylistServed && !asked && !timer) {
        timer = setTimeout(onRefused, graceMs);
      }
    },
    cancel: clear,
  };
}
