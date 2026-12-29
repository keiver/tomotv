/**
 * The engine session's startup measurement and link steering. No native calls, so every
 * decision here is testable without the native module.
 */
import { IdentifiedError, PLAYBACK_ERROR_IDS } from "./errorIds";
import { FORWARD_BUFFER_AUTOMATIC_SECONDS, FORWARD_BUFFER_BYTES, LINK_CAP_HYSTERESIS, LINK_CAP_SHARE, LINK_CLIMB_MARGIN, SLIPSTREAM_FORWARD_BUFFER_SECONDS } from "./playbackConstants";
import type { ThroughputSample } from "./throughput";

/** One session's throughput samples and the subscription feeding them. */
export type ThroughputWatch = { samples: ThroughputSample[]; unsubscribe: (() => void) | null; handedOver: boolean };

/** Ends the subscription and the samples. `handedOver` belongs to the item, not the watch. */
export function dropThroughputWatch(watch: ThroughputWatch): void {
  watch.unsubscribe?.();
  watch.unsubscribe = null;
  watch.samples = [];
}

/** How the pre-flight ended: the first segment's sample, the engine's failure, or null at the deadline. */
export type PreflightOutcome = ThroughputSample | { failed: string } | null;

/** The server answered the engine's read with a 404: the transcode lane reads the same path. */
export class EngineInputMissingError extends IdentifiedError {
  constructor(message: string) {
    super(PLAYBACK_ERROR_IDS.INPUT_404, message);
  }
}

/** A channel's provider answered the engine's read with a 429; the server reads the same account. */
export class LiveProviderFullError extends IdentifiedError {
  constructor(message: string) {
    super(PLAYBACK_ERROR_IDS.LIVE_LIMIT, message);
  }
}

export interface PreflightGate {
  /** Hand the gate an outcome. False once the gate is closed. */
  settle: (outcome: PreflightOutcome) => boolean;
  /** Wait for the next outcome, or null at the deadline. */
  next: (ms: number) => Promise<PreflightOutcome>;
  close: () => void;
}

/**
 * Settled by the first sample or failure, null at each deadline. An outcome that lands
 * between two waits is held for the next one.
 */
export function createPreflightGate(): PreflightGate {
  let open = true;
  let waiting: ((outcome: PreflightOutcome) => void) | null = null;
  const early: PreflightOutcome[] = [];

  return {
    settle(outcome) {
      if (!open) return false;
      if (waiting) {
        const resolveFirst = waiting;
        waiting = null;
        resolveFirst(outcome);
      } else {
        early.push(outcome);
      }
      return true;
    },
    next(ms) {
      return new Promise<PreflightOutcome>((resolve) => {
        if (early.length > 0) {
          resolve(early.shift() ?? null);
          return;
        }
        const deadline = setTimeout(() => {
          waiting = null;
          resolve(null);
        }, ms);
        waiting = (outcome) => {
          clearTimeout(deadline);
          resolve(outcome);
        };
      });
    },
    close() {
      open = false;
    },
  };
}

export interface EngineProgressReading {
  alive: boolean;
  bytesRead: number;
  elapsedSeconds: number;
  readSeconds: number;
  readWindowSeconds?: number;
  /** The engine's source state; anything but "ready" is a start still opening, probing or hunting a keyframe. */
  sourceState?: string;
}

/**
 * A deadline that finds the session alive and still pulling bytes at the link's pace is the
 * link's deadline, not the engine's. Before the source is ready no read loop runs, so the bytes
 * the open and the probe pull are the only measure; once it runs, the read share is.
 */
export function stillPullingInput<T extends EngineProgressReading>(progress: T | null | undefined, bytesSeen: number, readBoundShare: number): progress is T {
  if (progress == null || !progress.alive || progress.bytesRead <= 0 || progress.bytesRead <= bytesSeen || progress.elapsedSeconds <= 0) return false;
  if (progress.sourceState !== undefined && progress.sourceState !== "ready") return true;
  // Opening and probing accrue wall time before packet reads are timed.
  const windowSeconds = progress.readWindowSeconds ?? progress.elapsedSeconds;
  return windowSeconds > 0 && progress.readSeconds / windowSeconds >= readBoundShare;
}

/** The session is alive and read more since `bytesSeen`, at any pace: with the server off, the only reason to keep waiting. */
export function engineStillReading<T extends EngineProgressReading>(progress: T | null | undefined, bytesSeen: number): progress is T {
  return progress != null && progress.alive && progress.bytesRead > Math.max(0, bytesSeen);
}

/**
 * The ceiling AVPlayer picks its variant under. Never below the smallest variant the master
 * lists: a cap under all of them leaves AVPlayer nothing it may play and it wanders between
 * every one without showing a frame (drill S5 at 0.6 Mb/s). Never below the copy while the engine
 * admits it (`copyFloorBps`). Null when the move is too small to be worth re-evaluating the variant for.
 */
export function nextLinkCap(input: { bps: number; currentCap: number; floorBps: number; copyFloorBps?: number }): number | null {
  const copyFloor = input.copyFloorBps ?? 0;
  const cap = Math.max(Math.round(input.bps * LINK_CAP_SHARE), input.floorBps, copyFloor);
  // A cap below the copy the engine admits is lifted however small the move.
  const liftsToCopy = copyFloor > input.currentCap;
  if (input.currentCap > 0 && !liftsToCopy && Math.abs(cap - input.currentCap) < input.currentCap * LINK_CAP_HYSTERESIS) return null;
  return cap;
}

/**
 * Forward buffer for the variant playing at `bps`: the byte budget in seconds, never under the
 * startup depth. Null (automatic) when the variant is unknown or the budget reaches automatic.
 */
export function forwardBufferFor(bps: number, rate: "source" | "variant" = "variant"): number | null {
  if (!Number.isFinite(bps) || bps <= 0) return null;
  const seconds = (FORWARD_BUFFER_BYTES * 8) / bps;
  if (seconds >= FORWARD_BUFFER_AUTOMATIC_SECONDS) return null;
  // The file rate precedes audio conversion and repackaging. Round that estimate down.
  return Math.max(SLIPSTREAM_FORWARD_BUFFER_SECONDS, rate === "source" ? Math.floor(seconds) : Math.round(seconds));
}

/**
 * Whether the link has room for the chapter grabber, which decodes keyframes off the source beside
 * the stream: only a link that carries the copy with the master's own margin. A session with a
 * ladder that has not heard from the link yet has no room to claim.
 */
export function linkAffordsChapterFrames(bps: number | null, sourceBps: number): boolean {
  return bps !== null && sourceBps > 0 && bps >= sourceBps * LINK_CLIMB_MARGIN;
}

export interface KeptForInput {
  belowRealtime: boolean;
  live: boolean;
  /** A Slipstream rung is declared, so the primary is never the startup gate. */
  tierDeclared: boolean;
  /** The segment was slow because the input arrived slowly, not because the device is slow. */
  readBound: boolean;
  serverTranscodingAllowed?: boolean;
}

/**
 * Why a below-realtime engine is KEPT instead of routed to the server. Anything below
 * realtime with none of these reasons is the device's fault and hands over.
 */
export function keptForReason(input: KeptForInput): "tier" | "live" | "link" | "noServer" | null {
  if (!input.belowRealtime) return null;
  // A live channel stays on the engine whatever timed it: the broadcast's own pace, or a device
  // that waits and buffers, since nothing else may play a channel.
  if (input.live) return "live";
  if (input.tierDeclared) return "tier";
  if (input.readBound) return "link";
  if (input.serverTranscodingAllowed === false) return "noServer";
  return null;
}
