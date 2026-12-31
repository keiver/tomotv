import { useEffect, useState, useMemo, useRef, useCallback, useReducer } from "react";
import { NativeModules, Platform } from "react-native";
import type { VideoRef, OnLoadData, OnProgressData, OnVideoErrorData, OnPlaybackStateChangedData, OnBandwidthUpdateData, AudioTrack, TextTrack, SelectedTrack } from "react-native-video";
import {
  fetchVideoDetails,
  isAudioOnly,
  getTextSubtitleStreams,
  getBurnInSubtitleStream,
  getVideoStreamUrl,
  getTranscodingStreamUrl,
  sourceIsHdr,
  isDemoMode,
  connectToDemoServer,
  refreshConfig,
  getConfig,
  generatePlaySessionId,
  JELLYFIN_TIME,
  closeLiveStream,
  isHardwareTunerSource,
  isLiveSource,
  readRecordingStart,
  type MediaSegmentWindow,
} from "@/services/jellyfinApi";
import { EMPTY_RECORDING_MESSAGE, holdsNoVideo, mayHoldNoVideo } from "@/hooks/videoPlayback/emptyRecording";
import { alignSubtitleTiming as engineAlignSubtitleTiming, playerSourceUrl, setSubtitleTimeOffset, type SubtitleAlignment } from "@keiver/tomo-engine";
import { LIVE_POOR_START_WINDOW_MS, LIVE_START_STEPS, LivePlayback, liveStartBufferSeconds, noteLiveCleanStart, noteLiveStall, stepLiveStartBuffer } from "@keiver/tomo-live";
import { alwaysQualityIndex, exceedsAlwaysQuality, linkRungsAllowed, serverTranscodeAllowed, serverTranscodeBlock, type ServerTranscodeBlock } from "@/services/transcodePolicy";
import { heldImageSubtitleForOrdinal, playsConverted, playsFromDisk, playsRepackaged } from "@/services/downloads/localSource";
import { usePlaybackReporter, type CreditsStart } from "./usePlaybackReporter";
import { audioPlayerManager } from "@/services/audioPlayerManager";
import * as syncPlayManager from "@/services/syncPlayManager";
import { JellyfinVideoItem } from "@/types/jellyfin";
import { logger } from "@/utils/logger";
import { observeFailedItems, hasFailedItem, prepareMultiAudioPlayback, shouldUseMultiAudio, isMultiAudioAvailable, getAudioTracks } from "@/services/multiAudioLoader";
import {
  belowRealtime,
  canRemuxLocally,
  isLocalRemuxAvailable,
  needsSingleServerTranscode,
  tierDeclaredFor,
  engineInputMissing,
  engineInputOverLimit,
  engineProgress,
  engineStarving,
  liveStarving,
  liveSubtitleRenditions,
  localRemuxToken,
  READ_BOUND_SHARE,
  sessionBaseUrl,
  startFrameProvider,
  stopFrameProvider,
  iframeStreamInf,
  serverIFramePlan,
  readBound,
  posterFrameWorkInFlight,
  prepareRemainingTracks,
  resolveSubtitlePick,
  offeredTierBandwidths,
  reportPlayerBuffer,
  slipstreamEligible,
  slipstreamInputBandwidth,
  startLocalRemux,
  startPlaylistShim,
  stopLocalRemux,
  stopPlaylistShim,
  subscribeEngineFailure,
  subscribeEngineLink,
  subscribeEngineStage,
  subscribeEngineThroughput,
  subscribeEngineTier,
  subscribeSubtitleRequests,
  sessionSubtitleRenditions,
  updateSessionSubtitles,
  videoDecodeSupport,
  type SubtitleRendition,
  type ThroughputSample,
} from "@/services/localRemux";
import { channelOnOneConnection, retainLiveSession, takeRingSession, takeWarmDetails, yieldLiveRing } from "@/services/liveRing";
import { takeLivePreview } from "@/services/livePreview";
import { retainLiveTile, takeLiveTile } from "@/services/liveTiles";
import { refreshLiveFrameWhilePlaying } from "@/services/liveFrames";
import { admitOnOneConnection, admitUntilPlaying, isAdmitting, isChannelHeld } from "@/services/recordingHold";
import { recordTimeoutVerdict, rememberedVerdict, recordVerdict } from "@/services/engineVerdicts";
import { downloadManager } from "@/services/downloads/manager";
import { setPlaybackProbeEnabled, probeEmit, probeFirstPlaying, probeProgress, sourceSummary } from "@/services/playbackProbe";
import { resetPlaybackStages, setPlaybackStage } from "@/services/playbackStage";
import {
  getSubtitlePreferenceSync,
  nextPreference,
  observedFromReport,
  reportedSpelling,
  saveSubtitlePreference,
  selectedTextTrackFor,
  type ObservedSubtitle,
  type SubtitlePreference,
} from "@/services/subtitlePreference";
import { audioLanguageToStore, getAudioPreferenceSync, preferredAudioStreamIndex, readAudioPreference, saveAudioPreference } from "@/services/audioPreference";
import { refreshTrackSettings } from "@/services/jellyfin/trackSettings";
import { PlaybackErrorType, classifyPlaybackError, getPlaybackErrorMessage } from "@/utils/errorClassification";
import { t } from "@/services/i18n";
import { errorIdOf, formatErrorRef, IdentifiedError, nativeErrorOf, PLAYBACK_ERROR_IDS, type LaneTag, type PlaybackErrorId } from "@/utils/errorIds";
import { IS_MAC } from "@/utils/hostEnvironment";
import { gatewayMaxBitRate } from "@/services/adaptiveQuality";
import { rememberedBitrate } from "@/services/jellyfin/bitrateTest";
import { QUALITY_PRESETS, type QualityPreset } from "@/services/jellyfin/constants";
import { getCachedConfig, getQualitySettings } from "@/services/jellyfin/session";
import { deviceSubtitles } from "@/services/subtitles/store";
import { videoPlayerReducer, type PlaybackMode, type PlaybackTransport, type VideoPlayerState } from "./videoPlayback/machine";
import {
  automaticRetryDelay,
  boundsOpen,
  engineSpentWithoutServer,
  isPermanentLiveError,
  planErrorRecovery,
  reopensUntilAdmitted,
  ServerTranscodeOffError,
  serverOffForError,
  shouldAutomaticallyRetry,
} from "./videoPlayback/errorRecovery";
import { planLaneGates, selectLane } from "./videoPlayback/laneDecision";
import { resolveResume } from "./videoPlayback/resume";
import { stopVodPrewarm, takeVodPrewarm } from "@/services/vodPrewarm";
import { openSkipTarget, segmentSkipTarget } from "./videoPlayback/segmentSkip";
import { chosenAudioLanguage, isFreshManifestReport, openingAudioStreamIndex, orderAudioTracks, planAudioReport, serverLaneCarriesEveryTrack } from "./videoPlayback/audioTracks";
import {
  classifyObservedChoice,
  forcedSubtitleLanguage,
  keepsCurrentPick,
  pinsCaptionsOn,
  planSubtitleApplication,
  renditionForPlan,
  startingSubtitleRendition,
  subtitleSelectionForReport,
} from "./videoPlayback/subtitleSession";
import { measurementFor, planTranscodePreset } from "./videoPlayback/transcodePreset";
import {
  createPreflightGate,
  dropThroughputWatch,
  EngineInputMissingError,
  engineStillReading,
  forwardBufferFor,
  keptForReason,
  nextLinkCap,
  linkAffordsChapterFrames,
  LiveProviderFullError,
  stillPullingInput,
  type PreflightOutcome,
  type ThroughputWatch,
} from "./videoPlayback/engineSession";
import {
  DIRECT_STALL_DEADLINE_MS,
  ENGINE_PREFLIGHT_CAP_MS,
  ENGINE_SEGMENT_DEADLINE_MS,
  ENGINE_TRACK_RAMP_SEC,
  LIVE_START_DEADLINE_MS,
  LIVE_STALL_DEADLINE_MS,
  PLAYER_BUFFER_REPORT_MS,
  PLAYHEAD_EPSILON_SEC,
  PLAYHEAD_STEP_MAX_SEC,
  SLIPSTREAM_FORWARD_BUFFER_SECONDS,
  SUBTITLE_CAPTURE_SETTLE_MS,
  VOD_OPEN_DEADLINE_MS,
} from "./videoPlayback/constants";

/** The player's own error on a live channel, handed to the controller as the drop's cause. */
class LivePlayerError {
  constructor(readonly error: OnVideoErrorData["error"]) {}
}

// Classification moved to utils/errorClassification.ts so non-player code
// (library, search) can share it; re-exported to keep existing call sites.
export { PlaybackErrorType, classifyPlaybackError, getPlaybackErrorMessage };
export { videoPlayerReducer } from "./videoPlayback/machine";
export type { PlaybackMode, PlaybackError, VideoPlayerAction, VideoPlayerState } from "./videoPlayback/machine";
export { planErrorRecovery } from "./videoPlayback/errorRecovery";
export type { ErrorRecoveryDecision, ErrorRecoveryInput } from "./videoPlayback/errorRecovery";

/**
 * Throws without a ThrowStatement inside the caller's try block, which the React Compiler
 * cannot lower: one there drops memoization for the whole hook.
 */
function fail(message: string): never {
  throw new Error(message);
}

function failServerOff(by: ServerTranscodeBlock): never {
  throw new ServerTranscodeOffError(by);
}

function failWith(id: PlaybackErrorId, message: string): never {
  throw new IdentifiedError(id, message);
}

/** A rejection handler that gives the failure its ID, keeping its message for the classification. */
const rethrowAs = (id: PlaybackErrorId) => (error: unknown) => failWith(id, error instanceof Error ? error.message : String(error));

/** The lane tag the error ID carries. */
function laneTagFor(transport: PlaybackTransport, heldOnDisk: boolean): LaneTag {
  if (transport === "gateway") return "ENG";
  if (transport === "server") return "SRV";
  return heldOnDisk ? "DSK" : "DIR";
}

/** Work of ours on the same cores and the same link, so the sample is not the file's: a
 *  download repackage, and the keyframe decodes the cards and the queue ask for. */
const deviceBusy = () => downloadManager.getState().entries.some((entry) => entry.state === "repackaging") || posterFrameWorkInFlight();

/** Every item starts here; the remembered choice is applied once its tracks exist. */
const SUBTITLES_UNSET: SubtitlePreference = { kind: "system" };

/** AVKit's subtitles On/Off row follows the app's caption display type, never a track selected in code. Synchronous. */
const showCaptionsAlways = () => (NativeModules.DeviceEnvironment as { showCaptionsAlways?: () => void } | undefined)?.showCaptionsAlways?.();

export interface VideoPlaybackConfig {
  videoId: string;
  /**
   * Hold the state machine in IDLE and fetch nothing.
   *
   * For PlayerHost, which is mounted for the whole app session so Picture in
   * Picture can outlive the /player route, and therefore has to sit idle
   * between sessions instead of unmounting.
   */
  skip?: boolean;
  /**
   * Resume state the launching screen already displayed (Continue Watching row).
   * Trusted over the details refetch: the item endpoint can answer with
   * stale/contradictory UserData, wiping a real resume point (2026-08-05).
   */
  startPositionTicks?: number;
  playedAtStart?: boolean;
  onPlaybackEnd?: () => void;
  /** Regression-suite deep links pass probe=1 or the driver's URL; records playback events for it (dev-only). */
  probe?: string;
  /** Windows playback seeks past on reaching them (the phone's commercial auto-skip). */
  skipWindows?: readonly MediaSegmentWindow[];
  /** Where the item's credits begin; leaving from there on counts it watched. */
  creditsStart?: CreditsStart;
}

/** The text rendition of ours the viewer has on. */
export interface ActiveTextSubtitle {
  index: number;
  name: string;
  language: string;
}

export interface VideoPlaybackResult {
  // Player ref for Video component
  videoRef: React.RefObject<VideoRef | null>;

  // Source URI for Video component
  sourceUri: string | null;

  /**
   * Slipstream gateway sessions: live variant cap for RNV's maxBitRate prop
   * (a pinned quality preset). null = prop omitted (Auto / non-gateway).
   */
  maxBitRate: number | null;
  /** AVPlayer forward buffer preference in seconds. Null leaves buffering automatic. */
  forwardBufferSeconds: number | null;

  /**
   * Loopback directory the tvOS chapter pictures come from: the engine session's own on the remux
   * lane, a frame provider over the original file on the others. Null until the item is PLAYING
   * and, on a session with a ladder, the measured link affords the frames.
   */
  chapterFrameBaseUrl: string | null;

  /**
   * Resume position for the source's startPosition, in ms, or null.
   *
   * Mac only. AVFoundation seeks with it at item-ready, before a frame reaches
   * the layer; the post-load seek below never rebuilds the video render chain
   * there, so the clock and audio resume and the picture never arrives.
   */
  startPositionMs: number | null;

  /**
   * Seeds AVKit's subtitle picker from the viewer's remembered choice, applied
   * at item start. The unset value is {type: "system"}, the same automatic path
   * react-native-video takes on its own, so a fresh install is unchanged.
   */
  selectedTextTrack: SelectedTrack;
  /** RNV selectedAudioTrack: set only to re-apply a track the viewer chose. */
  selectedAudioTrack: SelectedTrack | undefined;
  /** The text rendition of ours that is on, or null. */
  activeTextSubtitle: ActiveTextSubtitle | null;

  // Paused state for Video component
  paused: boolean;

  // Video component event callbacks
  videoCallbacks: {
    onLoad: (data: OnLoadData) => void;
    onProgress: (data: OnProgressData) => void;
    onError: (error: OnVideoErrorData) => void;
    onEnd: () => void;
    onSeek: () => void;
    onBuffer: (data: { isBuffering: boolean }) => void;
    onAudioTracks: (data: { audioTracks: AudioTrack[] }) => void;
    onTextTracks: (data: { textTracks: TextTrack[] }) => void;
    onPlaybackStateChanged: (event: OnPlaybackStateChangedData) => void;
    onBandwidthUpdate: (event: OnBandwidthUpdateData) => void;
    onReadyForDisplay: () => void;
  };

  // State machine state
  state: VideoPlayerState;

  /** A live channel ended with no reopen left: the host closes a detached window on it. */
  liveEnded: boolean;

  // Video details
  videoDetails: JellyfinVideoItem | null;

  // Media type
  isAudioOnly: boolean;

  // UI helpers
  isLoading: boolean;
  showLoadingOverlay: boolean;

  // Playback control
  play: () => void;
  pause: () => void;
  /** Play/pause by what the viewer sees, including a pause taken in AVKit's controls. */
  togglePlay: () => void;
  seekBy: (offsetSeconds: number) => void;
  seekTo: (seconds: number, toleranceMs?: number) => void;

  // Actions
  retry: () => void;
  /** Rebuilds the session at the playhead, so a subtitle saved or kept since the open is listed; `selectSubtitleStream` turns that rendition on. */
  reloadAtPlayhead: (selectSubtitleStream?: number) => void;
  /** Moves a text track's cues in the running engine session. */
  applySubtitleTimeOffset: (streamIndex: number, offsetMs: number) => void;
  /** Lines a text track up with the speech in the running engine session; `attempt` moves the window along the file. */
  alignSubtitleTiming: (streamIndex: number, attempt: number) => Promise<SubtitleAlignment>;

  // Bitmap subtitles (PGS, DVD/VobSub, DVB, XSUB). AVPlayer cannot render these,
  // so the engine decodes them and the app draws them over the video; these are
  // what the overlay needs. All inert unless local remux is the active lane and
  // the viewer selected an image track in AVKit's own picker.
  //
  /** Loopback session URL to fetch cue manifests and images from. */
  imageSubtitleSessionUrl: string | null;
  /** Source stream index of the selected image track, or null. */
  activeImageSubtitleStream: number | null;
  /**
   * Live playback clock, as a REF rather than state.
   *
   * The overlay is the only consumer that needs the time, and publishing it as
   * state re-rendered the whole player screen on every progress tick, four
   * times a second, roughly 29,000 times across a feature film. A Mac absorbs
   * that; an Apple TV already decoding H.264, encoding FLAC and serving its own
   * loopback HLS does not. The overlay samples this instead and re-renders only
   * when the set of visible cues actually changes.
   */
  currentTimeRef: React.RefObject<number>;
}

/** An item holding a channel this play must close: a live source, or a server open of one. */
const isChannelItem = (item: JellyfinVideoItem): boolean => isLiveSource(item) || !!item.LiveStreamId;

/**
 * Custom hook to manage video playback logic using a state machine
 * Handles codec checking, transcoding decisions, and player lifecycle
 */
export function useVideoPlayback(config: VideoPlaybackConfig): VideoPlaybackResult {
  const { videoId, skip, startPositionTicks, playedAtStart, onPlaybackEnd, probe, skipWindows, creditsStart } = config;

  // State machine
  const [state, dispatch] = useReducer(videoPlayerReducer, { type: "IDLE" });

  // Arm before the state machine's first FETCH_METADATA effect fires (the actual
  // fetch happens one render pass later, so any first-pass effect is early enough).
  useEffect(() => {
    setPlaybackProbeEnabled(probe ?? null, videoId);
  }, [probe, videoId]);

  // Persistent data across states
  const [videoDetails, setVideoDetails] = useState<JellyfinVideoItem | null>(null);
  const [hasTriedTranscoding, setHasTriedTranscoding] = useState(false);
  // Mirror of the flag for the stream effect to read. That effect used to take the
  // STATE as a dependency, and the local-remux fallback sets it mid-flight, before
  // an await, while the state is still CREATING_STREAM: React flushed, the effect
  // re-entered, and the second run reported Stopped against the session the first
  // run had just opened and then overwrote its PlaySessionId. Neither run looked
  // stale, because requestIdRef only moves when videoId does.
  const hasTriedTranscodingRef = useRef(false);
  const [hasTriedCredentialRefresh, setHasTriedCredentialRefresh] = useState(false);
  const [hasTriedSeekRecovery, setHasTriedSeekRecovery] = useState(false);
  // One engine restart per item for a mid-playback starvation (see planErrorRecovery).
  // Refs, not state: nothing renders on them, and onError reads them synchronously.
  const hasTriedRemuxRestartRef = useRef(false);
  // The engine's own segment clock for this session (Remuxer.reportThroughput): the last
  // few samples, the subscription that feeds them, and whether they already moved playback.
  const throughputRef = useRef<ThroughputWatch>({ samples: [], unsubscribe: null, handedOver: false });
  const stallFallbackRef = useRef(false);
  const retryAttemptRef = useRef(0);
  const retryProgressStartRef = useRef<number | null>(null);
  // The previous onProgress position of this stream, so a tick can tell a playhead step from a frozen clock.
  const lastTickRef = useRef<number | null>(null);
  /** Played seconds of the engine session named, counted from stepped ticks, until its ramp is asked for once. */
  const trackRampRef = useRef<{ token: string | null; playedSeconds: number; asked: boolean }>({ token: null, playedSeconds: 0, asked: false });
  // When the first automatic retry of this run fired; null once 30s of playback lands.
  const retryWindowStartRef = useRef<number | null>(null);
  // The engine took its one fresh session after a failure; with the server ruled out, the next failure is final.
  const gatewayRetriedRef = useRef(false);
  const failedItemRef = useRef<string | null>(null);
  const retryingForMs = useCallback(() => (retryWindowStartRef.current === null ? 0 : Date.now() - retryWindowStartRef.current), []);
  const resumePausedRef = useRef<boolean | null>(null);
  const gatewayRecoveryRef = useRef<{ token: string; attempt: number; position: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const playerErrorRef = useRef<((error: OnVideoErrorData) => void) | null>(null);
  // The ceiling AVPlayer picks its variant under, from the link the engine measured behind the
  // loopback (0 = uncapped). AVPlayer's own estimator only ever sees 127.0.0.1.
  const linkCapRef = useRef(0);
  // A viewer's fixed quality pin outranks the measured cap; null while Auto.
  const pinnedCapRef = useRef<number | null>(null);
  // Smallest variant the master lists, the floor every measured cap is held above.
  const capFloorRef = useRef(0);
  // The copy's declared bandwidth while the engine admits it (0 = none), and the last link reading.
  const copyFloorRef = useRef(0);
  const lastLinkBpsRef = useRef(0);
  // When AVPlayer's buffer was last reported to the engine, and whether a seek emptied it since.
  const bufferReportRef = useRef({ at: 0, sinceSeek: true });
  // True while the session rides the Slipstream tier as its survival floor: the
  // engine primary is unproducible on this link by design, so primary-starvation
  // teardowns (stall restart, engineStarving handover) are suppressed. The plain
  // server transcode floor is a HIGHER bitrate than the lowest rung, so falling
  // to it would regress, not recover; the tier + native producer-hold recover.
  const onTierLaneRef = useRef(false);
  /** The master named the copy alone (the link carries it): no cap may sit under it, and a link that
   *  then cannot feed it hands the session to the server, the one other route. */
  const copyOnlyRef = useRef(false);
  /** The item already rebuilt one starving copy-only session on the engine; the next goes to the server. */
  const copyRebuiltRef = useRef(false);
  /** The starving-source warning was logged for this live session. */
  const liveStarvedLoggedRef = useRef(false);
  /** This live session already stepped its buffer up for sustained under-delivery; one step per session. */
  const liveRebufferedRef = useRef(false);
  /** The provider this run owns on the non-engine lanes; the engine lane serves its own frames. */
  const frameProviderTokenRef = useRef<string | null>(null);
  /** The provider serving the server lanes' I-frame rendition, apart from the chapter one above. */
  const iframeProviderTokenRef = useRef<string | null>(null);
  const [chapterFrameBaseUrl, setChapterFrameBaseUrl] = useState<string | null>(null);
  /** The engine's measured link carries the copy with room to spare, so a chapter grab beside the stream is affordable. */
  const [linkAffordsFrames, setLinkAffordsFrames] = useState(false);

  // Request ID to prevent race conditions when videoId changes
  // Incremented on each videoId change, async operations check before updating state
  const requestIdRef = useRef(0);
  const retryRef = useRef<() => void>(() => {});

  // === Refs for synchronous access in event handlers ===
  // Note: These refs cannot be consolidated into state because event handlers
  // need synchronous access to avoid race conditions and stale closures.

  // Lifecycle & autoplay control
  const autoPlayTriggeredRef = useRef(false);
  const isMountedRef = useRef(true);
  const autoPlayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stablePlaybackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Server session reporting: one PlaySessionId per stream (rotated in the
  // CREATING_STREAM effect), MediaSourceId from fetched details. The reset
  // callback is held in a ref because the reporter hook is initialized after
  // the callbacks/effects that need to close a session.
  const playSessionIdRef = useRef<string>(generatePlaySessionId());
  const mediaSourceIdRef = useRef<string | null>(null);
  const resetPlaybackSessionRef = useRef<(() => void) | null>(null);
  // Played flag as it stood BEFORE this session, captured on the first metadata fetch
  // only: mid-session re-fetches (audio switch, transcode retries) can return state the
  // server's resume gates already polluted during this same session. The reporter's
  // UserData writes restore this value so a partial play never flips a real watched flag.
  const wasPlayedAtStartRef = useRef<boolean | null>(null);

  // Status tracking (for debouncing rapid status changes)
  const hasStablePlaybackRef = useRef(false); // Ref for sync access in handlers

  // Playback mode & callbacks (avoid stale closures in event listeners)
  const currentModeRef = useRef<PlaybackMode>("direct");
  const transportRef = useRef<PlaybackTransport>("direct");
  const onPlaybackEndRef = useRef(onPlaybackEnd);
  useEffect(() => {
    onPlaybackEndRef.current = onPlaybackEnd;
  }, [onPlaybackEnd]);
  const skipWindowsRef = useRef(skipWindows);
  useEffect(() => {
    skipWindowsRef.current = skipWindows;
  }, [skipWindows]);
  // One check per item that a start or resume inside a window plays from its end.
  const openSkipPendingRef = useRef(true);

  // Track stable playback for UI (state triggers re-renders, ref is for sync checks)
  const [hasStablePlayback, setHasStablePlayback] = useState(false);
  // A live channel that ended with nothing left to try (no reopen fixes it). The host ends a detached
  // PiP window on this, where there is no route left to show the error.
  const [liveEnded, setLiveEnded] = useState(false);

  /**
   * Playback state that callbacks below mutate. Declared ahead of every
   * callback that touches it: a ref referenced before its useRef line is
   * opaque to the React Compiler, which then flags each write as mutating a
   * frozen value and bails out of memoizing the hook.
   */
  const [paused, setPaused] = useState(true); // Start paused, will auto-play on load
  const currentTimeRef = useRef(0);
  const durationRef = useRef(0);
  const isPlayingRef = useRef(false);
  // What AVPlayer is doing, for the server reports: AVKit's own play and pause never reach `paused`.
  const playerPlayingRef = useRef(false);

  // Ref mirror of `paused` for native callbacks that fire outside the render cycle
  const pausedRef = useRef(true);
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);
  // A pause the viewer took in AVKit's own controls, which never reaches `paused`.
  const nativePausedRef = useRef(false);
  const viewerPaused = useCallback(() => pausedRef.current || nativePausedRef.current, []);

  // Audio track state (for tracking selected track)
  const selectedAudioTrackIndexRef = useRef<number | null>(null);
  /**
   * The Jellyfin stream index the VIEWER chose, set only by an actual switch.
   * selectedAudioTrackIndexRef also holds AVPlayer's own auto-selection, which is not a choice.
   */
  const viewerPickedAudioRef = useRef<number | null>(null);
  /** Counts the streams built, and the one the last audio report came from: a report from a newer one is its first. */
  const streamGenerationRef = useRef(0);
  const audioReportGenerationRef = useRef(0);
  const subtitleReportGenerationRef = useRef(0);
  const viewerSubtitleStreamRef = useRef<number | null | undefined>(undefined);
  const [selectedSubtitleTrack, setSelectedSubtitleTrack] = useState<SelectedTrack | null>(null);

  // Jellyfin stream index of the audio actually playing. selectedAudioTrackIndexRef
  // can't serve this role: after load it holds the PLAYER-side sequential index
  // (0, 1, …) for change detection, which is not a Jellyfin stream index. This one
  // feeds the server reports (AudioStreamIndex) and, on localRemux rebuilds, the
  // preferred-track ordering, so error-recovery restarts keep the user's track.
  const audioStreamIndexForReportingRef = useRef<number | null>(null);

  // Image-based subtitle stream index to burn in during transcoding (PGS/DVDSUB)
  const burnInSubtitleIndexRef = useRef<number | null>(null);

  // The subtitle renditions the engine published for this item, in master
  // playlist order, so a pick in the native picker resolves to the track whose
  // bitmaps we have to draw.
  //
  // AVKit reports a selection by its own rendition ordinal, which is NOT the
  // Jellyfin stream index, and this list is what converts one to the other.
  // It used to be a Map keyed on the advertised NAME, which silently broke
  // every disc whose tracks share a label: a Map built from duplicate keys
  // keeps only the last value, so all 13 PGS tracks of a Blu-ray remux
  // resolved to the last one. Identity is structural now and no string is
  // matched anywhere in this path.
  const subtitleRenditionsRef = useRef<SubtitleRendition[]>([]);
  // Any subtitle stream at all, text or image; see the guard in onTextTracks.
  const itemHasSubtitleStreamsRef = useRef(false);

  // The remembered subtitle choice as applied to THIS item. Every item starts unset, the
  // first one included; the apply effect below is the only writer of a real preference.
  const [appliedSubtitlePreference, setAppliedSubtitlePreference] = useState<SubtitlePreference>(SUBTITLES_UNSET);
  // Same value for onTextTracks, which is a stable callback and cannot close over
  // the state. The capture needs it to tell "the viewer turned subtitles off"
  // apart from "this file had nothing matching to select".
  const appliedSubtitlePreferenceRef = useRef<SubtitlePreference>(appliedSubtitlePreference);
  // Last selection the player reported for the current item. The settle timer
  // reads this rather than closing over one report, so a burst of reports only
  // ever persists the value it came to rest on.
  const lastObservedSubtitleRef = useRef<ObservedSubtitle | null>(null);
  // Its ordinal in the report, null when not exactly one track reads selected.
  const lastObservedOrdinalRef = useRef<number | null>(null);
  const lastObservedKeyRef = useRef<string | null>(null);
  // The latest onTextTracks list, which names each legible option's position in the group.
  const reportedTextTracksRef = useRef<TextTrack[]>([]);
  const subtitleCaptureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether the stored choice has already been applied to this item.
  const subtitlesAppliedForItemRef = useRef(false);
  // Languages the current item's subtitle tracks carry, as last reported. STATE, not
  // a ref: the effect that applies the choice waits for these, and a ref write is
  // invisible to it. On the engine lane the first usable report routinely lands after
  // playback is stable (the pipeline restarts and re-reports), so an effect keyed only
  // on the stable-playback edge ran once against an empty list and never again.
  const [textTrackLanguages, setTextTrackLanguages] = useState<string[]>([]);
  // The language we selected ON THE VIEWER'S BEHALF because the file flags it default.
  // Null once the viewer moves off it. See the capture below: an echo of this is not a
  // choice, and storing it would turn one file's default flag into a library-wide
  // preference.
  const autoAppliedDefaultRef = useRef<string | null>(null);

  // Store mapping from react-native-video track index to Jellyfin stream index
  const audioTrackMappingRef = useRef<number[]>([]);

  // Position to seek to after video restart (for audio track switching)
  const seekToPositionAfterLoadRef = useRef<number | null>(null);

  // Target of an in-flight auto-seek. While set, the reporter must not sample the
  // player clock: during the seek's buffering the clock still reads ~0, and one poll
  // tick reporting it would overwrite the seeded resume position (a back-out in that
  // window would then send Stopped(~0) and the server would wipe the resume point).
  const pendingSeekTargetRef = useRef<number | null>(null);

  // Track if currently using multi-audio mode
  const isUsingMultiAudioRef = useRef<boolean>(false);

  // Direct play errored once for this item. Read by fetchMetadata as a reason to
  // reach the engine: the file's codec and container both passed inspection, so
  // whatever AVPlayer objected to is in the wrapper, and rewrapping is the
  // cheapest fix available. Also keeps the retry off direct play, which would
  // otherwise re-select it and loop.
  const directPlayFailedRef = useRef<boolean>(false);
  // The engine lane is spent for this held item, so its subtitles stop being a reason to
  // reach for it. A download plays: losing the sidecar beats losing the film.
  const heldEngineSpentRef = useRef<boolean>(false);
  // The engine produced its first segment in realtime this attempt: the link is cleared, a slow open is the player's.
  const engineProvenRef = useRef<boolean>(false);

  // Token of the on-device remux session THIS player instance started. Per
  // instance on purpose: two players are briefly mounted at once during a
  // screen transition, so shared state here makes one player's teardown kill
  // the other's session.
  const localRemuxTokenRef = useRef<string | null>(null);
  const isLiveRef = useRef<boolean>(false);
  // The channel on this player; `reopen` hands its next open to the controller instead of the metadata step.
  const liveChannelRef = useRef<{ details: JellyfinVideoItem; hasSubtitles: boolean; reopen: boolean } | null>(null);
  const standInRef = useRef<boolean>(false);
  // Live TV: the ring session taken over, the channel the server opened, the session the player reads, and its drops.
  const [liveChannel] = useState(
    () =>
      new LivePlayback<JellyfinVideoItem>({
        closeChannel: (item) => void closeLiveStream(item.LiveStreamId),
        takeHot: async (id) => (await takeRingSession(id)) ?? takeLivePreview(id) ?? takeLiveTile(id),
        takeWarm: takeWarmDetails,
        retain: (channel) => retainLiveTile(channel) || retainLiveSession(channel),
        stopSession: stopLocalRemux,
        openChannel: fetchVideoDetails,
        isChannel: isChannelItem,
        isPermanent: (error) => isPermanentLiveError(classifyPlaybackError(error), error instanceof Error ? error.message : String(error)),
      }),
  );
  // This player's playlist shim (EXT-X-START resume on the server lane) ,
  // per-instance for the same overlap reason as the remux token.
  const playlistShimTokenRef = useRef<string | null>(null);
  // Direct-lane stall watchdog: playhead snapshot + expiry timer, armed by
  // AVPlayer's buffer-empty event. Direct play is the one lane with no
  // recovery of its own, a starving session stalls WITHOUT an error, so
  // nothing fires the ladder and playback hangs forever.
  const stallWatchRef = useRef<{ pos: number; earlyLiveStall?: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  // A live attempt's first minute of picture: a stall in it steps the channel's start buffer up (tomo-live startBuffer).
  type LiveStart = { attempt: number; at: number; stalled: boolean; clean: ReturnType<typeof setTimeout> | null };
  const liveStartRef = useRef<LiveStart | null>(null);
  const endLiveStart = useCallback(() => {
    const start = liveStartRef.current;
    if (start?.clean) clearTimeout(start.clean);
    liveStartRef.current = null;
  }, []);
  useEffect(() => endLiveStart, [endLiveStart]);
  const noteLiveStart = useCallback(() => {
    if (liveStartRef.current?.attempt === requestIdRef.current) return;
    endLiveStart();
    const start: LiveStart = { attempt: requestIdRef.current, at: Date.now(), stalled: false, clean: null };
    start.clean = setTimeout(() => {
      start.clean = null;
      if (start.attempt === requestIdRef.current && !start.stalled) noteLiveCleanStart(videoId);
    }, LIVE_POOR_START_WINDOW_MS);
    liveStartRef.current = start;
  }, [endLiveStart, videoId]);

  // Track last logged state for deduplication
  const lastLoggedAudioTracksRef = useRef<string>("");
  /** The playing audio's language as the player reports it; direct play builds no stream mapping. */
  const reportedAudioLanguageRef = useRef<string | undefined>(undefined);
  const lastLoggedTextTracksRef = useRef<string>("");

  /**
   * Step 1: Fetch video metadata and determine playback mode
   */
  const fetchMetadata = useCallback(async () => {
    // Capture current request ID to check for stale responses
    const currentRequestId = requestIdRef.current;

    logger.debug("Fetching video details", { service: "useVideoPlayback", videoId, requestId: currentRequestId });
    setPlaybackStage("details");

    // One player at a time: starting any video ends background music. No-op
    // when the audio queue is idle (covers mid-item restarts too).
    void audioPlayerManager.stop();
    // Another device may have changed the account's audio or subtitle choice. A held file plays
    // from disk and asks the server for nothing.
    if (!playsFromDisk(videoId)) void refreshTrackSettings();

    // The channel this attempt opened: a failure before playback takes it closes it again.
    let openedLive: JellyfinVideoItem | null = null;
    // Both halves sit in their own function: the React Compiler cannot lower a conditional
    // or an optional chain inside a try block, and bails out of memoizing the hook if it finds one.
    const readDetails = async () => {
      // A retry of the channel on this player: the controller opens it again and runs its waits.
      const retried = isLiveRef.current ? liveChannelRef.current : null;
      if (retried) {
        retried.reopen = true;
        dispatch({ type: "METADATA_FETCHED", details: retried.details, mode: "localRemux", hasSubtitles: retried.hasSubtitles });
        return;
      }
      if (await admitOnOneConnection(videoId)) failWith(PLAYBACK_ERROR_IDS.LIVE_RECORDING, "live origin is held by a recording");
      // A ring session or a neighbour's resolve of this channel is taken rather than opened twice.
      let details = await liveChannel.open(videoId, () => requestIdRef.current === currentRequestId);

      // Check if this response is stale (videoId changed while fetching)
      if (requestIdRef.current !== currentRequestId) {
        logger.debug("Ignoring stale metadata response", {
          service: "useVideoPlayback",
          expectedRequestId: requestIdRef.current,
          actualRequestId: currentRequestId,
        });
        return;
      }

      if (!details) fail("Video not found or unavailable");

      setVideoDetails(details);
      mediaSourceIdRef.current = details.MediaSources?.[0]?.Id ?? null;
      // Live TV: the engine reads the channel and nothing else does; resume, the link gate and
      // verdicts do not apply.
      const live = isLiveSource(details);
      isLiveRef.current = live;
      standInRef.current = details.playlistPending === true;
      if (isChannelItem(details)) openedLive = details;
      if (wasPlayedAtStartRef.current === null) {
        wasPlayedAtStartRef.current = playedAtStart ?? details.UserData?.Played ?? false;
      }
      if (!live && !playsFromDisk(videoId) && mayHoldNoVideo(details) && holdsNoVideo(details, await readRecordingStart(videoId).catch(() => null))) {
        fail(EMPTY_RECORDING_MESSAGE);
      }

      const gates = planLaneGates({
        details,
        decodeSupport: await videoDecodeSupport(),
        // Reads the warmed per-server memory only: a probe takes seconds on exactly the links
        // this gate exists for, so session start never blocks on one. Cold memory = no gate.
        measuredBps: (details.MediaSources?.[0]?.Bitrate ?? 0) > 0 && !live && !playsFromDisk(videoId) ? await rememberedBitrate() : null,
        heldOnDisk: playsFromDisk(videoId),
        heldAsMp4: playsRepackaged(videoId),
        heldConverted: playsConverted(videoId),
        directPlayFailed: directPlayFailedRef.current,
        hasTriedTranscoding,
        heldEngineSpent: heldEngineSpentRef.current,
        exceedsAlwaysQuality: exceedsAlwaysQuality(details),
        deviceTextSubtitles: live ? 0 : deviceSubtitles(getCachedConfig().server, videoId).length,
      });
      const { audioOnly, hasTextSubs, textSubtitles, burnInStream } = gates;
      if (!isMountedRef.current || requestIdRef.current !== currentRequestId) return;

      // The same list, built by the same function, that startLocalRemux hands the engine, so an
      // ordinal reported by onTextTracks indexes it directly.
      subtitleRenditionsRef.current = audioOnly ? [] : sessionSubtitleRenditions(details);
      if (subtitleRenditionsRef.current.length > 0) {
        logger.debug("📝 Subtitles: publishing renditions", {
          service: "useVideoPlayback",
          renditions: subtitleRenditionsRef.current.map(
            (rendition) => `${rendition.name} [${rendition.language}]${rendition.isDefault ? " default" : ""}${rendition.isForced ? " forced" : ""}${rendition.isImage ? " image" : ""}`,
          ),
        });
      }
      itemHasSubtitleStreamsRef.current = gates.itemHasSubtitleStreams;

      if (gates.linkTooSlowForDirect) {
        logger.info("Link below source bitrate, routing off direct play", {
          service: "useVideoPlayback",
          sourceMbps: Math.round(gates.sourceBps / 100_000) / 10,
        });
      }
      if (gates.heldOnDisk) {
        logger.info("Held file, reading the local container", {
          service: "useVideoPlayback",
          repackaged: gates.heldAsMp4,
          sourceContainer: details.MediaSources?.[0]?.Container,
        });
      }

      // A file the engine measured below realtime on this device goes to the server from the
      // first request (engineVerdicts.ts); Diagnostics reads the reason like any decline.
      const remembered = gates.asksRememberedVerdict && serverTranscodeAllowed(details) ? await rememberedVerdict(details) : null;
      if (!isMountedRef.current || requestIdRef.current !== currentRequestId) return;
      if (remembered)
        probeEmit("decline", { reason: "engine below realtime on an earlier play", produceSeconds: remembered.produceSeconds, segmentSeconds: remembered.segmentSeconds, at: remembered.at });

      const canRemux = gates.engineGate && (!remembered || slipstreamEligible(details)) && (await canRemuxLocally(details));
      if (!isMountedRef.current || requestIdRef.current !== currentRequestId) return;
      // The server lane reads the open, not the engine session taken with it.
      if (!canRemux) liveChannel.dropAdopted();

      const lane = selectLane(gates, { canRemux, subtitlesOff: getSubtitlePreferenceSync().kind === "off" });
      const serverBlock = lane.mode === "transcode" && !gates.heldOnDisk ? serverTranscodeBlock(details) : null;
      if (serverBlock) failServerOff(serverBlock);
      if (lane.unplayable) failWith(gates.live ? PLAYBACK_ERROR_IDS.LIVE_NOLANE : PLAYBACK_ERROR_IDS.NOLANE, lane.unplayable);
      const selectedMode = lane.mode;
      burnInSubtitleIndexRef.current = lane.burnInSubtitleIndex;

      if (lane.mode === "localRemux") {
        logger.info("Codec supported in another container, remuxing on device", {
          service: "useVideoPlayback",
          codec: details.MediaStreams?.find((stream) => stream.Type === "Video")?.Codec,
          container: details.MediaSources?.[0]?.Container,
        });
      } else if (lane.mode === "transcode") {
        // Fallback only: the engine could not take this file. The server session carries no
        // subtitle rendition from inside the file.
        logger.info("Server transcode", {
          service: "useVideoPlayback",
          codecUnsupported: gates.requiresTranscoding,
          textSubtitleCount: hasTextSubs ? textSubtitles.length : 0,
          burnInStreamIndex: lane.burnInSubtitleIndex,
          retry: hasTriedTranscoding,
        });
      } else {
        logger.info("Using direct play", { service: "useVideoPlayback" });
      }
      const resume = resolveResume({
        live: gates.live,
        pendingSeekSec: seekToPositionAfterLoadRef.current,
        startPositionTicks,
        userDataTicks: details.UserData?.PlaybackPositionTicks,
      });
      if (resume.seconds !== null) {
        seekToPositionAfterLoadRef.current = resume.seconds;
        logger.info("Resuming playback", { service: "useVideoPlayback", position: resume.seconds, from: resume.source, mode: selectedMode });
      }

      // Update mode ref before dispatch (for event listener closures)
      currentModeRef.current = selectedMode;
      transportRef.current = selectedMode === "localRemux" ? "gateway" : selectedMode === "transcode" ? "server" : "direct";

      probeEmit("mode", { mode: selectedMode, canDirectPlay: !gates.requiresTranscoding, hasTextSubs, burnIn: burnInStream !== null, held: gates.heldOnDisk });
      probeEmit("source", sourceSummary(details));

      liveChannelRef.current = live ? { details, hasSubtitles: hasTextSubs || burnInStream !== null, reopen: false } : null;
      dispatch({
        type: "METADATA_FETCHED",
        details,
        mode: selectedMode,
        hasSubtitles: hasTextSubs || burnInStream !== null,
      });

      if (selectedMode === "transcode") {
        hasTriedTranscodingRef.current = true;
        setHasTriedTranscoding(true);
      }
    };

    const failed = (err: unknown) => {
      logger.error("Error fetching metadata", err, { service: "useVideoPlayback", videoId });

      // Classify error and provide user-friendly message
      const errorType = classifyPlaybackError(err);
      const errorMessage = getPlaybackErrorMessage(errorType);
      const serverOff = serverOffForError(err, errorType, null, playsFromDisk(videoId));

      if (openedLive) liveChannel.abandon(openedLive);

      // An attempt the viewer already left: its failure belongs to no channel on screen.
      if (!isMountedRef.current || requestIdRef.current !== currentRequestId) return;
      // A relay can refuse before details establish isLiveRef. Only the live admission window allows another attempt.
      if (isLiveRef.current || errorType === PlaybackErrorType.PROVIDER_LIMIT || errorType === PlaybackErrorType.RECORDING_HOLD) {
        const admitting = reopensUntilAdmitted({ reopening: false, errorType, admitting: isAdmitting(videoId) });
        probeEmit("error", { mode: "metadata", message: String(err), willRetry: admitting });
        dispatch({ type: "PLAYER_ERROR", error: { message: errorMessage, ref: { id: errorIdOf(err, PLAYBACK_ERROR_IDS.META) } }, mode: "localRemux", hasTriedTranscode: !admitting });
        return;
      }
      // No lane takes the item, so no stage stopped and no retry can change the answer.
      if (serverOff) resetPlaybackStages();
      const autoRetry = !serverOff && shouldAutomaticallyRetry({ live: false, heldOnDisk: playsFromDisk(videoId), errorType, ladderSpent: true, retryingForMs: retryingForMs() });
      probeEmit("error", { mode: "metadata", message: String(err), willRetry: autoRetry });
      dispatch({
        type: "PLAYER_ERROR",
        error: { message: errorMessage, ref: { id: errorIdOf(err, PLAYBACK_ERROR_IDS.META) }, ...(serverOff ? { serverOff } : {}) },
        mode: "direct",
        hasTriedTranscode: true,
        autoRetry,
      });
    };

    try {
      await readDetails();
    } catch (err) {
      // A recording that took the one-connection provider between the hold check and the open rejects here
      // generically; re-check so the viewer gets the Watch Recording screen, not the plain error.
      // The failed open itself may have identified the provider for the first time.
      const held =
        err instanceof LiveProviderFullError && requestIdRef.current === currentRequestId
          ? await admitOnOneConnection(videoId)
          : isLiveRef.current && classifyPlaybackError(err) !== PlaybackErrorType.RECORDING_HOLD && (await isChannelHeld(videoId));
      if (held) {
        failed(new IdentifiedError(PLAYBACK_ERROR_IDS.LIVE_RECORDING, "live origin is held by a recording"));
      } else {
        failed(err);
      }
    }
  }, [videoId, startPositionTicks, playedAtStart, hasTriedTranscoding, retryingForMs, liveChannel]);

  /**
   * Handle audio track switch by restarting video with new audioStreamIndex
   */
  const handleAudioTrackSwitch = useCallback(
    (newTrackIndex: number) => {
      if (!videoId || !videoDetails) {
        logger.error("❌ Cannot switch audio track: missing video info", {
          service: "useVideoPlayback",
        });
        return;
      }

      // Save current playback position for auto-seek after restart; a live channel rejoins at the edge.
      const currentPosition = currentTimeRef.current;
      seekToPositionAfterLoadRef.current = isLiveRef.current ? null : currentPosition;

      logger.info("🔄 Starting audio track switch via restart", {
        service: "useVideoPlayback",
        jellyfinStreamIndex: newTrackIndex,
        savedPosition: currentPosition,
      });

      resumePausedRef.current = viewerPaused();
      setPaused(true);

      // Reset playing state refs so onProgress will detect playback start after restart
      isPlayingRef.current = false;
      hasStablePlaybackRef.current = false;
      setHasStablePlayback(false);

      // Force restart by transitioning through states
      dispatch({ type: "RETRY_WITH_TRANSCODE" });

      // Store selected audio track for URL generation and server reporting
      selectedAudioTrackIndexRef.current = newTrackIndex;
      audioStreamIndexForReportingRef.current = newTrackIndex;
      viewerPickedAudioRef.current = newTrackIndex;
    },
    [videoId, videoDetails, viewerPaused],
  );

  /**
   * Store streamUrl in state to keep it stable across state transitions
   */
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [streamTransport, setStreamTransport] = useState<PlaybackTransport>("direct");
  // For native failures, which name the source that failed.
  const streamUrlRef = useRef<string | null>(null);
  useEffect(() => {
    streamUrlRef.current = streamUrl;
  }, [streamUrl]);
  // The player's last legible track report, kept with the stream it described so a new stream starts from none.
  const [textTrackReport, setTextTrackReport] = useState<{ url: string | null; active: ActiveTextSubtitle | null }>({ url: null, active: null });
  // Slipstream gateway sessions: RNV maxBitRate (→ preferredPeakBitRate, live)
  // caps which loopback variant AVPlayer may pick. A pinned quality preset
  // becomes this cap, seamless, no session rebuild; Auto and every
  // non-gateway session leave it null (prop omitted).
  const [videoMaxBitRate, setVideoMaxBitRate] = useState<number | null>(null);
  /** The viewer's audio track, re-applied by position after a rebuild; undefined = AVPlayer's own pick. */
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<SelectedTrack | undefined>(undefined);
  // Access logs may never supply a usable bitrate. Keep the source estimate until they do.
  // Undefined means no estimate yet. Null explicitly requests automatic buffering.
  const steadyBufferRef = useRef<number | null | undefined>(undefined);
  // A retained player can omit an unchanged bitrate on reopen. Only reuse its own reports.
  const [reportedBuffers] = useState(() => new WeakMap<VideoRef, number | null>());
  const [forwardBufferSeconds, setForwardBufferSeconds] = useState<number | null>(null);
  const resetItemBuffer = useCallback((item: JellyfinVideoItem, mode: PlaybackMode, transport: PlaybackTransport) => {
    const vodGateway = transport === "gateway" && !isLiveRef.current;
    const ladder = vodGateway && tierDeclaredFor(localRemuxTokenRef.current);
    const localVod = vodGateway && mode === "localRemux" && !ladder;
    const sourceBps = localVod ? (item.MediaSources?.[0]?.Bitrate ?? 0) : 0;
    steadyBufferRef.current = sourceBps > 0 && Number.isFinite(sourceBps) ? forwardBufferFor(sourceBps, "source") : undefined;
    setForwardBufferSeconds(ladder ? SLIPSTREAM_FORWARD_BUFFER_SECONDS : (steadyBufferRef.current ?? null));
  }, []);

  /** Resume handed to AVFoundation with the source (Mac). See VideoPlaybackResult. */
  const [startPositionMs, setStartPositionMs] = useState<number | null>(null);

  // Source stream index of the image subtitle track the viewer picked in
  // AVKit's own picker, or null when subtitles are off or the pick was a text
  // track (which AVKit renders itself). Drives the bitmap overlay.
  const [activeImageSubtitleStream, setActiveImageSubtitleStream] = useState<number | null>(null);

  /**
   * Rebuild the session from the state machine, resuming at `position`. Every lane change and
   * recovery goes through here: the player is unmounted with the stream URL so the dead source
   * cannot fire again, and the play/stable edges are re-armed so the next session reports them.
   */
  const restartAtPlayhead = useCallback(
    (position?: number) => {
      const attempt = ++requestIdRef.current;
      if (resumePausedRef.current === null && autoPlayTriggeredRef.current) resumePausedRef.current = viewerPaused();
      if (position !== undefined) seekToPositionAfterLoadRef.current = position;
      if (autoPlayTimerRef.current) clearTimeout(autoPlayTimerRef.current);
      if (seekTimerRef.current) clearTimeout(seekTimerRef.current);
      if (stablePlaybackTimerRef.current) clearTimeout(stablePlaybackTimerRef.current);
      if (gatewayRecoveryRef.current) clearTimeout(gatewayRecoveryRef.current.timer);
      gatewayRecoveryRef.current = null;
      autoPlayTriggeredRef.current = false;
      isPlayingRef.current = false;
      hasStablePlaybackRef.current = false;
      setHasStablePlayback(false);
      setStreamUrl(null);
      streamUrlRef.current = null;
      setImmediate(() => {
        if (!isMountedRef.current || requestIdRef.current !== attempt) return;
        dispatch({ type: "RETRY_WITH_TRANSCODE" });
      });
    },
    [viewerPaused],
  );

  /**
   * The engine is losing mid-play: one move to the server at the playhead, before the buffer
   * runs dry, in place of the stall ladder's restart-then-server.
   */
  const handOverToServer = useCallback(
    (details: JellyfinVideoItem, sample: ThroughputSample) => {
      const watch = throughputRef.current;
      // A live channel has no server lane to hand over to.
      // A read-bound sample is the link, which the rungs answer; a copy-only master has none, so the server does.
      if (!isMountedRef.current || transportRef.current !== "gateway" || watch.handedOver || isLiveRef.current || onTierLaneRef.current || (readBound(sample) && !copyOnlyRef.current)) return;
      if (!playsFromDisk(details.Id) && !serverTranscodeAllowed(details)) return;
      watch.handedOver = true;
      const position = currentTimeRef.current;
      // A copy-only session starving on the link first gets one fresh engine session: it measures the
      // link again, and a thin one gets the rungs with the copy listed to climb back to.
      if (copyOnlyRef.current && readBound(sample) && !copyRebuiltRef.current) {
        copyRebuiltRef.current = true;
        logger.warn("The link fell under the copy, rebuilding the engine session at the playhead", { service: "useVideoPlayback", position: Math.round(position) });
        probeEmit("engineRestart", { position: Math.round(position), reason: "copy starved on the link" });
        stopLocalRemux(localRemuxTokenRef.current);
        localRemuxTokenRef.current = null;
        dropThroughputWatch(watch);
        restartAtPlayhead(position);
        return;
      }
      logger.warn("Engine fell below realtime, leaving the engine lane at the playhead", {
        service: "useVideoPlayback",
        position: Math.round(position),
        produceSeconds: sample.produceSeconds,
        segmentSeconds: sample.segmentSeconds,
        cushion: sample.cushion,
      });
      // A held file goes back to its own disk at the playhead, never to a server: the engine
      // running short on a file this device already holds is a reason to stop remuxing it, not a
      // reason to ask the network for something the network need not be involved in.
      const heldReplay = playsFromDisk(details.Id);
      probeEmit("fallback", { from: "localRemux", to: heldReplay ? "direct" : "transcode", reason: "engine fell below realtime" });
      // A read-bound segment measured the LINK, not the device: the engine waited on a slow pull it
      // cannot speed up. Blocklisting the file (engineVerdicts) would then route every later play off
      // the engine on a link that has since changed. Only a produce-bound stall is a device verdict.
      if (!readBound(sample)) void recordVerdict(details, sample, "fell below realtime mid-play", { busy: deviceBusy() });
      stopLocalRemux(localRemuxTokenRef.current);
      localRemuxTokenRef.current = null;
      dropThroughputWatch(watch);
      if (heldReplay) {
        heldEngineSpentRef.current = true;
      } else {
        hasTriedTranscodingRef.current = true;
        setHasTriedTranscoding(true);
        // The engine starved on this link, so the server lane enters at the floor and adapts up.
        // Without this it takes the Auto startup pick, which trusts a bitrate probe that overreads a
        // throttled link and opens at Original: a bitrate the link cannot carry (black video, audio only).
        stallFallbackRef.current = true;
      }
      restartAtPlayhead(position);
    },
    [restartAtPlayhead],
  );

  /**
   * Step 2: Generate stream URL when in CREATING_STREAM state
   */
  useEffect(() => {
    if (state.type !== "CREATING_STREAM") return;

    const { mode, details } = state;
    // An item change reaches this effect before the reset below moves the request id, with the
    // previous item's state and the new videoId. Nothing of the old item starts for the new one.
    if (details.Id !== videoId) return;
    const serverDenied = !isLiveRef.current && !playsFromDisk(videoId) && !serverTranscodeAllowed(details);
    // Capture current request ID to check for stale responses
    const currentRequestId = ++requestIdRef.current;

    // The connection is never a reason to ask the server (Only for files…, Never, or the account): a slow link is waited out.
    const linkHeld = !isLiveRef.current && !playsFromDisk(videoId) && !linkRungsAllowed(details);
    const generateStreamUrl = async () => {
      // Both halves sit in their own function: a conditional or an optional chain inside a try
      // block is not lowerable, and one there costs the whole hook its memoization.
      const buildStream = async () => {
        // New stream = new server session: report Stopped for any in-flight session
        // (no-op if playback never started) and mint a fresh PlaySessionId before
        // building the URL that carries it. Central choke point for every path that
        // recreates the stream (initial load, audio switch, seek recovery, retries).
        resetPlaybackSessionRef.current?.();
        // A live channel reports under the session the server opened its stream for.
        playSessionIdRef.current = isLiveRef.current && details.PlaySessionId ? details.PlaySessionId : generatePlaySessionId();
        // A new server session orphans the group's view of us; tell it we are buffering
        // until the fresh stream reports ready, so the group waits rather than plays on.
        syncPlayManager.noteStreamRebuild();
        // The remembered language opens the item as a pick would; nothing matching leaves AVPlayer's own selection.
        if (viewerPickedAudioRef.current === null && audioStreamIndexForReportingRef.current === null && !isLiveRef.current && !isAudioOnly(details)) {
          // Awaited: the Keychain read on a cold launch.
          const language = await readAudioPreference();
          if (!isMountedRef.current || requestIdRef.current !== currentRequestId) return;
          const remembered = preferredAudioStreamIndex(getAudioTracks(details), language);
          if (remembered !== null && viewerPickedAudioRef.current === null) {
            viewerPickedAudioRef.current = remembered;
            audioStreamIndexForReportingRef.current = remembered;
            logger.info("🎵 Opening on the remembered audio language", { service: "useVideoPlayback", language, jellyfinStreamIndex: remembered });
          }
        }

        // Empty until a lane builds it; the guard below the branch is what catches a lane that did not.
        let url = "";
        let preparedMode = mode;
        let linkStoppedAtOpen = false;
        let preparedTransport: PlaybackTransport = mode === "localRemux" ? "gateway" : mode === "transcode" ? "server" : "direct";
        let preparedMultiAudio = false;
        let preparedMapping: number[] = [];
        let preparedPreset: QualityPreset | undefined;
        let presetResolved = false;
        const ownsAttempt = () => isMountedRef.current && requestIdRef.current === currentRequestId;

        const resolveTranscodePreset = async (): Promise<QualityPreset | undefined> => {
          if (presetResolved) return preparedPreset;
          const always = alwaysQualityIndex();
          const quality = always === null ? await getQualitySettings() : { mode: "fixed" as const, index: always };
          if (!ownsAttempt()) return undefined;
          const need = measurementFor({ stallFallback: stallFallbackRef.current });
          const measuredBps = need === "none" ? null : await rememberedBitrate();
          if (!ownsAttempt()) return undefined;
          const plan = planTranscodePreset({
            mode: quality.mode,
            qualityIndex: quality.index,
            stallFallback: stallFallbackRef.current,
            measuredBps,
            sourceBitrateBps: details.MediaSources?.[0]?.Bitrate ?? null,
            exceedsAlwaysQuality: exceedsAlwaysQuality(details),
          });
          if (plan.reason === "stallFallback") stallFallbackRef.current = false;
          preparedPreset = plan.preset;
          presetResolved = true;
          logger.info("Server lane quality", {
            service: "useVideoPlayback",
            reason: plan.reason,
            start: QUALITY_PRESETS[plan.startIndex].label,
            ceiling: QUALITY_PRESETS[plan.ceilingIndex].label,
            measuredMbps: measuredBps != null ? Math.round(measuredBps / 100_000) / 10 : null,
          });
          return plan.preset;
        };

        // The server's playlists re-served through the loopback (PlaylistShim.swift). A resume
        // rides in as EXT-X-START, so AVPlayer opens AT the pending position instead of buffering
        // position zero, and the consumed seek ref suppresses the post-load auto-seek. An HDR
        // source always goes through it: a server that does not tone-map answers H.264 with the
        // PQ tags intact under a master that says SDR, which AVPlayer refuses (-12927), so the
        // shim retags any avc1 init BT.709. Null shim (no module, fetch failure) = raw URL.
        const hdrSource = sourceIsHdr(details);
        /**
         * Scrubbing on the server lanes: a frame provider reads the original file's keyframes on
         * the server transcode's timeline, and its line goes into the master. "" when there is none.
         */
        const serverIFrames = async (): Promise<string> => {
          if (isLiveRef.current) return "";
          const plan = await serverIFramePlan(details);
          if (!plan || requestIdRef.current !== currentRequestId) return "";
          const base = await startFrameProvider(getVideoStreamUrl(videoId, details), videoId, { transcode: plan.transcode, durationSeconds: plan.durationSeconds });
          if (!base) return "";
          if (requestIdRef.current !== currentRequestId) {
            void stopFrameProvider(localRemuxToken(base));
            return "";
          }
          void stopFrameProvider(iframeProviderTokenRef.current);
          iframeProviderTokenRef.current = localRemuxToken(base);
          return iframeStreamInf(base, plan);
        };
        const viaShim = async (rawUrl: string, iframeLine: string): Promise<string> => {
          const offset = seekToPositionAfterLoadRef.current;
          const resuming = offset != null && offset > 0;
          if ((!resuming && !hdrSource && !iframeLine) || requestIdRef.current !== currentRequestId) return rawUrl;
          const shimUrl = await startPlaylistShim(rawUrl, resuming ? offset : 0, { sdrInit: hdrSource, ...(iframeLine ? { iframeStreamInf: iframeLine } : {}) });
          if (shimUrl == null) return rawUrl;
          if (requestIdRef.current !== currentRequestId) {
            // Stale since the await: this run's shim goes, the offset stays for the run that owns it.
            stopPlaylistShim(localRemuxToken(shimUrl));
            return rawUrl;
          }
          stopPlaylistShim(playlistShimTokenRef.current);
          playlistShimTokenRef.current = localRemuxToken(shimUrl);
          if (resuming) {
            seekToPositionAfterLoadRef.current = null;
            currentTimeRef.current = offset;
          }
          logger.info("Playlist shim: opening the server stream through the loopback", {
            service: "useVideoPlayback",
            offsetSeconds: resuming ? Math.round(offset) : 0,
            sdrInit: hdrSource,
            iframes: iframeLine !== "",
          });
          return shimUrl;
        };

        /**
         * The engine times segment 0 before AVPlayer is bound, so a session that cannot produce
         * in realtime falls to the server with nothing on screen to restart. Throws when the
         * engine failed; false means the viewer already left this attempt.
         */
        const runEnginePreflight = async (engineUrl: string, serverVideoOnly = false): Promise<boolean> => {
          setPlaybackStage("reading");
          engineProvenRef.current = false;
          // Pre-flight: the engine times segment 0 before AVPlayer is bound. Below realtime
          // means the server lane with nothing on screen to restart; the deadline is the
          // engine's own 20 s segment deadline. Later samples feed the mid-play watch.
          const token = localRemuxToken(engineUrl) ?? "";
          dropThroughputWatch(throughputRef.current);
          throughputRef.current.handedOver = false;
          // Owned before the wait, not after: a viewer who leaves during the pre-flight has to
          // have something to tear down.
          localRemuxTokenRef.current = token || null;
          const updateProcessing = (progress: Awaited<ReturnType<typeof engineProgress>>) => {
            if (!ownsAttempt() || localRemuxTokenRef.current !== token || progress?.sourceState !== "unavailable" || !progress.hasPlayableSupplier) return;
            preparedMode = "transcode";
            hasTriedTranscodingRef.current = true;
            setHasTriedTranscoding(true);
            if (streamUrlRef.current === engineUrl) {
              currentModeRef.current = "transcode";
              dispatch({ type: "PROCESSING_CHANGED", mode: "transcode" });
            }
          };
          const preflight = createPreflightGate();
          // Before the link subscription below: its first report can land in the first seconds,
          // and a cap under the smallest variant leaves AVPlayer nothing to play.
          capFloorRef.current = offeredTierBandwidths(details, { serverVideoOnly })[0] ?? 0;
          const stopThroughput = subscribeEngineThroughput(token, (sample) => {
            if (!ownsAttempt() || localRemuxTokenRef.current !== token) return;
            if (isLiveRef.current) {
              if (readBound(sample)) yieldLiveRing();
              // The first minute belongs to onBuffer. Keep its samples out of the later reopen decision.
              const start = liveStartRef.current;
              if (start?.attempt !== currentRequestId || Date.now() - start.at <= LIVE_POOR_START_WINDOW_MS || stallWatchRef.current?.earlyLiveStall) {
                preflight.settle(sample);
                return;
              }
            }
            throughputRef.current.samples = [...throughputRef.current.samples.slice(-7), sample];
            if (preflight.settle(sample)) return;
            // On the tier lane the primary is unproducible by design; its starvation is not
            // a reason to abandon the tier for a higher-bitrate server transcode.
            if (engineStarving(throughputRef.current.samples) && !onTierLaneRef.current) handOverToServer(details, sample);
            // A starving live feed has no lane to flee to: log it once per session.
            if (isLiveRef.current && liveStarving(throughputRef.current.samples)) {
              if (!liveStarvedLoggedRef.current) {
                liveStarvedLoggedRef.current = true;
                logger.warn("Live source under-delivering", {
                  service: "useVideoPlayback",
                  cushion: sample.cushion,
                  readSeconds: sample.readSeconds,
                  produceSeconds: sample.produceSeconds,
                  segmentSeconds: sample.segmentSeconds,
                });
              }
              // Past startup (the poor-start ladder owns the first minute), step the channel's start buffer
              // up and reopen it off the LL edge onto a plain-HLS cushion. Once per session; the step is sticky
              // so the channel re-tunes cushioned. A one-connection provider keeps its quiet read: no slot to
              // reopen on. A hardware tuner is the household's: never relinquish it on under-delivery alone.
              const src = details.MediaSources?.[0];
              if (hasStablePlaybackRef.current && !liveRebufferedRef.current && !channelOnOneConnection(videoId) && !(src && isHardwareTunerSource(src)) && stepLiveStartBuffer(videoId)) {
                liveRebufferedRef.current = true;
                logger.info("Live source under-delivering, reopening with a deeper buffer", { service: "useVideoPlayback", bufferSeconds: liveStartBufferSeconds(videoId) });
                liveChannel.rebuffer();
              }
            }
          });
          // The engine's measured link becomes AVPlayer's ceiling, so it picks among the
          // variants the link carries instead of the ones the loopback makes look free. Applied
          // live (RNV maxBitRate -> preferredPeakBitRate), so a drop or a recovery moves it
          // without rebuilding the session; a fixed pin stays the ceiling it already is.
          const stopLink = subscribeEngineLink(token, ({ bps, copyListed }) => {
            if (!isMountedRef.current || requestIdRef.current !== currentRequestId || localRemuxTokenRef.current !== token) return;
            probeEmit("link", { bps: Math.round(bps), copyListed: copyListed ?? null });
            setLinkAffordsFrames(!serverVideoOnly && linkAffordsChapterFrames(bps, slipstreamInputBandwidth(details)));
            if (serverDenied || pinnedCapRef.current != null || transportRef.current !== "gateway" || copyOnlyRef.current) return;
            // Never below the smallest variant in the master: a cap under all of them leaves
            // AVPlayer nothing it may play, and it wanders between every one of them without
            // ever showing a frame (drill S5 at 0.6 Mb/s).
            lastLinkBpsRef.current = bps;
            const cap = nextLinkCap({ bps, currentCap: linkCapRef.current, floorBps: capFloorRef.current, copyFloorBps: copyFloorRef.current });
            if (cap === null) return;
            linkCapRef.current = cap;
            setVideoMaxBitRate(cap);
            logger.info("Slipstream cap follows the measured link", { service: "useVideoPlayback", linkMbps: Math.round(bps / 100_000) / 10, capMbps: Math.round(cap / 100_000) / 10 });
          });
          // The engine reports a pipeline failure as it happens, so an input it could not open
          // ends the wait now rather than at the deadline.
          const stopFailure = subscribeEngineFailure(token, (failure) => {
            if (ownsAttempt() && localRemuxTokenRef.current === token) preflight.settle({ failed: failure.message });
          });
          // The engine's startup steps, as they finish: the input is open, the tracks are known.
          const stopStage = subscribeEngineStage(token, ({ stage, elapsed }) => {
            if (!ownsAttempt() || localRemuxTokenRef.current !== token) return;
            // Diagnostics reads where a start spent its time; a live channel's open is the usual answer.
            probeEmit("stage", { stage, elapsed: Math.round(elapsed * 1000) / 1000 });
            if (stage === "open_input") setPlaybackStage("analysing");
            else if (stage === "find_stream_info" || stage === "source_released") setPlaybackStage("preparing");
            if (stage === "source_released") void engineProgress(token).then(updateProcessing);
          });
          // The tier lane is armed only on the master's confirmed "listed" verdict: a lane AVPlayer
          // can actually ride. A declined or dropped tier disarms it, so starvation teardown and
          // stall recovery resume and the session falls to the plain server transcode, never hangs.
          const stopTier = subscribeEngineTier(token, (report) => {
            if (!ownsAttempt() || localRemuxTokenRef.current !== token) return;
            onTierLaneRef.current = report.state === "listed";
            copyOnlyRef.current = report.state === "copy";
            if (copyOnlyRef.current && linkCapRef.current > 0) {
              linkCapRef.current = 0;
              setVideoMaxBitRate(pinnedCapRef.current);
            }
          });
          throughputRef.current.unsubscribe = () => {
            stopThroughput();
            stopLink();
            stopFailure();
            stopStage();
            stopTier();
          };
          if (tierDeclaredFor(token)) {
            void engineProgress(token).then(updateProcessing);
            // A ladder is offered: AVPlayer opens on the variant the master leads with, so the
            // engine primary's segment 0 is never the startup gate. Serve the master now rather than wait on a pull the player will not use at
            // startup. Arm the tier lane up front; the tier report confirms it on "listed" or
            // clears it on "declined"/"dropped", so a ladder the server cannot deliver still falls
            // to the transcode and never hangs. Samples now feed the mid-play starvation watch.
            preflight.close();
            onTierLaneRef.current = true;
            // AVPlayer's own start threshold buffers around 24s of media, and every rung segment
            // costs a server encode: 0.6 Mb/s took 38s to a first frame. Two server segments is
            // enough to ride out the encoder's warm-up, which one is not (measured: segment 1
            // landed 0.3s late and AVPlayer then rebuffered for 12s).
            probeEmit("preflight", { produceSeconds: null, segmentSeconds: null, readSeconds: null, thermal: "unknown", remembered: false, keptForTier: true });
            logger.info("Ladder offered, opening without timing the engine primary", { service: "useVideoPlayback" });
          } else {
            // A session that ended with no failure report: ask the session itself.
            const startedAlive = await engineProgress(token);
            if (startedAlive !== null && !startedAlive.alive) preflight.settle({ failed: "engine session ended before its pre-flight" });
            // A deadline that finds the session alive and still pulling bytes at the link's pace
            // is the link's deadline, not the engine's: wait again, up to the cap, or past it when
            // the link is no reason to ask the server. With the server off nothing else can play
            // the file, so any progress waits again.
            let outcome: PreflightOutcome = null;
            let waitedMs = 0;
            let bytesSeen = -1;
            let readNothing = false;
            while (requestIdRef.current === currentRequestId) {
              outcome = await preflight.next(ENGINE_SEGMENT_DEADLINE_MS);
              waitedMs += ENGINE_SEGMENT_DEADLINE_MS;
              if (outcome !== null || (!linkHeld && waitedMs >= ENGINE_PREFLIGHT_CAP_MS)) break;
              const progress = await engineProgress(token);
              readNothing = progress != null && progress.bytesRead === 0;
              linkStoppedAtOpen = linkHeld && !serverVideoOnly && progress != null && progress.alive && progress.bytesRead > 0 && progress.bytesRead <= bytesSeen;
              const keepsReading = serverDenied ? engineStillReading(progress, bytesSeen) : stillPullingInput(progress, bytesSeen, READ_BOUND_SHARE);
              if (!keepsReading || progress == null) break;
              bytesSeen = progress.bytesRead;
              probeEmit("preflight", { produceSeconds: null, segmentSeconds: null, thermal: "unknown", remembered: false, extendedSeconds: waitedMs / 1000 });
              logger.info("Engine is still pulling the opening segment at the link's pace, waiting on it", {
                service: "useVideoPlayback",
                waitedSeconds: waitedMs / 1000,
                megabytesRead: Math.round(progress.bytesRead / 100_000) / 10,
              });
            }
            preflight.close();
            if (requestIdRef.current !== currentRequestId) {
              stopLocalRemux(token);
              // A newer run may own the shared token and watch by now; clearing them leaks its session.
              if (localRemuxTokenRef.current === token) {
                localRemuxTokenRef.current = null;
                dropThroughputWatch(throughputRef.current);
              }
              return false;
            }
            if (outcome && "failed" in outcome) {
              // Nothing was read, so nothing was measured about the device: no verdict.
              probeEmit("preflight", { produceSeconds: null, segmentSeconds: null, thermal: "unknown", remembered: false, failed: outcome.failed });
              stopLocalRemux(token);
              localRemuxTokenRef.current = null;
              dropThroughputWatch(throughputRef.current);
              if (engineInputMissing(outcome.failed) && !playsFromDisk(videoId)) throw new EngineInputMissingError(outcome.failed);
              if (isLiveRef.current && engineInputOverLimit(outcome.failed)) throw new LiveProviderFullError(outcome.failed);
              throw new IdentifiedError(PLAYBACK_ERROR_IDS.ENGINE_FAILED, `engine failed: ${outcome.failed}`);
            }
            const sample = outcome;
            const under = sample !== null && belowRealtime(sample);
            const keptFor = keptForReason({
              belowRealtime: under,
              live: isLiveRef.current,
              tierDeclared: tierDeclaredFor(token),
              readBound: sample !== null && readBound(sample),
              serverTranscodingAllowed: !serverDenied,
            });
            if (requestIdRef.current !== currentRequestId) {
              stopLocalRemux(token);
              if (localRemuxTokenRef.current === token) {
                localRemuxTokenRef.current = null;
                dropThroughputWatch(throughputRef.current);
              }
              return false;
            }
            if (sample && keptFor) {
              probeEmit("preflight", {
                produceSeconds: sample.produceSeconds ?? null,
                segmentSeconds: sample.segmentSeconds,
                readSeconds: sample.readSeconds ?? null,
                thermal: sample.thermal,
                remembered: false,
                ...(keptFor === "tier" ? { keptForTier: true } : keptFor === "noServer" ? { keptForNoServer: true } : { keptForLink: true }),
              });
              logger.info("Engine is below realtime, keeping it", {
                service: "useVideoPlayback",
                keptFor,
                produceSeconds: sample.produceSeconds,
                segmentSeconds: sample.segmentSeconds,
                readSeconds: sample.readSeconds,
              });
            } else if (!sample || belowRealtime(sample)) {
              // A channel, or a session that read nothing, says nothing about the device: no verdict.
              // Nor does a wait that ended because the reads stopped, with the server off or the link no reason to ask it.
              const remembered =
                isLiveRef.current || (!sample && (readNothing || serverDenied || linkStoppedAtOpen))
                  ? false
                  : sample
                    ? await recordVerdict(details, sample, "below realtime at start", { busy: deviceBusy() })
                    : await recordTimeoutVerdict(details, waitedMs / 1000, { busy: deviceBusy() });
              // The measurement itself, so Diagnostics says what was timed and whether it was kept.
              probeEmit("preflight", {
                produceSeconds: sample?.produceSeconds ?? null,
                segmentSeconds: sample?.segmentSeconds ?? null,
                readSeconds: sample?.readSeconds ?? null,
                thermal: sample?.thermal ?? "unknown",
                remembered,
              });
              stopLocalRemux(token);
              localRemuxTokenRef.current = null;
              dropThroughputWatch(throughputRef.current);
              throw sample
                ? new IdentifiedError(PLAYBACK_ERROR_IDS.ENGINE_SLOW, "engine below realtime")
                : readNothing
                  ? new IdentifiedError(PLAYBACK_ERROR_IDS.ENGINE_NODATA, `the stream delivered no data in ${waitedMs / 1000}s`)
                  : new IdentifiedError(PLAYBACK_ERROR_IDS.ENGINE_NOSEG, `engine produced no segment within ${waitedMs / 1000}s`);
            }
            if (sample && !keptFor) engineProvenRef.current = true;
          }
          return true;
        };

        const enterGateway = () => {
          preparedTransport = "gateway";
          transportRef.current = "gateway";
          linkCapRef.current = 0;
          capFloorRef.current = 0;
          copyFloorRef.current = 0;
          lastLinkBpsRef.current = 0;
          bufferReportRef.current = { at: 0, sinceSeek: true };
          pinnedCapRef.current = null;
          onTierLaneRef.current = false;
          copyOnlyRef.current = false;
        };

        /** The engine session for an item; the track the stored choice lands on is decoded from the start. */
        const startEngine = (item: JellyfinVideoItem, offset?: number, serverVideoOnly = false): Promise<string> => {
          setPlaybackStage("engine");
          // Every other in-file track waits for a pick. Smart reads the playing audio's language.
          const audioStreams = (item.MediaStreams ?? []).filter((stream) => stream.Type === "Audio");
          const playingAudio = audioStreams.find((stream) => stream.Index === audioStreamIndexForReportingRef.current) ?? audioStreams.find((stream) => stream.IsDefault === true) ?? audioStreams[0];
          const selectedSubtitleIndex = startingSubtitleRendition(getSubtitlePreferenceSync(playingAudio?.Language), subtitleRenditionsRef.current);
          if (serverVideoOnly || isLiveRef.current) stopVodPrewarm();
          else {
            const warm = takeVodPrewarm(item.Id, { audioIndex: audioStreamIndexForReportingRef.current ?? undefined, offsetSeconds: offset, subtitleIndex: selectedSubtitleIndex });
            if (warm) return Promise.resolve(warm);
          }
          // A channel opened again keeps the language AVPlayer was playing.
          const liveAudioLanguage = isLiveRef.current ? reportedAudioLanguageRef.current : undefined;
          return startLocalRemux(item, audioStreamIndexForReportingRef.current ?? undefined, offset, {
            ...(serverVideoOnly ? { serverVideoOnly: true } : {}),
            ...(liveAudioLanguage ? { audioLanguage: liveAudioLanguage } : {}),
            selectedSubtitleIndex,
          }).catch(rethrowAs(PLAYBACK_ERROR_IDS.ENGINE_START));
        };

        const openEngineLane = async (serverVideoOnly = false): Promise<boolean> => {
          enterGateway();
          if (serverVideoOnly) preparedMode = "transcode";
          // At Always the ladder itself ends at the picked quality, so the link still moves the cap under it.
          if (alwaysQualityIndex() === null && !serverDenied && !isLiveRef.current && (serverVideoOnly || (slipstreamEligible(details) && linkRungsAllowed(details))) && !playsFromDisk(videoId)) {
            const quality = await getQualitySettings();
            if (requestIdRef.current !== currentRequestId) return false;
            pinnedCapRef.current = gatewayMaxBitRate(quality) ?? null;
          }
          setVideoMaxBitRate(pinnedCapRef.current);
          // The playing track's Jellyfin index must reach the remux engine:
          // that track is the rendition marked DEFAULT=YES. In-
          // playback switches are seamless (AVPlayer swaps renditions, no
          // rebuild), this matters for rebuilds (error recovery, seek
          // recovery), which would otherwise revert to Jellyfin's default.
          // A pending resume/seek rides into the session as EXT-X-START:
          // AVPlayer opens at the offset and its first request restarts the
          // producer there. The producer opens at segment 0 regardless, which
          // is what sets the session's timeline anchor. Consumed only on
          // success, so the transcode fallback below still sees the position.
          const engineOffset = seekToPositionAfterLoadRef.current;
          url = await startEngine(details, engineOffset ?? undefined, serverVideoOnly);
          if (requestIdRef.current !== currentRequestId) {
            // Stale since the await: a session nobody will play, stopped here instead of at the cap.
            stopLocalRemux(localRemuxToken(url));
            return false;
          }
          if (!(await runEnginePreflight(url, serverVideoOnly))) return false;
          if (!ownsAttempt()) return false;
          preparedMapping = orderAudioTracks(getAudioTracks(details));
          if (engineOffset != null && engineOffset > 0) {
            seekToPositionAfterLoadRef.current = null;
            currentTimeRef.current = engineOffset;
            logger.info("Engine session opens at the resume point", { service: "useVideoPlayback", offsetSeconds: Math.round(engineOffset) });
          }
          return true;
        };

        const openServerLane = async (): Promise<void> => {
          if (serverDenied) failServerOff(serverTranscodeBlock(details) ?? "device");
          // One transcode job, where the gateway's rungs and audio carriers each decode the source.
          const singleTranscode = await needsSingleServerTranscode(details);
          if (!ownsAttempt()) return;
          if (!singleTranscode && !isLiveRef.current && !playsFromDisk(videoId) && !isAudioOnly(details) && (isLocalRemuxAvailable() || (Platform.OS === "ios" && Platform.isTV))) {
            if (!isLocalRemuxAvailable()) fail("The native gateway is unavailable for complete-track fallback");
            if (!(await openEngineLane(true))) return;
            burnInSubtitleIndexRef.current = null;
            return;
          }
          setPlaybackStage("server");
          const hasSelectedAudioTrack = viewerPickedAudioRef.current !== null;
          const subtitlesOff = viewerSubtitleStreamRef.current === null || appliedSubtitlePreferenceRef.current.kind === "off" || getSubtitlePreferenceSync().kind === "off";
          // Only an image track burns in; a text burn-in makes the server extract every subtitle
          // track from the whole file first.
          const burnInIndex = subtitlesOff ? undefined : getBurnInSubtitleStream(details)?.Index;

          // Multi-audio builds its own master from the server's transcodes and cannot retag their
          // init segments, so an HDR source takes the single-track path through the shim instead.
          // A track the viewer chose does not narrow it: the stream carries every track and the
          // choice is re-applied by position on its first report (planAudioReport).
          const useMultiAudio =
            !singleTranscode && serverLaneCarriesEveryTrack({ live: isLiveRef.current, hdrSource, loaderAvailable: isMultiAudioAvailable(), multiTrack: shouldUseMultiAudio(details) });
          // Starting the provider opens nothing: the source is read when the player first scrubs.
          const iframeLine = await serverIFrames();
          if (!ownsAttempt()) return;

          if (useMultiAudio) {
            // Use multi-audio loader for seamless track switching
            logger.info("🎵 Using multi-audio custom protocol (seamless switching enabled)", {
              service: "useVideoPlayback",
              audioTrackCount: getAudioTracks(details).length,
            });

            // Base transcoding URL for the multi-audio custom protocol. It MUST match what 1.6.0
            // sent (which switches audio correctly): no PlaySessionId and no burn-in params.
            //  - playSessionId: the native module appends its OWN unique PlaySessionId per audio
            //    track (MultiAudioResourceLoader.swift) to force a separate transcode session per
            //    track, that's what makes seamless switching work. A fixed PlaySessionId in the
            //    base URL overrides the per-track ones and collapses every track into one session
            //    (this is what regressed after server-side resume added PlaySessionId here).
            //  - burn-in: SubtitleMethod=Encode ties the transcode to one audio track; keep it off
            //    the shared multi-audio base URL so subtitles can never affect audio switching.
            // The preset is the one the single-track branch opens at: a hand-over from a starved
            // engine enters at what the measured link carries, not at the viewer's ceiling.
            const baseUrl = await getTranscodingStreamUrl(videoId, details, undefined, undefined, undefined, undefined, await resolveTranscodePreset(), await videoDecodeSupport());
            if (!ownsAttempt()) return;

            // Then prepare multi-audio playback with custom protocol
            const cachedConfig = await getConfig();
            if (!ownsAttempt()) return;

            url = await prepareMultiAudioPlayback(videoId, details, baseUrl, cachedConfig.apiKey, iframeLine);
            if (!ownsAttempt()) return;
            preparedMultiAudio = true;
            preparedMapping = orderAudioTracks(getAudioTracks(details));
          } else {
            // Regular transcoding. The reporting ref always carries the Jellyfin stream index;
            // selectedAudioTrackIndexRef holds AVPlayer's positional index after an auto-load,
            // which as AudioStreamIndex would point at the wrong stream (0 is video).
            const audioStreamIndex = audioStreamIndexForReportingRef.current ?? undefined;
            url = await viaShim(
              await getTranscodingStreamUrl(videoId, details, audioStreamIndex, undefined, burnInIndex, playSessionIdRef.current, await resolveTranscodePreset(), await videoDecodeSupport()),
              iframeLine,
            );

            if (!ownsAttempt()) return;
            preparedMapping = audioStreamIndex === undefined ? orderAudioTracks(getAudioTracks(details)) : [audioStreamIndex];

            if (hasSelectedAudioTrack) {
              logger.info("🎯 Using single-track Jellyfin URL after restart", {
                service: "useVideoPlayback",
                audioStreamIndex,
              });
            }
          }
          preparedMode = "transcode";
          preparedTransport = "server";
          burnInSubtitleIndexRef.current = useMultiAudio ? null : (burnInIndex ?? null);
        };

        /** Hands a stream URL to the player: this attempt's first, or a live channel's next after a reopen. */
        const bindStream = (url: string, reopened: boolean, item: JellyfinVideoItem) => {
          // Check if this response is stale (videoId changed while fetching)
          if (!ownsAttempt()) {
            logger.debug("Ignoring stale stream URL response", { service: "useVideoPlayback" });
            return;
          }

          logger.info("Stream URL generated", {
            service: "useVideoPlayback",
            mode: preparedMode.toUpperCase(),
            streamType: url.includes(".m3u8") ? "HLS" : "Direct",
            // Two facts: how many tracks are served, and whether the custom-protocol path serves them.
            audioTrackCount: item ? getAudioTracks(item).length : 0,
            multiAudioProtocol: url.includes("jellyfin-multi://"),
          });

          if (!url) fail("Failed to generate stream URL");

          currentModeRef.current = preparedMode;
          transportRef.current = preparedTransport;
          isUsingMultiAudioRef.current = preparedMultiAudio;
          audioTrackMappingRef.current = preparedMapping;
          const flaggedStream = item ? openingAudioStreamIndex(getAudioTracks(item)) : null;
          const openingStream = flaggedStream !== null && preparedMapping.includes(flaggedStream) ? flaggedStream : (preparedMapping[0] ?? null);
          if (audioStreamIndexForReportingRef.current === null) audioStreamIndexForReportingRef.current = openingStream;
          // Held for the whole stream: unset means automatic, which drops a pick.
          const pickedPosition = viewerPickedAudioRef.current === null || preparedMapping.length < 2 ? -1 : preparedMapping.indexOf(viewerPickedAudioRef.current);
          setSelectedAudioTrack(pickedPosition < 0 ? undefined : ({ type: "index", value: String(pickedPosition) } as SelectedTrack));
          // A held subtitle ordinal names a position in the previous manifest; off still holds.
          setSelectedSubtitleTrack((current) => (current?.type === "index" ? null : current));
          if (transportRef.current !== "gateway") {
            stopLocalRemux(localRemuxTokenRef.current);
            localRemuxTokenRef.current = null;
            dropThroughputWatch(throughputRef.current);
            linkCapRef.current = 0;
            capFloorRef.current = 0;
            copyFloorRef.current = 0;
            lastLinkBpsRef.current = 0;
            bufferReportRef.current = { at: 0, sinceSeek: true };
            pinnedCapRef.current = null;
            onTierLaneRef.current = false;
            copyOnlyRef.current = false;
            setVideoMaxBitRate(null);
          }
          resetItemBuffer(item, preparedMode, preparedTransport);
          retryProgressStartRef.current = null;
          failedItemRef.current = null;
          lastTickRef.current = null;
          // The player's wait belongs to what feeds it: the server's stream, the file itself, or the engine.
          setPlaybackStage(preparedTransport === "server" ? "server" : preparedTransport === "direct" ? "reading" : "player");
          // AVKit keeps one player across live URLs, but each new item needs its own
          // autoplay and stable-playback edge. Its initial track reports are automatic.
          if (reopened && isLiveRef.current) {
            if (autoPlayTimerRef.current) clearTimeout(autoPlayTimerRef.current);
            if (stablePlaybackTimerRef.current) clearTimeout(stablePlaybackTimerRef.current);
            if (subtitleCaptureTimerRef.current) clearTimeout(subtitleCaptureTimerRef.current);
            subtitleCaptureTimerRef.current = null;
            if (stallWatchRef.current) clearTimeout(stallWatchRef.current.timer);
            stallWatchRef.current = null;
            endLiveStart();
            autoPlayTriggeredRef.current = false;
            isPlayingRef.current = false;
            playerPlayingRef.current = false;
            hasStablePlaybackRef.current = false;
            setHasStablePlayback(false);
            setPaused(true);
            subtitlesAppliedForItemRef.current = false;
            lastObservedKeyRef.current = null;
            reportedTextTracksRef.current = [];
            setTextTrackLanguages([]);
            appliedSubtitlePreferenceRef.current = SUBTITLES_UNSET;
            setAppliedSubtitlePreference(SUBTITLES_UNSET);
          }
          if (!isLiveRef.current) playerPlayingRef.current = false;
          // A reopened live session may step its buffer up again if it keeps under-delivering, toward the 15s cap.
          else liveRebufferedRef.current = false;
          streamGenerationRef.current += 1;
          // Before the player exists, so it opens with captions shown; off picked on this item holds.
          if (viewerSubtitleStreamRef.current !== null && getSubtitlePreferenceSync().kind === "language") showCaptionsAlways();
          streamUrlRef.current = url;
          setStreamUrl(url);
          setStreamTransport(preparedTransport);
          // Read here, not at load: every path that resumes sets the ref before this line.
          setStartPositionMs(IS_MAC && seekToPositionAfterLoadRef.current ? seekToPositionAfterLoadRef.current * 1000 : null);
          probeEmit("stream", { mode: currentModeRef.current, url });
          dispatch(reopened ? { type: "LIVE_STREAM", streamUrl: url } : { type: "STREAM_CREATED", streamUrl: url, mode: preparedMode });

          // Both HLS paths expose several audio tracks to the player, so both need the index mapping.
          if ((preparedMode === "transcode" || preparedMode === "localRemux") && item) {
            const subtitles = getTextSubtitleStreams(item);
            const audioTracks = getAudioTracks(item);

            // The mapping must match the order handed to the native side, or a switch targets the wrong stream.
            if (item.MediaStreams && audioTracks.length > 0) {
              if (audioStreamIndexForReportingRef.current === null) {
                audioStreamIndexForReportingRef.current = openingStream;
              }
              logger.debug("Built audio track mapping", { service: "useVideoPlayback", mapping: audioTrackMappingRef.current });
            }

            if (subtitles.length > 0 || audioTracks.length > 0) {
              logger.debug("Available tracks in HLS stream", {
                service: "useVideoPlayback",
                subtitleCount: subtitles.length,
                audioTrackCount: audioTracks.length,
                subtitleLanguages: subtitles.map((s) => s.Language || "und").join(", "),
                audioLanguages: audioTracks.map((a) => a.Language).join(", "),
              });
            }
          }
        };

        /** A drop of the live channel: the dead stream is let go, and the screen says it reopens or failed. */
        const liveDropped = (message: string, cause: unknown, retry: boolean, item: JellyfinVideoItem) => {
          if (!isMountedRef.current) return;
          // The player's own error, or a session the engine ended, is named as the player names it.
          const player = cause instanceof LivePlayerError ? cause.error : cause === undefined ? { errorString: message } : null;
          const errorType = classifyPlaybackError(player ?? cause);
          if (retry) setPlaybackStage("reopening");
          logger.error("Live channel dropped", cause ?? message, { service: "useVideoPlayback", videoId, next: retry ? "reopen" : "error" });
          probeEmit("error", { mode: "localRemux", message, willRetry: retry });
          localRemuxTokenRef.current = null;
          dropThroughputWatch(throughputRef.current);
          // The freeze watch belonged to the stream that just died; the next stream arms its own.
          if (stallWatchRef.current != null) {
            clearTimeout(stallWatchRef.current.timer);
            stallWatchRef.current = null;
          }
          // Nothing of the dead stream carries into the next one: its clock, its buffer depth, its playing edge.
          currentTimeRef.current = 0;
          setForwardBufferSeconds(null);
          playerPlayingRef.current = false;
          // With nothing left to try, the Stopped report ends the play.
          if (!retry) {
            setLiveEnded(true);
            resetPlaybackSessionRef.current?.();
            // The dead player leaves the window on TV.
            if (Platform.isTV) {
              streamUrlRef.current = null;
              setStreamUrl(null);
            }
          }
          const id =
            errorType === PlaybackErrorType.RECORDING_HOLD ? PLAYBACK_ERROR_IDS.LIVE_RECORDING : player ? errorIdOf(player, PLAYBACK_ERROR_IDS.AVPLAYER) : errorIdOf(cause, PLAYBACK_ERROR_IDS.META);
          const ref = player ? { id, lane: laneTagFor(transportRef.current, false), native: nativeErrorOf(player) } : cause instanceof IdentifiedError ? { id, lane: "ENG" as const } : { id };
          const serverOff = !retry && player ? serverOffForError(player, errorType, serverTranscodeBlock(item), false) : undefined;
          const attempt = requestIdRef.current;
          const admitting = reopensUntilAdmitted({ reopening: retry, errorType, admitting: isAdmitting(videoId) });
          setImmediate(() => {
            if (!isMountedRef.current || requestIdRef.current !== attempt) return;
            if (admitting) retryRef.current();
            else dispatch({ type: "PLAYER_ERROR", error: { message: getPlaybackErrorMessage(errorType), ref, ...(serverOff ? { serverOff } : {}) }, mode: "localRemux", hasTriedTranscode: !retry });
          });
        };

        /** A live channel: the controller opens, starts, binds and reopens it; the player reads each URL it hands over. */
        const playLive = async () => {
          enterGateway();
          setVideoMaxBitRate(pinnedCapRef.current);
          let channel = details;
          // A URL after a bind or a drop replaces a stream the screen already moved past CREATING_STREAM.
          let replaces = false;
          const reopen = liveChannelRef.current?.reopen === true;
          if (liveChannelRef.current) liveChannelRef.current.reopen = false;
          await liveChannel.play(
            videoId,
            {
              onOpened: (item) => {
                channel = item;
                if (liveChannelRef.current) liveChannelRef.current.details = item;
                setVideoDetails(item);
                mediaSourceIdRef.current = item.MediaSources?.[0]?.Id ?? null;
                // New stream = new server session, as every stream build reports it.
                resetPlaybackSessionRef.current?.();
                playSessionIdRef.current = item.PlaySessionId ?? generatePlaySessionId();
                syncPlayManager.noteStreamRebuild();
              },
              startSession: (item) => startEngine(item),
              prepare: async ({ url, token, ready }) => {
                if (ready) {
                  // Already cutting segments: no pre-flight.
                  localRemuxTokenRef.current = token;
                  logger.info("Live channel bound to its hot ring session", { service: "useVideoPlayback", videoId });
                } else if (!(await runEnginePreflight(url))) {
                  return false;
                }
                // The tracks the engine found on the open input, in the order its master lists them.
                const discovered = await liveSubtitleRenditions(token);
                if (discovered && ownsAttempt()) subtitleRenditionsRef.current = discovered;
              },
              onUrl: (url) => {
                preparedMode = "localRemux";
                preparedTransport = "gateway";
                preparedMapping = orderAudioTracks(getAudioTracks(channel));
                bindStream(url, replaces, channel);
                replaces = true;
              },
              onReopening: ({ reason }) => logger.warn("Live input lost, the engine reopens it in the session", { service: "useVideoPlayback", reason }),
              onReopened: ({ attempts }) => logger.info("Live input back in the session", { service: "useVideoPlayback", attempts }),
              onRebuffer: () => {
                resumePausedRef.current = viewerPaused();
                // A deliberate reopen onto a deeper buffer, not a failure: hold the picture through the
                // rebuffer with no error and let the next onUrl bind the deeper session.
                replaces = true;
                setPlaybackStage("reopening");
                probeEmit("rebuffer", { mode: "localRemux" });
              },
              onDrop: (message, cause) => {
                replaces = true;
                liveDropped(message, cause, true, channel);
              },
              onEnded: (message, cause) => liveDropped(message, cause, false, channel),
            },
            reopen ? {} : { opened: details },
          );
        };

        if (mode === "transcode") {
          await openServerLane();
        } else if (mode === "localRemux" && isLiveRef.current) {
          await playLive();
          return;
        } else if (mode === "localRemux") {
          // Rewrap on device and play the loopback HLS URL. A failure here is
          // not fatal: fall through to the server transcode the file would
          // have used anyway.
          // Each half is its own function: a try block that holds a conditional or an optional
          // chain is not lowerable, and one there costs the whole hook its memoization.
          // False means this attempt is over (stale, or the error was already dispatched).

          const engineFallback = async (remuxError: unknown): Promise<boolean> => {
            // A run the viewer already left: its session is torn down, and every ref below belongs
            // to the item that replaced it.
            if (requestIdRef.current !== currentRequestId) return false;
            if (serverDenied || linkStoppedAtOpen) throw remuxError;
            if (remuxError instanceof EngineInputMissingError) {
              // The server has no file at the path; the transcode lane would read the same path.
              logger.error("The server could not find the file", remuxError, { service: "useVideoPlayback", videoId });
              probeEmit("error", { mode: "localRemux", message: remuxError.message, willRetry: false });
              dispatch({
                type: "PLAYER_ERROR",
                error: { message: getPlaybackErrorMessage(PlaybackErrorType.NOT_FOUND), ref: { id: remuxError.id, lane: "ENG" } },
                mode: "direct",
                hasTriedTranscode: true,
              });
              return false;
            } else {
              // A session that never opened, which the pre-flight throw above reaches too. For a
              // file already on this device that is not a reason to ask a server for it: AVPlayer
              // opens the file, and the subtitles the engine would have carried are what the
              // replay costs.
              const heldReplay = playsFromDisk(videoId);
              logger.warn(heldReplay ? "Engine session failed, replaying the held file from its disk" : "Local remux failed, falling back to server transcode", remuxError, {
                service: "useVideoPlayback",
                videoId,
              });
              probeEmit("fallback", { from: "localRemux", to: heldReplay ? "direct" : "transcode", reason: remuxError instanceof Error ? remuxError.message : String(remuxError) });
              setPlaybackStage(heldReplay ? "player" : "server");
              if (heldReplay) {
                heldEngineSpentRef.current = true;
                preparedMode = "direct";
                preparedTransport = "direct";
                url = getVideoStreamUrl(videoId, details);
              } else {
                hasTriedTranscodingRef.current = true;
                setHasTriedTranscoding(true);
                await openServerLane();
              }
            }
            return true;
          };

          let carryOn = true;
          try {
            carryOn = await openEngineLane();
          } catch (remuxError) {
            carryOn = await engineFallback(remuxError);
          }
          if (!carryOn) return;
        } else {
          // Direct play
          url = getVideoStreamUrl(videoId, details);
        }
        bindStream(url, false, details);
      };

      const failed = (error: unknown) => {
        // Check for stale response before dispatching error
        if (requestIdRef.current !== currentRequestId) {
          return;
        }

        logger.error("Error generating stream URL", error, { service: "useVideoPlayback" });
        const errorType = classifyPlaybackError(error);
        const serverOff = serverOffForError(error, errorType, serverDenied ? serverTranscodeBlock(details) : null, false);
        if (serverOff?.needed) resetPlaybackStages();
        const engineSpent = serverDenied && mode === "localRemux" && engineSpentWithoutServer({ errorType, serverTranscodingAllowed: false, hasRetriedGateway: gatewayRetriedRef.current });
        const final = serverOff?.needed === true || engineSpent;
        // A failure no lane could take has no lane to name.
        const id = errorIdOf(error, PLAYBACK_ERROR_IDS.STREAM);
        const ref = serverOff?.needed ? { id } : { id, lane: laneTagFor(transportRef.current, playsFromDisk(videoId)) };

        dispatch({
          type: "PLAYER_ERROR",
          error: {
            message: t("player.error.streamFailed"),
            ref,
            ...(serverOff ? { serverOff } : {}),
          },
          mode,
          hasTriedTranscode: hasTriedTranscodingRef.current,
          ...(serverDenied && mode === "localRemux" && !final ? { retryGateway: true } : {}),
          ...(!isLiveRef.current && !playsFromDisk(videoId)
            ? {
                autoRetry:
                  !(serverDenied && mode === "transcode") &&
                  !final &&
                  shouldAutomaticallyRetry({ live: false, heldOnDisk: false, errorType, ladderSpent: hasTriedTranscodingRef.current, retryingForMs: retryingForMs() }),
              }
            : {}),
        });
      };

      try {
        await buildStream();
      } catch (error) {
        failed(error);
      }
    };

    generateStreamUrl();
    // The flag is read from its ref, never taken as a dependency: the fallback path
    // above sets it mid-run and a dependency here re-entered this effect on top of
    // itself. `state` is what legitimately re-runs it, the retry dispatches RETRY.
  }, [state, videoId, handOverToServer, restartAtPlayhead, retryingForMs, liveChannel, viewerPaused, endLiveStart, resetItemBuffer]);

  /**
   * Step 3: Create video ref for Video component
   */
  const videoRef = useRef<VideoRef>(null);

  // Server playback reporting (Sessions/Playing*), decoupled from playback state machine
  const { markStarted, markEnded, reportPauseChange, resetSession } = usePlaybackReporter({
    videoId,
    videoRef,
    durationRef,
    mediaSourceIdRef,
    playSessionIdRef,
    isPlayingRef: playerPlayingRef,
    currentModeRef,
    audioStreamIndexRef: audioStreamIndexForReportingRef,
    wasPlayedAtStartRef,
    positionSecondsRef: currentTimeRef,
    pendingSeekTargetRef,
    isLiveRef,
    standInRef,
    creditsStart,
  });
  // Synced post-commit; safe because every reader (stream-rotation effect,
  // unmount cleanup) runs at least one commit after mount, and CREATING_STREAM
  // is never the first committed state.
  useEffect(() => {
    resetPlaybackSessionRef.current = resetSession;
  }, [resetSession]);

  /**
   * Step 5: Video event callbacks (replacing player.addListener calls)
   */

  // Callback: Video loaded and ready
  const onLoad = useCallback(
    (data: OnLoadData) => {
      if (!isMountedRef.current) return;
      const attempt = requestIdRef.current;
      const generation = streamGenerationRef.current;
      const ownsLoad = () => isMountedRef.current && requestIdRef.current === attempt && streamGenerationRef.current === generation;
      const resumePaused = resumePausedRef.current ?? false;
      resumePausedRef.current = null;
      // The new session's pause rides on `paused`; a native edge from the player before it is spent.
      nativePausedRef.current = false;

      durationRef.current = data.duration;

      logger.debug("Player loaded and ready", {
        service: "useVideoPlayback",
        duration: data.duration,
      });

      // Auto-seek to saved position if this is a restart (audio track switch)
      const seekPosition = seekToPositionAfterLoadRef.current;
      if (seekPosition !== null && seekPosition > 0) {
        logger.info("⏩ Auto-seeking to saved position", {
          service: "useVideoPlayback",
          position: seekPosition,
        });

        // Small delay to ensure player is ready for seek. Tracked + mount-guarded like
        // autoPlayTimerRef: an orphaned firing after unmount would markStarted() and POST
        // a Playing report the cleanup's Stopped already closed out.
        if (seekTimerRef.current) {
          clearTimeout(seekTimerRef.current);
        }
        seekTimerRef.current = setTimeout(() => {
          seekTimerRef.current = null;
          if (!ownsLoad()) return;
          // On a Mac the source's startPosition already did this at item-ready.
          // Seeking again after the first frame is decoded leaves the video render
          // chain torn down and never rebuilt: audio and the clock resume, the
          // picture never does.
          if (!IS_MAC) {
            pendingSeekTargetRef.current = seekPosition; // Mute reporter sampling until the seek settles
            videoRef.current?.seek(seekPosition);
          }
          seekToPositionAfterLoadRef.current = null; // Clear after use

          // In a SyncPlay group the player stays paused until the server's Unpause: report
          // Ready from this position instead of resuming, or we play ahead of the group.
          if (syncPlayManager.wantsPausedStart(videoId)) {
            syncPlayManager.notePlayerReady(videoId, seekPosition);
          } else {
            setPaused(resumePaused);
          }
          markStarted(seekPosition * JELLYFIN_TIME.TICKS_PER_SECOND);

          // Re-enables multi-audio: the viewer can switch again after the restart.
          selectedAudioTrackIndexRef.current = null;

          logger.info("Auto-seek complete, playback resumed", {
            service: "useVideoPlayback",
            position: seekPosition,
          });
        }, 100);
      }

      // Deferred one tick, NOT hopped to another thread: this runs inside a native
      // callback, and dispatching synchronously there re-enters render from it.
      setPlaybackStage(transportRef.current === "server" ? "server" : transportRef.current === "direct" ? "reading" : "buffering");
      setImmediate(() => {
        if (!ownsLoad()) return;
        dispatch({ type: "PLAYER_READY" });
      });

      // Auto-play on first load
      if (!autoPlayTriggeredRef.current && isMountedRef.current) {
        logger.debug("Scheduling auto-play", { service: "useVideoPlayback" });

        // Clear any existing timer
        if (autoPlayTimerRef.current) {
          clearTimeout(autoPlayTimerRef.current);
        }

        // A zero timer then a tick, so play() lands clear of the load callback it was queued from.
        autoPlayTimerRef.current = setTimeout(() => {
          if (!ownsLoad()) {
            logger.debug("Player item changed, skipping auto-play", { service: "useVideoPlayback" });
            return;
          }

          setImmediate(() => {
            if (!ownsLoad()) return;

            try {
              logger.debug("Auto-playing video", { service: "useVideoPlayback" });
              // In a group the player holds paused for the handshake; report Ready instead.
              if (syncPlayManager.wantsPausedStart(videoId)) {
                syncPlayManager.notePlayerReady(videoId, currentTimeRef.current);
              } else {
                setPaused(resumePaused);
              }
              // Report Playing at the current position (0 for a fresh start; transcode
              // resume streams start their own timeline at the offset). Idempotent if
              // the resume-seek path already registered the session.
              markStarted(Math.round(currentTimeRef.current * JELLYFIN_TIME.TICKS_PER_SECOND));
              // Only mark as triggered after successful play
              autoPlayTriggeredRef.current = true;
            } catch (error) {
              logger.error("Error auto-playing", error, { service: "useVideoPlayback" });
              // Deferred a tick, same reason as the PLAYER_READY dispatch above.
              setImmediate(() => {
                if (!ownsLoad()) return;
                dispatch({
                  type: "PLAYER_ERROR",
                  error: {
                    message: t("player.error.startFailed"),
                    ref: { id: PLAYBACK_ERROR_IDS.AUTOPLAY, lane: laneTagFor(transportRef.current, playsFromDisk(videoId)), native: nativeErrorOf(error) },
                  },
                  mode: currentModeRef.current,
                  hasTriedTranscode: hasTriedTranscoding,
                  ...(!isLiveRef.current && !playsFromDisk(videoId)
                    ? {
                        autoRetry: shouldAutomaticallyRetry({ live: false, heldOnDisk: false, errorType: PlaybackErrorType.UNKNOWN, ladderSpent: hasTriedTranscoding, retryingForMs: retryingForMs() }),
                      }
                    : {}),
                });
              });
            }
          });

          autoPlayTimerRef.current = null;
        }, 0);
      }
    },
    [hasTriedTranscoding, markStarted, videoId, retryingForMs],
  );

  const onProgress = useCallback(
    (data: OnProgressData) => {
      if (!isMountedRef.current) return;

      // Only the item that has a player may report. Earlier states have no stream
      // URL, so a tick there is the previous player's, and it would consume the
      // edge below that is the only thing dispatching PLAYER_PLAYING.
      if (state.type !== "INITIALIZING_PLAYER" && state.type !== "READY" && state.type !== "PLAYING") return;

      // In a SyncPlay group a seek would move everyone: the group plays every segment.
      const skipTarget = syncPlayManager.isJoined() ? null : segmentSkipTarget(skipWindowsRef.current, currentTimeRef.current, data.currentTime);
      currentTimeRef.current = skipTarget ?? data.currentTime;
      if (skipTarget !== null) {
        pendingSeekTargetRef.current = skipTarget;
        videoRef.current?.seek(skipTarget);
      }
      if (retryProgressStartRef.current === null) retryProgressStartRef.current = data.currentTime;
      if (data.currentTime - retryProgressStartRef.current >= 30) {
        retryAttemptRef.current = 0;
        retryWindowStartRef.current = null;
        gatewayRetriedRef.current = false;
      }
      const recovery = gatewayRecoveryRef.current;
      if (recovery && data.currentTime > recovery.position + PLAYHEAD_EPSILON_SEC) {
        clearTimeout(recovery.timer);
        gatewayRecoveryRef.current = null;
      }
      syncPlayManager.notePosition(data.currentTime);
      probeProgress(data.currentTime);

      // AVPlayer's buffer feeds the engine's copy reservoir; its answer is the cap's copy floor.
      const bufferToken = localRemuxTokenRef.current;
      if (bufferToken && transportRef.current === "gateway" && !isLiveRef.current && Date.now() - bufferReportRef.current.at >= PLAYER_BUFFER_REPORT_MS) {
        const sinceSeek = bufferReportRef.current.sinceSeek;
        bufferReportRef.current = { at: Date.now(), sinceSeek: false };
        void reportPlayerBuffer(bufferToken, Math.max(0, data.playableDuration - data.currentTime), sinceSeek).then((copyFloor) => {
          if (localRemuxTokenRef.current !== bufferToken || copyFloor === copyFloorRef.current) return;
          copyFloorRef.current = copyFloor;
          if (linkCapRef.current <= 0 || pinnedCapRef.current != null) return;
          const cap = nextLinkCap({ bps: lastLinkBpsRef.current, currentCap: linkCapRef.current, floorBps: capFloorRef.current, copyFloorBps: copyFloor });
          if (cap === null) return;
          linkCapRef.current = cap;
          setVideoMaxBitRate(cap);
          logger.info("Slipstream cap follows the copy's buffer", { service: "useVideoPlayback", copyFloorMbps: Math.round(copyFloor / 100_000) / 10, capMbps: Math.round(cap / 100_000) / 10 });
        });
      }

      // A playhead advance disarms the direct-lane stall watchdog (safety
      // for a missed isBuffering:false edge).
      if (stallWatchRef.current != null && data.currentTime > stallWatchRef.current.pos + PLAYHEAD_EPSILON_SEC) {
        clearTimeout(stallWatchRef.current.timer);
        stallWatchRef.current = null;
      }

      // Update playing state. AVPlayer also fires this observer when playback starts, while it still
      // waits on its buffer with nothing on screen, so a tick alone is not playing: the player saying
      // so is, or the playhead stepping forward (that event is swallowed when RNV swaps the item inside
      // a playing player). A seek's jump is not a step.
      const lastTick = lastTickRef.current;
      lastTickRef.current = data.currentTime;
      const stepped = lastTick !== null && data.currentTime > lastTick && data.currentTime - lastTick < PLAYHEAD_STEP_MAX_SEC;
      // Played time of the engine session, pauses and seek jumps left out: once it has run long
      // enough the engine brings up the audio tracks it left for a pick, one per segment.
      const rampToken = transportRef.current === "gateway" && !isLiveRef.current ? localRemuxTokenRef.current : null;
      if (rampToken) {
        const ramp = trackRampRef.current;
        if (ramp.token !== rampToken) trackRampRef.current = { token: rampToken, playedSeconds: 0, asked: false };
        else if (stepped && !ramp.asked) {
          ramp.playedSeconds += data.currentTime - (lastTick ?? data.currentTime);
          if (ramp.playedSeconds >= ENGINE_TRACK_RAMP_SEC) {
            ramp.asked = true;
            void prepareRemainingTracks(rampToken);
            logger.info("Engine brings up the remaining audio tracks", { service: "useVideoPlayback", playedSeconds: Math.round(ramp.playedSeconds) });
          }
        }
      }
      const nowPlaying = !paused && (playerPlayingRef.current || stepped);
      if (nowPlaying && isLiveRef.current) noteLiveStart();
      const wasPlaying = isPlayingRef.current;

      // The windows are undefined until the item's markers are known; a resume seek still
      // to land or in flight (the reporter clears the pending target once it settles) waits.
      if (openSkipPendingRef.current && nowPlaying && skipWindowsRef.current !== undefined && seekToPositionAfterLoadRef.current === null && pendingSeekTargetRef.current === null) {
        openSkipPendingRef.current = false;
        const openTarget = syncPlayManager.isJoined() ? null : openSkipTarget(skipWindowsRef.current, data.currentTime);
        if (openTarget !== null) {
          currentTimeRef.current = openTarget;
          pendingSeekTargetRef.current = openTarget;
          videoRef.current?.seek(openTarget);
          logger.info("Opened inside a segment, playing from its end", { service: "useVideoPlayback", from: Math.round(data.currentTime), to: Math.round(openTarget) });
        }
      }

      if (nowPlaying !== wasPlaying) {
        isPlayingRef.current = nowPlaying;

        if (nowPlaying) {
          probeFirstPlaying();
          // Video started playing
          if (!hasStablePlaybackRef.current) {
            const generation = streamGenerationRef.current;
            setImmediate(() => {
              if (!isMountedRef.current || streamGenerationRef.current !== generation) return;
              dispatch({ type: "PLAYER_PLAYING" });
            });

            // Start stable playback detection after video starts playing
            if (stablePlaybackTimerRef.current) {
              clearTimeout(stablePlaybackTimerRef.current);
            }

            stablePlaybackTimerRef.current = setTimeout(() => {
              if (isMountedRef.current && streamGenerationRef.current === generation && isPlayingRef.current) {
                logger.debug("Stable playback detected", { service: "useVideoPlayback" });
                hasStablePlaybackRef.current = true;
                resetPlaybackStages();
                // Past startup AVPlayer builds the deep buffer a link drop is survived on (6s held
                // stalled 37s on 30 -> 1.5 Mb/s), bounded in bytes for a variant rate that exhausts memory.
                const player = videoRef.current;
                const target = steadyBufferRef.current;
                setForwardBufferSeconds(target === undefined && player ? (reportedBuffers.get(player) ?? null) : (target ?? null));
                setImmediate(() => {
                  if (!isMountedRef.current || streamGenerationRef.current !== generation) return;
                  setHasStablePlayback(true);
                });
                stablePlaybackTimerRef.current = null;
              }
            }, 500);
          }
        } else {
          // Video paused or stopped, clear the stable playback timer
          if (stablePlaybackTimerRef.current && !hasStablePlaybackRef.current) {
            clearTimeout(stablePlaybackTimerRef.current);
            stablePlaybackTimerRef.current = null;
          }
        }
      }
    },
    [paused, state.type, noteLiveStart, reportedBuffers],
  );

  const onBuffer = useCallback(
    (data: { isBuffering: boolean }) => {
      if (!isMountedRef.current) return;
      syncPlayManager.noteBuffering(data.isBuffering, currentTimeRef.current);
      // Diagnostics and the ABR drill score stalls from these edges; nothing else emitted them.
      probeEmit("buffering", { on: data.isBuffering, position: Math.round(currentTimeRef.current) });
      // A frozen live channel raises no error and reports nothing, so the server's transcode for it
      // never ends; past the deadline it fails into the live ladder like any other live error.
      if (isLiveRef.current) {
        if (data.isBuffering && stallWatchRef.current == null) {
          // Learn once per stall for the next tune. Pausing here prevents AVPlayer from resuming when its buffer recovers.
          const start = liveStartRef.current;
          const now = Date.now();
          const earlyLiveStall = start?.attempt === requestIdRef.current && now - start.at <= LIVE_POOR_START_WINDOW_MS;
          if (earlyLiveStall) {
            start.stalled = true;
            noteLiveStall(videoId, now - start.at);
          }
          const attempt = requestIdRef.current;
          const pos = currentTimeRef.current;
          stallWatchRef.current = {
            earlyLiveStall,
            pos,
            timer: setTimeout(() => {
              stallWatchRef.current = null;
              if (!isMountedRef.current || requestIdRef.current !== attempt) return;
              if (Math.abs(currentTimeRef.current - pos) > PLAYHEAD_EPSILON_SEC) return;
              logger.warn("Live channel stalled", { service: "useVideoPlayback", lane: currentModeRef.current, seconds: LIVE_STALL_DEADLINE_MS / 1000 });
              playerErrorRef.current?.({ error: { errorString: `live playback stalled for ${LIVE_STALL_DEADLINE_MS / 1000}s`, errorId: PLAYBACK_ERROR_IDS.LIVE_STALL } } as OnVideoErrorData);
            }, LIVE_STALL_DEADLINE_MS),
          };
        } else if (!data.isBuffering && stallWatchRef.current != null) {
          clearTimeout(stallWatchRef.current.timer);
          stallWatchRef.current = null;
        }
        return;
      }
      // Direct-lane stall watchdog. Buffer-empty is AVPlayer's own starvation
      // signal (isPlaybackBufferEmpty KVO, fires for progressive assets, and
      // a user pause cannot raise it: only handlePlaybackBufferKeyEmpty sets the
      // flag, RCTVideo.swift). A starved direct stream raises no
      // error, and onProgress ticks stop with the playhead, so only a timer
      // armed here can observe the stall. Expiry with the playhead still
      // frozen re-routes through the existing ladder: directPlayFailedRef
      // re-picks the engine, which opens AT the playhead via EXT-X-START.
      if (currentModeRef.current === "direct") {
        if (data.isBuffering && stallWatchRef.current == null) {
          const attempt = requestIdRef.current;
          const arm = () => {
            const pos = currentTimeRef.current;
            stallWatchRef.current = {
              pos,
              timer: setTimeout(() => {
                stallWatchRef.current = null;
                if (!isMountedRef.current || requestIdRef.current !== attempt || currentModeRef.current !== "direct") return;
                // A pause freezes the playhead too: keep watching, never re-route a paused session.
                if (viewerPaused()) {
                  arm();
                  return;
                }
                if (Math.abs(currentTimeRef.current - pos) > PLAYHEAD_EPSILON_SEC) return;
                logger.warn("Direct play stalled without an error, re-routing at the playhead", {
                  service: "useVideoPlayback",
                  position: Math.round(pos),
                });
                probeEmit("fallback", { from: "direct", to: "remux-or-transcode", reason: "silent stall" });
                directPlayFailedRef.current = true;
                restartAtPlayhead(currentTimeRef.current);
              }, DIRECT_STALL_DEADLINE_MS),
            };
          };
          arm();
        } else if (!data.isBuffering && stallWatchRef.current != null) {
          clearTimeout(stallWatchRef.current.timer);
          stallWatchRef.current = null;
        }
        return;
      }
    },
    [restartAtPlayhead, viewerPaused, videoId],
  );

  // Callback: Video playback ended
  const onEnd = useCallback(() => {
    if (!isMountedRef.current) return;

    logger.info("Video playback ended, triggering callback", { service: "useVideoPlayback" });

    probeEmit("ended");

    // Mark video as ended, clears saved progress
    markEnded();

    setImmediate(() => {
      if (!isMountedRef.current) return;
      onPlaybackEndRef.current?.();
    });
  }, [markEnded]);

  // Callback: Video error
  const handlePlaybackError = useCallback(
    (error: OnVideoErrorData) => {
      if (!isMountedRef.current) return;
      // A source this player moved on from (a held or replaced stream) is not the item on screen failing.
      const failedUri = (error as OnVideoErrorData & { uri?: string }).uri;
      if (failedUri && playerSourceUrl(failedUri) !== streamUrlRef.current) {
        logger.debug("Ignoring a failure from a source this player moved on from", { service: "useVideoPlayback" });
        return;
      }

      // Read before AVPlayer's own PAUSED edge for this failure, which RNV delivers after the error.
      if (resumePausedRef.current === null && autoPlayTriggeredRef.current) resumePausedRef.current = viewerPaused();
      const currentMode = currentModeRef.current;
      // Extract error message from react-native-video error object
      const originalMessage = error.error?.localizedDescription || error.error?.errorString || String(error.error || "");
      const errorType = classifyPlaybackError(error.error);

      if (isLiveRef.current) {
        // A channel plays on the engine or not at all: the controller decides the reopen.
        liveChannel.fail(originalMessage, isPermanentLiveError(errorType, originalMessage), undefined, new LivePlayerError(error.error));
        return;
      }

      const attempt = requestIdRef.current;
      if (currentTimeRef.current > 0) seekToPositionAfterLoadRef.current = currentTimeRef.current;
      // The whole ladder decision is pure (see planErrorRecovery); this callback only applies it.
      const decision = planErrorRecovery({
        mode: transportRef.current === "gateway" ? "localRemux" : currentMode,
        errorType,
        currentTimeSec: currentTimeRef.current,
        hasTriedRemuxRestart: hasTriedRemuxRestartRef.current,
        hasTriedTranscoding: hasTriedTranscodingRef.current,
        hasTriedSeekRecovery,
        hasTriedCredentialRefresh,
        heldOnDisk: playsFromDisk(videoId),
        hasDroppedSubtitles: heldEngineSpentRef.current,
        networkGateway: transportRef.current === "gateway" && !playsFromDisk(videoId),
        serverTranscodingAllowed: !videoDetails || serverTranscodeAllowed(videoDetails),
        hasRetriedGateway: gatewayRetriedRef.current,
      });
      const { willRetryWithTranscode } = decision;

      if (decision.dropSubtitles) {
        heldEngineSpentRef.current = true;
        logger.info("Engine lane failed for a held file, replaying it from disk without subtitles", { service: "useVideoPlayback" });
      }

      if (decision.stopRemuxSession) {
        // The loopback session is dead; without this the retry path leaked it until unmount.
        stopLocalRemux(localRemuxTokenRef.current);
        localRemuxTokenRef.current = null;
        dropThroughputWatch(throughputRef.current);
      }
      if (decision.carryPositionSec != null) {
        // Resume the next session at the playhead, not the item's original start.
        seekToPositionAfterLoadRef.current = decision.carryPositionSec;
      }
      if (decision.stallFallback) {
        stallFallbackRef.current = true;
      }
      // Mark the fallback as spent up front for a failed local remux.
      // Otherwise the retry re-evaluates the same file, still picks localRemux
      // (nothing has recorded that it failed), and loops on the same error
      // instead of reaching the server.
      if (decision.latchTranscodeUpFront) {
        logger.warn("Local remux errored mid-playback, retrying on the server", {
          service: "useVideoPlayback",
          message: originalMessage,
        });
        hasTriedTranscodingRef.current = true;
        setHasTriedTranscoding(true);
      }

      probeEmit("error", { mode: currentMode, message: originalMessage, willRetry: willRetryWithTranscode });

      logger.debug("Error classified", {
        service: "useVideoPlayback",
        errorType,
        willRetryWithTranscode,
        hasTriedCredentialRefresh,
      });

      // One engine restart for a mid-playback starvation: the file was playing fine,
      // the feed stalled, a fresh session at the playhead beats a server transcode.
      if (decision.action.kind === "restartRemux") {
        logger.info("Local remux starved mid-playback, restarting the engine at the playhead", {
          service: "useVideoPlayback",
          position: decision.carryPositionSec,
        });
        hasTriedRemuxRestartRef.current = true;
        probeEmit("engineRestart", { position: decision.carryPositionSec });
        // hasTriedTranscoding is still false, so the metadata fetch re-picks the engine.
        restartAtPlayhead();
        return;
      }

      if (decision.action.kind === "refreshCredentials") {
        setHasTriedCredentialRefresh(true);
        logger.info("Authentication error detected, attempting to refresh demo credentials", {
          service: "useVideoPlayback",
          error: originalMessage,
        });

        // Try to refresh demo credentials and retry playback
        (async () => {
          try {
            const inDemoMode = await isDemoMode();
            if (!isMountedRef.current || requestIdRef.current !== attempt) return;
            if (inDemoMode) {
              logger.info("Reconnecting to demo server for fresh credentials", {
                service: "useVideoPlayback",
              });

              // Pass false to preserve folder navigation and library state
              await connectToDemoServer(false);
              if (!isMountedRef.current || requestIdRef.current !== attempt) return;
              await refreshConfig();
              if (!isMountedRef.current || requestIdRef.current !== attempt) return;

              logger.info("Demo credentials refreshed, retrying playback", {
                service: "useVideoPlayback",
              });

              restartAtPlayhead(currentTimeRef.current);

              return;
            }
          } catch (error) {
            logger.error("Failed to refresh demo credentials", error, {
              service: "useVideoPlayback",
            });
          }

          // If not in demo mode or refresh failed, show the error
          const errorMessage = getPlaybackErrorMessage(errorType);
          const ref = { id: PLAYBACK_ERROR_IDS.AUTH, lane: laneTagFor(transportRef.current, playsFromDisk(videoId)), native: nativeErrorOf(error.error) };
          setImmediate(() => {
            if (!isMountedRef.current || requestIdRef.current !== attempt) return;
            dispatch({
              type: "PLAYER_ERROR",
              error: { message: errorMessage, ref },
              mode: currentMode,
              hasTriedTranscode: hasTriedTranscodingRef.current,
              autoRetry: false,
            });
          });
        })();

        return;
      }

      // Seek recovery: when a transcode stream crashes mid-playback (e.g. seek to non-keyframe),
      // restart the transcode session from the last known position (carryPositionSec was
      // already written to seekToPositionAfterLoadRef above). Limited to 1 attempt.
      if (decision.action.kind === "transcodeSeekRecovery") {
        logger.info("Seek crash detected during transcode, attempting recovery", {
          service: "useVideoPlayback",
          lastPositionSec: decision.carryPositionSec,
        });

        setHasTriedSeekRecovery(true);
        restartAtPlayhead();
        return;
      }

      // Log at INFO level if we'll auto-retry, ERROR level if this is a real failure
      if (willRetryWithTranscode) {
        logger.info("Direct play failed, will retry with transcoding", error, { service: "useVideoPlayback" });
      } else {
        logger.error("Playback error", error, { service: "useVideoPlayback" });
      }

      const serverOff = serverOffForError(error.error, errorType, videoDetails ? serverTranscodeBlock(videoDetails) : null, playsFromDisk(videoId));
      const errorMessage = decision.engineSpent && serverOff?.by === "device" && errorType === PlaybackErrorType.UNKNOWN ? t("player.error.localPlaybackFailed") : getPlaybackErrorMessage(errorType);
      const ref = { id: errorIdOf(error.error, PLAYBACK_ERROR_IDS.AVPLAYER), lane: laneTagFor(transportRef.current, playsFromDisk(videoId)), native: nativeErrorOf(error.error) };

      // Deferred a tick: onError arrives from a native callback.
      setImmediate(() => {
        if (!isMountedRef.current || requestIdRef.current !== attempt) return;
        dispatch({
          type: "PLAYER_ERROR",
          error: { message: errorMessage, ref, ...(serverOff ? { serverOff } : {}) },
          mode: currentMode,
          hasTriedTranscode: hasTriedTranscodingRef.current,
          ...(decision.retryGateway ? { retryGateway: true } : {}),
          ...(!playsFromDisk(videoId)
            ? { autoRetry: !decision.engineSpent && shouldAutomaticallyRetry({ live: false, heldOnDisk: false, errorType, ladderSpent: !willRetryWithTranscode, retryingForMs: retryingForMs() }) }
            : {}),
        });
      });
    },
    [videoId, videoDetails, hasTriedCredentialRefresh, hasTriedSeekRecovery, restartAtPlayhead, retryingForMs, viewerPaused, liveChannel],
  );

  const onItemFailed = useCallback(
    (uri: string, error: OnVideoErrorData) => {
      const token = localRemuxTokenRef.current;
      if (!isMountedRef.current || !token || uri !== streamUrlRef.current || failedItemRef.current === uri) return;
      if (transportRef.current !== "gateway" || isLiveRef.current || playsFromDisk(videoId) || currentModeRef.current !== "localRemux") return;
      failedItemRef.current = uri;
      probeEmit("itemFailed", { position: currentTimeRef.current });
      if (gatewayRecoveryRef.current) clearTimeout(gatewayRecoveryRef.current.timer);
      gatewayRecoveryRef.current = null;
      handlePlaybackError(error);
    },
    [handlePlaybackError, videoId],
  );

  useEffect(() => {
    if (skip || !streamUrl || streamTransport !== "gateway") return;
    return observeFailedItems(({ uri, ...error }) => onItemFailed(uri, { error, uri } as OnVideoErrorData));
  }, [skip, streamUrl, streamTransport, onItemFailed]);

  const onError = useCallback(
    async (error: OnVideoErrorData) => {
      if (!isMountedRef.current) return;
      const failedUri = (error as OnVideoErrorData & { uri?: string }).uri;
      const source = streamUrlRef.current;
      if (failedUri && playerSourceUrl(failedUri) !== source) return;
      if (source && failedItemRef.current === source) return;
      const token = localRemuxTokenRef.current;
      if (transportRef.current !== "gateway" || !token || isLiveRef.current || playsFromDisk(videoId)) {
        handlePlaybackError(error);
        return;
      }
      if (source && currentModeRef.current === "localRemux") {
        const generation = streamGenerationRef.current;
        const pausedAtError = autoPlayTriggeredRef.current ? viewerPaused() : null;
        const status = hasFailedItem(source);
        const failed = status && (await status);
        if (!isMountedRef.current || streamUrlRef.current !== source || generation !== streamGenerationRef.current || localRemuxTokenRef.current !== token || failedItemRef.current === source) return;
        if (failed) {
          resumePausedRef.current ??= pausedAtError;
          onItemFailed(source, error);
          return;
        }
      }
      if (classifyPlaybackError(error.error) !== PlaybackErrorType.STALLED) {
        handlePlaybackError(error);
        return;
      }
      if (gatewayRecoveryRef.current) return;
      const attempt = requestIdRef.current;
      const recoveryStartedAt = Date.now();
      const ownsRecovery = () => isMountedRef.current && requestIdRef.current === attempt && localRemuxTokenRef.current === token && gatewayRecoveryRef.current?.token === token;
      const recoverItem = () => {
        if (!ownsRecovery()) return;
        const recovery = gatewayRecoveryRef.current;
        if (recovery) clearTimeout(recovery.timer);
        gatewayRecoveryRef.current = null;
        handlePlaybackError(error);
      };
      // On a link that is no reason to ask the server a restart only starts the read over: a stall the engine is still reading through is waited out.
      const linkHeld = videoDetails != null && currentModeRef.current === "localRemux" && !linkRungsAllowed(videoDetails);
      let bytesSeen = -1;
      const waitOrRecover = () => {
        if (!ownsRecovery()) return;
        if (!linkHeld) {
          recoverItem();
          return;
        }
        void engineProgress(token)
          .then((progress) => {
            if (!ownsRecovery() || !gatewayRecoveryRef.current) return;
            if (!engineStillReading(progress, bytesSeen)) {
              recoverItem();
              return;
            }
            bytesSeen = progress.bytesRead;
            gatewayRecoveryRef.current.timer = setTimeout(waitOrRecover, ENGINE_SEGMENT_DEADLINE_MS);
          })
          .catch(recoverItem);
      };
      gatewayRecoveryRef.current = { token, attempt, position: currentTimeRef.current, timer: setTimeout(waitOrRecover, ENGINE_SEGMENT_DEADLINE_MS) };
      void engineProgress(token)
        .then((progress) => {
          if (!ownsRecovery()) return;
          if (progress?.alive) bytesSeen = progress.bytesRead;
          if (progress?.sourceState === "unavailable" && progress.hasPlayableSupplier) {
            currentModeRef.current = "transcode";
            hasTriedTranscodingRef.current = true;
            setHasTriedTranscoding(true);
            dispatch({ type: "PROCESSING_CHANGED", mode: "transcode" });
          }
          const engineKeptUp = currentModeRef.current === "localRemux" && engineProvenRef.current && !onTierLaneRef.current && progress?.hasSdrVariant === false;
          const openTimedOut = errorIdOf(error.error, "") === PLAYBACK_ERROR_IDS.OPEN_TIMEOUT;
          if (!progress?.alive || (!progress.recovering && (!progress.hasPlayableSupplier || (openTimedOut && engineKeptUp)))) {
            recoverItem();
          } else if (progress.recovering && progress.sourceRetryAfterSeconds && gatewayRecoveryRef.current) {
            clearTimeout(gatewayRecoveryRef.current.timer);
            const grace = Math.min(ENGINE_PREFLIGHT_CAP_MS, ENGINE_SEGMENT_DEADLINE_MS + progress.sourceRetryAfterSeconds * 1000);
            gatewayRecoveryRef.current.timer = setTimeout(waitOrRecover, Math.max(0, grace - (Date.now() - recoveryStartedAt)));
          }
        })
        .catch(recoverItem);
    },
    [handlePlaybackError, videoId, videoDetails, onItemFailed, viewerPaused],
  );

  useEffect(() => {
    playerErrorRef.current = onError;
  }, [onError]);

  // Callback: Audio tracks discovered from HLS manifest
  const onAudioTracks = useCallback(
    (data: { audioTracks: AudioTrack[] }) => {
      if (!isMountedRef.current) return;

      const selected = data.audioTracks.find((track) => track.selected);
      if (selected?.language) reportedAudioLanguageRef.current = selected.language;
      const signature = `${data.audioTracks.length}:${selected?.index ?? -1}`;
      if (signature !== lastLoggedAudioTracksRef.current) {
        lastLoggedAudioTracksRef.current = signature;
        // The count AVPlayer actually offers, so a drill can see a variant switch drop a track.
        probeEmit("tracks", {
          audio: data.audioTracks.length,
          selected: selected?.index ?? -1,
          identities: data.audioTracks.map(({ index, title, language }) => ({ index, title, language })),
        });
        logger.debug("Audio tracks", { service: "useVideoPlayback", count: data.audioTracks.length, selected: selected?.index });
      }

      const freshManifest = isFreshManifestReport(data.audioTracks.length, audioReportGenerationRef.current, streamGenerationRef.current);
      if (data.audioTracks.length > 0) audioReportGenerationRef.current = streamGenerationRef.current;
      const plan = planAudioReport({
        tracks: data.audioTracks,
        mapping: audioTrackMappingRef.current,
        viewerPickedStreamIndex: viewerPickedAudioRef.current,
        lastSelectedIndex: selectedAudioTrackIndexRef.current,
        freshManifest,
        stablePlayback: hasStablePlaybackRef.current,
        // Both seamless lanes serve every track as a rendition, so AVPlayer has already switched.
        seamless: isUsingMultiAudioRef.current || transportRef.current === "gateway",
        preferredLanguage: isLiveRef.current ? null : getAudioPreferenceSync(),
      });

      if (plan.reapplyPosition !== null) {
        // Cast as for selectedTextTrack below: the lib's `type` is a string enum the tests cannot import.
        setSelectedAudioTrack({ type: "index", value: String(plan.reapplyPosition) } as SelectedTrack);
      }
      if (plan.unmapped) {
        logger.warn("Could not map audio track index to a Jellyfin stream index", {
          service: "useVideoPlayback",
          trackIndex: selected?.index,
          mappingSize: audioTrackMappingRef.current.length,
        });
      }
      if (plan.recordStreamIndex !== null) {
        // AVPlayer already swapped renditions; record the stream so server reports and any
        // later engine rebuild carry the track that is actually playing.
        audioStreamIndexForReportingRef.current = plan.recordStreamIndex;
        viewerPickedAudioRef.current = plan.recordStreamIndex;
        logger.info("Audio track switched seamlessly", { service: "useVideoPlayback", jellyfinStreamIndex: plan.recordStreamIndex });
      }
      if (plan.setLastSelectedIndex !== null) selectedAudioTrackIndexRef.current = plan.setLastSelectedIndex;
      if (plan.viewerChosePosition !== null && !isLiveRef.current && !isAudioOnly(videoDetails)) {
        const position = plan.viewerChosePosition;
        // A restart opens a new stream that sets the prop itself; here AVPlayer has already switched.
        if (plan.restartStreamIndex === null) setSelectedAudioTrack({ type: "index", value: String(position) } as SelectedTrack);
        const streams = videoDetails ? getAudioTracks(videoDetails) : [];
        const chosen = chosenAudioLanguage({ position, mapping: audioTrackMappingRef.current, streams, reported: data.audioTracks });
        // Jellyfin's spelling of it, the one its settings and every other client expect.
        const jellyfinLanguages = streams.map((stream) => stream.Language);
        const language = chosen && (reportedSpelling(chosen, jellyfinLanguages) ?? chosen);
        if (language && audioLanguageToStore(language) && audioLanguageToStore(language) !== getAudioPreferenceSync()) {
          logger.info("🎵 Remembering the viewer's audio language", { service: "useVideoPlayback", language });
          saveAudioPreference(language);
        }
      }
      if (plan.restartStreamIndex !== null) {
        logger.info("Audio track changed by the viewer, restarting", { service: "useVideoPlayback", jellyfinStreamIndex: plan.restartStreamIndex });
        handleAudioTrackSwitch(plan.restartStreamIndex);
      }
    },
    [handleAudioTrackSwitch, videoDetails],
  );

  // Callback: Text tracks (subtitles) discovered
  // Identity changes only when the applied preference does, which is once per
  // item. Cast because the lib types `type` as SelectedTrackType, a string ENUM
  // a plain literal cannot satisfy, and importing the enum for real would break
  // every hook test: jest.setup.js replaces react-native-video with a bare
  // forwardRef that has no named exports. The member values are these strings.
  const selectedTextTrack = useMemo(() => selectedSubtitleTrack ?? (selectedTextTrackFor(appliedSubtitlePreference) as SelectedTrack), [appliedSubtitlePreference, selectedSubtitleTrack]);

  // When a report last said nothing is selected; a live subtitle request older than that is stale.
  const lastSubtitleDeselectAtRef = useRef(0);
  // Until when the text track is being turned off and on for a timing change: those reports are not choices.
  const subtitleRefreshUntilRef = useRef(0);
  const subtitleRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Moves the cues of a text track in the running engine session, then turns the track off and on so
   * the player asks for its cues again: measured on the host player, that re-ask follows the off and
   * on and not a seek in place (SubtitleRefetchTests). Nothing restarts.
   */
  const applySubtitleTimeOffset = useCallback((streamIndex: number, offsetMs: number) => {
    const token = localRemuxTokenRef.current;
    if (!token || transportRef.current !== "gateway") return;
    void setSubtitleTimeOffset(token, streamIndex, offsetMs).then((applied) => {
      if (!applied || !isMountedRef.current || localRemuxTokenRef.current !== token) return;
      const selected = reportedTextTracksRef.current.find((track) => track.selected === true);
      if (!selected) return;
      if (subtitleRefreshTimerRef.current) clearTimeout(subtitleRefreshTimerRef.current);
      subtitleRefreshUntilRef.current = Date.now() + 4000;
      setSelectedSubtitleTrack({ type: "disabled" } as SelectedTrack);
      subtitleRefreshTimerRef.current = setTimeout(() => {
        subtitleRefreshTimerRef.current = null;
        if (!isMountedRef.current || localRemuxTokenRef.current !== token) return;
        setSelectedSubtitleTrack({ type: "index", value: String(selected.index) } as SelectedTrack);
      }, 500);
    });
  }, []);
  const alignSubtitleTiming = useCallback((streamIndex: number, attempt: number): Promise<SubtitleAlignment> => {
    const token = localRemuxTokenRef.current;
    if (!token || transportRef.current !== "gateway") return Promise.resolve({ ok: false, reason: "noSession" });
    return engineAlignSubtitleTiming(token, streamIndex, attempt);
  }, []);
  // The subtitle rendition AVPlayer last asked the engine for; breaks a tie between same-language twins.
  const lastSubtitleRequestRef = useRef<number | null>(null);

  /**
   * Banks what the viewer settled on: the held prop for this item when `holdProp`, and the
   * account's preference. Runs when the settle timer fires, or at once when the item ends first.
   */
  const settleSubtitleChoice = useCallback(
    (holdProp: boolean) => {
      const settled = lastObservedSubtitleRef.current;
      if (!settled) return;

      if (holdProp) {
        // Held for the rest of the item: RNV re-applies this prop on foreground, and the item-start language would undo the pick.
        const ordinal = lastObservedOrdinalRef.current;
        const held = settled.kind === "off" ? ({ type: "disabled" } as SelectedTrack) : ordinal === null ? null : ({ type: "index", value: String(ordinal) } as SelectedTrack);
        if (held) setSelectedSubtitleTrack((current) => (current?.type === held.type && current?.value === held.value ? current : held));
      }

      const previous = getSubtitlePreferenceSync();

      if (classifyObservedChoice({ settled, autoApplied: autoAppliedDefaultRef.current }) === "echoOfDefault") {
        logger.debug("📝 Subtitles: not storing the file's own default", { service: "useVideoPlayback", preference: autoAppliedDefaultRef.current });
        return;
      }
      autoAppliedDefaultRef.current = null;

      const updated = nextPreference({ observed: settled, previous, viewerDriven: true, trustworthy: true });
      if (!updated) {
        // Silence here is what made this impossible to diagnose from a device
        // log: the capture was running and deciding nothing, which reads exactly
        // like the capture never running.
        logger.debug("📝 Subtitles: nothing to remember", {
          service: "useVideoPlayback",
          observed: settled.kind === "language" ? settled.tag : settled.kind,
          stored: previous.kind === "language" ? previous.tag : previous.kind,
        });
        return;
      }

      logger.info("📝 Subtitles: remembering the viewer's choice", {
        service: "useVideoPlayback",
        preference: updated.kind === "language" ? updated.tag : updated.kind,
      });
      // The account's settings only; the prop is held by ordinal above. Jellyfin's spelling is stored.
      const jellyfinTags = (videoDetails?.MediaStreams ?? []).filter((stream) => stream.Type === "Subtitle").map((stream) => stream.Language || "");
      void saveSubtitlePreference(updated.kind === "language" ? { kind: "language", tag: reportedSpelling(updated.tag, jellyfinTags) ?? updated.tag } : updated);
    },
    [videoDetails],
  );
  const settleSubtitleChoiceRef = useRef(settleSubtitleChoice);
  useEffect(() => {
    settleSubtitleChoiceRef.current = settleSubtitleChoice;
  }, [settleSubtitleChoice]);

  /**
   * Records a selection the player reported, or an image rendition it asked the engine for, and once playback
   * is stable and it moved, settles it into the held prop and the account's preference. `rendition` undefined
   * leaves the viewer's stream alone; `repeatExtends` lets an unchanged re-report restart a pending settle.
   */
  const weighSubtitleChoice = useCallback(
    (observed: ObservedSubtitle, ordinal: number | null, rendition: number | null | undefined, repeatExtends: boolean) => {
      lastObservedSubtitleRef.current = observed;
      lastObservedOrdinalRef.current = ordinal;
      const observedKey = `${observed.kind === "language" ? observed.tag : "off"}:${lastObservedOrdinalRef.current ?? "-"}`;
      const selectionMoved = observedKey !== lastObservedKeyRef.current;
      lastObservedKeyRef.current = observedKey;

      // Starting an item moves the selection by itself: the preference is applied,
      // the auto-seek re-resolves the legible group, the engine restarts its
      // pipeline. A viewer cannot reach the picker before playback is stable, so
      // anything earlier is the player talking to itself.
      if (!hasStablePlaybackRef.current) return;
      if (rendition !== undefined && !isLiveRef.current) {
        if (observed.kind === "off") viewerSubtitleStreamRef.current = null;
        else if (rendition !== null) viewerSubtitleStreamRef.current = rendition;
      }
      // Variant switches and track reloads re-report an unchanged selection; only a move is a choice to weigh.
      if (!selectionMoved && (!repeatExtends || !subtitleCaptureTimerRef.current)) return;

      // And let it settle. Each report restarts the timer, so a burst only ever
      // persists what it lands on. Device log 2026-08-13: a track was reported
      // selected at 19:51:59.415 and deselected at .432 with nobody touching the
      // remote; storing at once would have recorded "off".
      if (subtitleCaptureTimerRef.current) clearTimeout(subtitleCaptureTimerRef.current);
      const attempt = requestIdRef.current;
      const generation = streamGenerationRef.current;
      subtitleCaptureTimerRef.current = setTimeout(() => {
        subtitleCaptureTimerRef.current = null;
        if (!isMountedRef.current || requestIdRef.current !== attempt || streamGenerationRef.current !== generation) return;
        settleSubtitleChoice(true);
      }, SUBTITLE_CAPTURE_SETTLE_MS);
    },
    [settleSubtitleChoice],
  );

  const onTextTracks = useCallback(
    (data: { textTracks: TextTrack[] }) => {
      if (!isMountedRef.current) return;

      // RNV's handleTracksChange discards its AVPlayerItem and re-reads _player in
      // an unordered Task, so a report can describe the previous item. Direct play
      // has no manifest, so a file with no subtitle stream cannot have a legible
      // track: that payload is stale. Not applied to the server lane, where
      // Jellyfin's undeclared CLOSED-CAPTIONS makes AVKit draw a real phantom.
      if (currentModeRef.current === "direct" && !itemHasSubtitleStreamsRef.current && data.textTracks.length > 0) {
        return;
      }

      // An image rendition carries no cues, so the viewer's pick is the only signal for which
      // bitmaps to draw. Resolved on the engine's lane alone: the server's legible group is
      // Jellyfin's, so the counts legitimately differ and there are no bitmaps to draw anyway.
      const onEngineLane = transportRef.current === "gateway";
      const renditions = onEngineLane ? subtitleRenditionsRef.current : [];
      const freshManifest = isFreshManifestReport(data.textTracks.length, subtitleReportGenerationRef.current, streamGenerationRef.current);
      if (data.textTracks.length > 0) subtitleReportGenerationRef.current = streamGenerationRef.current;
      let chosen: (typeof renditions)[number] | null = null;
      if (freshManifest && viewerSubtitleStreamRef.current !== undefined) {
        const selection = subtitleSelectionForReport(viewerSubtitleStreamRef.current, renditions, data.textTracks);
        if (selection) setSelectedSubtitleTrack(selection as SelectedTrack);
        if (selection?.type === "index") chosen = renditions.find((rendition) => rendition.index === viewerSubtitleStreamRef.current) ?? null;
      }
      // A repackaged download carries each bitmap track as an empty tx3g track, so the player
      // lists and reports it like any other; the manifest says which source stream that
      // position was, and the overlay draws the sets decoded beside the file.
      const heldOrdinal = onEngineLane ? null : (data.textTracks.find((track) => track.selected === true)?.index ?? null);
      const pick = onEngineLane
        ? resolveSubtitlePick(renditions, data.textTracks, lastSubtitleRequestRef.current)
        : {
            imageStreamIndex: heldOrdinal === null ? null : heldImageSubtitleForOrdinal(videoId, heldOrdinal),
            rendition: null,
            ordinal: heldOrdinal,
          };
      setActiveImageSubtitleStream((current) => (current === pick.imageStreamIndex ? current : pick.imageStreamIndex));
      // The legible track on, as a rendition of ours (engine lane only), for the route's timing controls:
      // the one this report says is selected, else the one just selected here from the viewer's choice.
      // While the track is being turned off and on for a timing change, the off report keeps the last one.
      const on = pick.rendition ?? chosen;
      const active = on && !on.isImage ? { index: on.index, name: on.name, language: on.language } : null;
      const refreshing = Date.now() < subtitleRefreshUntilRef.current;
      setTextTrackReport((previous) => ({ url: streamUrlRef.current, active: refreshing && !active ? previous.active : active }));
      // Deselecting does change the item's tracks (measured), so this report is the deselect.
      if (onEngineLane && !data.textTracks.some((track) => track.selected === true)) lastSubtitleDeselectAtRef.current = Date.now();

      // Deduplicate on the SELECTION, not just the count. The count alone never
      // changes once the tracks load, so a selection made in AVKit's own picker
      // was invisible here.
      const trackSignature = `${data.textTracks.length}:${pick.ordinal ?? "none"}:${pick.reason ?? ""}`;
      if (trackSignature !== lastLoggedTextTracksRef.current) {
        lastLoggedTextTracksRef.current = trackSignature;
        const selected = data.textTracks.find((track) => track.selected);
        probeEmit("textTracks", {
          subtitles: data.textTracks.length,
          selected: selected?.index ?? -1,
          identities: data.textTracks.map(({ index, title, language }) => ({ index, title, language })),
        });
        const detail = {
          service: "useVideoPlayback",
          count: data.textTracks.length,
          published: renditions.length,
          selected: selected ? { index: selected.index, title: selected.title, language: selected.language } : null,
          imageStreamIndex: pick.imageStreamIndex,
          // AVFoundation preserving master playlist order in its legible group is
          // undocumented, and the ordinal mapping rests on it. Logging the label
          // we published against the one AVKit reports is what confirms it on a
          // real device: a mismatch means the order is not preserved and identity
          // has to come from the rendition URI the engine is asked for instead.
          resolved: pick.rendition ? { ordinal: pick.ordinal, streamIndex: pick.rendition.index, published: pick.rendition.name, reported: selected?.title } : null,
          tracks: data.textTracks.map((track) => ({ index: track.index, title: track.title, selected: track.selected === true })),
        };
        // A refusal is not a debug detail: the viewer asked for subtitles and is
        // getting none, and the reason is the only thing that says why.
        if (pick.reason) logger.warn(`📝 Subtitles: refusing to draw, ${pick.reason}`, detail);
        else logger.debug("📝 Subtitles", detail);
      }

      // Languages this item actually offers, for the effect that selects a track, it has
      // no report of its own to read. ABOVE the refusal bail: a pick that cannot be
      // resolved to an image stream says nothing about which languages exist, and
      // recording them under it left that effect permanently blind on a refusal.
      const languages = data.textTracks.map((track) => track.language || "und");
      reportedTextTracksRef.current = data.textTracks;
      setTextTrackLanguages((current) => (current.length === languages.length && current.every((tag, at) => tag === languages[at]) ? current : languages));

      // Remember what the viewer settled on, so the next item opens the same way.
      // AVKit owns the picker, so this report is the only signal there is.
      //
      // A refused pick could not be read at all, and a report with no signal in it
      // (no tracks, or nothing selected because nothing matched) says nothing
      // either way. observedFromReport draws that line.
      if (pick.reason) return;
      // The off and on of a timing change is not the viewer choosing.
      if (refreshing) return;

      // Selected, but none of ours: one of AVFoundation's phantom options (see resolveSubtitlePick).
      // Storing its language turns subtitles OFF on every later item, since nothing there matches it.
      if (onEngineLane && pick.rendition === null && data.textTracks.some((track) => track.selected === true)) return;

      const observed = observedFromReport({
        tracks: data.textTracks,
        applied: appliedSubtitlePreferenceRef.current,
        // The engine's rendition carries Jellyfin's language, which beats whatever
        // AVFoundation inferred for the same track.
        renditionLanguage: pick.rendition?.language,
      });
      if (!observed) return;
      const selectedNow = data.textTracks.filter((track) => track.selected === true);
      weighSubtitleChoice(observed, selectedNow.length === 1 ? selectedNow[0].index : null, freshManifest ? undefined : (pick.rendition?.index ?? null), true);
      // videoId: a held file's bitmap tracks are looked up per item, and a queue advance
      // reuses this callback.
    },
    [videoId, weighSubtitleChoice],
  );

  // The VOD request path below holds no render scope; it reaches the capture through this.
  const weighSubtitleChoiceRef = useRef(weighSubtitleChoice);
  useEffect(() => {
    weighSubtitleChoiceRef.current = weighSubtitleChoice;
  }, [weighSubtitleChoice]);

  // Live: selecting a rendition changes no track, so no report above fires for it (measured). AVPlayer
  // asks the engine for a rendition's playlist only while it is selected, so that request is the pick.
  useEffect(() => {
    const token = streamUrl ? localRemuxToken(streamUrl) : null;
    if (!token || !isLiveRef.current || currentModeRef.current !== "localRemux") return;
    return subscribeSubtitleRequests(token, ({ streamIndex, requestedAt }) => {
      if (!isMountedRef.current || localRemuxTokenRef.current !== token || requestedAt <= lastSubtitleDeselectAtRef.current) return;
      if (!subtitleRenditionsRef.current.some((rendition) => rendition.index === streamIndex && rendition.isImage)) return;
      setActiveImageSubtitleStream((current) => (current === streamIndex ? current : streamIndex));
    });
  }, [streamUrl]);

  // VOD: picking an image rendition changes no track, so no report follows it (probed); its request is
  // the pick. A report can also land before the request that settles its tie, so this re-reads it.
  useEffect(() => {
    lastSubtitleRequestRef.current = null;
    const token = streamUrl ? localRemuxToken(streamUrl) : null;
    if (!token || isLiveRef.current || transportRef.current !== "gateway") return;
    return subscribeSubtitleRequests(token, ({ streamIndex, requestedAt }) => {
      if (!isMountedRef.current || localRemuxTokenRef.current !== token) return;
      lastSubtitleRequestRef.current = streamIndex;
      const image = requestedAt > lastSubtitleDeselectAtRef.current ? subtitleRenditionsRef.current.find((rendition) => rendition.index === streamIndex && rendition.isImage) : undefined;
      if (image) {
        setActiveImageSubtitleStream((current) => (current === streamIndex ? current : streamIndex));
        // No report follows the pick, so it is weighed as the report it stands for; repeat segment requests do not move it.
        const position = subtitleSelectionForReport(streamIndex, subtitleRenditionsRef.current, reportedTextTracksRef.current);
        const ordinal = position?.type === "index" ? Number(position.value) : null;
        const reportedLanguage = reportedTextTracksRef.current.find((track) => track.index === ordinal)?.language;
        weighSubtitleChoiceRef.current({ kind: "language", tag: image.language || reportedLanguage || "und" }, ordinal, streamIndex, false);
        return;
      }
      const reported = reportedTextTracksRef.current;
      if (reported.filter((track) => track.selected === true).length < 2) return;
      const pick = resolveSubtitlePick(subtitleRenditionsRef.current, reported, streamIndex);
      setActiveImageSubtitleStream((current) => (current === pick.imageStreamIndex ? current : pick.imageStreamIndex));
    });
  }, [streamUrl]);

  /**
   * Setup and cleanup on mount/unmount
   */
  useEffect(() => {
    // The ref object itself never changes; captured so the cleanup reads it without the lint's DOM-node caveat.
    const throughputWatch = throughputRef.current;
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      requestIdRef.current += 1;
      if (gatewayRecoveryRef.current) clearTimeout(gatewayRecoveryRef.current.timer);
      gatewayRecoveryRef.current = null;

      // Clear timers
      if (autoPlayTimerRef.current) {
        clearTimeout(autoPlayTimerRef.current);
        autoPlayTimerRef.current = null;
      }
      if (stablePlaybackTimerRef.current) {
        clearTimeout(stablePlaybackTimerRef.current);
        stablePlaybackTimerRef.current = null;
      }
      if (seekTimerRef.current) {
        clearTimeout(seekTimerRef.current);
        seekTimerRef.current = null;
      }
      // A choice still settling when the item ends is banked now, so the next item opens on it.
      if (subtitleCaptureTimerRef.current) {
        clearTimeout(subtitleCaptureTimerRef.current);
        subtitleCaptureTimerRef.current = null;
        settleSubtitleChoiceRef.current(false);
      }
      // Stop playback on unmount
      setPaused(true);

      // Tear down THIS player's remux session so its pipeline thread and cached
      // segments don't outlive the screen. The token is per-instance: during a
      // screen transition two players are briefly mounted at once, and passing
      // anything shared here would stop the incoming player's session instead.
      // A live channel left mid-surf stays hot in the ring, so flipping back to it is instant.
      const retained = liveChannel.release(isLiveRef.current && hasStablePlaybackRef.current);
      if (!retained) stopLocalRemux(localRemuxTokenRef.current);
      localRemuxTokenRef.current = null;
      dropThroughputWatch(throughputWatch);
      isLiveRef.current = false;
      liveChannelRef.current = null;
      resetPlaybackStages();
      stopFrameProvider(frameProviderTokenRef.current);
      frameProviderTokenRef.current = null;
      stopFrameProvider(iframeProviderTokenRef.current);
      iframeProviderTokenRef.current = null;
      stopPlaylistShim(playlistShimTokenRef.current);
      playlistShimTokenRef.current = null;
      if (stallWatchRef.current != null) {
        clearTimeout(stallWatchRef.current.timer);
        stallWatchRef.current = null;
      }
    };
  }, [videoId, liveChannel]);

  /**
   * tvOS chapter pictures the server has none of: the engine lane serves them from its own session
   * directory, every other lane needs a provider over the original file. A grab decodes from the
   * source, so it waits for the player's own PLAYING edge, and on a session with a ladder for a
   * link measured to carry the copy with room: a listed ladder alone says nothing about the link.
   */
  useEffect(() => {
    if (chapterFrameBaseUrl !== null || !Platform.isTV || state.type !== "PLAYING") return;
    if (transportRef.current === "server") return;
    const laddered = transportRef.current === "gateway" && tierDeclaredFor(localRemuxTokenRef.current);
    if (laddered && !linkAffordsFrames && !playsFromDisk(videoId)) return;
    if ((videoDetails?.Chapters ?? []).filter((chapter) => !chapter.ImageTag).length < 2) return;
    if (transportRef.current === "gateway") {
      setChapterFrameBaseUrl(sessionBaseUrl(streamUrl));
      return;
    }
    let cancelled = false;
    const details = videoDetails;
    void (async () => {
      if (!details) return;
      const base = await startFrameProvider(getVideoStreamUrl(videoId, details), videoId);
      if (cancelled || !isMountedRef.current) {
        // Stale since the await: this run's provider goes, never one a live run holds.
        void stopFrameProvider(localRemuxToken(base));
        return;
      }
      void stopFrameProvider(frameProviderTokenRef.current);
      frameProviderTokenRef.current = localRemuxToken(base);
      setChapterFrameBaseUrl(base);
    })();
    return () => {
      cancelled = true;
    };
  }, [chapterFrameBaseUrl, linkAffordsFrames, state.type, streamUrl, videoDetails, videoId]);

  // A new stream on the engine lane is a new session directory; a provider's base outlives the stream.
  useEffect(() => {
    if (frameProviderTokenRef.current === null) setChapterFrameBaseUrl(null);
  }, [streamUrl]);

  /**
   * Reset state when video ID changes
   */
  const resetHasRunRef = useRef(false);
  useEffect(() => {
    // Mount writes every ref and state below the value it already holds, so the only thing
    // the first run produces is a RETRY dispatch onto the IDLE it is already in: two state
    // transitions logged before anything plays. Skipped, since PlayerHost mounts this hook
    // once for the life of the app and every later run is a real item change.
    if (!resetHasRunRef.current) {
      resetHasRunRef.current = true;
      return;
    }
    // Increment request ID to invalidate any in-flight async operations
    requestIdRef.current += 1;

    // Clear any pending timers
    if (autoPlayTimerRef.current) {
      clearTimeout(autoPlayTimerRef.current);
      autoPlayTimerRef.current = null;
    }
    if (stablePlaybackTimerRef.current) {
      clearTimeout(stablePlaybackTimerRef.current);
      stablePlaybackTimerRef.current = null;
    }
    if (seekTimerRef.current) {
      clearTimeout(seekTimerRef.current);
      seekTimerRef.current = null;
    }

    dispatch({ type: "RETRY" });
    // Queue advance (videoId swap without remount) must wipe the old item's
    // state in the same commit, or the new video's first render leaks the
    // previous stream URL and details. Deliberate synchronous cascade.

    setVideoDetails(null);
    setStreamUrl(null);
    hasTriedTranscodingRef.current = false;
    setHasTriedTranscoding(false);
    setHasTriedCredentialRefresh(false);
    setHasTriedSeekRecovery(false);
    hasTriedRemuxRestartRef.current = false;
    copyRebuiltRef.current = false;
    liveStarvedLoggedRef.current = false;
    liveRebufferedRef.current = false;
    setLiveEnded(false);
    liveChannel.reset();
    dropThroughputWatch(throughputRef.current);
    // One hand-over per item, like the transcode latch above it.
    throughputRef.current.handedOver = false;
    stallFallbackRef.current = false;
    retryAttemptRef.current = 0;
    retryWindowStartRef.current = null;
    gatewayRetriedRef.current = false;
    retryProgressStartRef.current = null;
    lastTickRef.current = null;
    resumePausedRef.current = null;
    linkCapRef.current = 0;
    pinnedCapRef.current = null;
    capFloorRef.current = 0;
    copyFloorRef.current = 0;
    lastLinkBpsRef.current = 0;
    bufferReportRef.current = { at: 0, sinceSeek: true };
    setForwardBufferSeconds(null);
    onTierLaneRef.current = false;
    copyOnlyRef.current = false;
    stopFrameProvider(frameProviderTokenRef.current);
    frameProviderTokenRef.current = null;
    stopFrameProvider(iframeProviderTokenRef.current);
    iframeProviderTokenRef.current = null;
    setChapterFrameBaseUrl(null);
    setLinkAffordsFrames(false);
    setVideoMaxBitRate(null);
    setHasStablePlayback(false);
    hasStablePlaybackRef.current = false;
    // onProgress dispatches PLAYER_PLAYING on the EDGE of this ref, so a stale
    // true from the previous item means the edge never comes: no PLAYER_PLAYING,
    // no stable-playback timer, and the loading spinner sits over audio that is
    // already playing. It used to reset itself because leaving /player unmounted
    // this hook; PlayerHost keeps it mounted for the life of the app so PiP can
    // outlive the route, which makes resetting it here the only thing that does.
    isPlayingRef.current = false;
    autoPlayTriggeredRef.current = false;
    nativePausedRef.current = false;
    // The reporter reads this as its live position source, without the reset a queue
    // advance would stamp the new video's first reports with the previous video's clock.
    currentTimeRef.current = 0;
    currentModeRef.current = "direct";
    transportRef.current = "direct";
    seekToPositionAfterLoadRef.current = null;
    pendingSeekTargetRef.current = null;
    openSkipPendingRef.current = true;
    mediaSourceIdRef.current = null; // PlaySessionId rotates in the CREATING_STREAM effect
    wasPlayedAtStartRef.current = null; // re-captured on the new video's first metadata fetch
    selectedAudioTrackIndexRef.current = null;
    viewerPickedAudioRef.current = null;
    viewerSubtitleStreamRef.current = undefined;
    setSelectedSubtitleTrack(null);
    setSelectedAudioTrack(undefined);
    audioStreamIndexForReportingRef.current = null;
    reportedAudioLanguageRef.current = undefined;
    burnInSubtitleIndexRef.current = null;
    audioTrackMappingRef.current = [];
    isUsingMultiAudioRef.current = false;
    // Per item, like the transcode latch beside it: the next video gets its own
    // three rungs, and a queue advance must not start already spent.
    directPlayFailedRef.current = false;
    heldEngineSpentRef.current = false;
    // A new item's selection reports describe automatic selection, not a choice, so the capture starts over.
    lastObservedSubtitleRef.current = null;
    lastObservedOrdinalRef.current = null;
    lastObservedKeyRef.current = null;
    // Every item opens UNSET, and the stored choice is applied later, once the
    // item has reported its tracks. Applying it here instead looked right and
    // silently did nothing: RCTVideo.setSelectedTextTrack bails on `_source`
    // being nil, and RCTPlayerOperations bails again when the asset has no
    // legible group parsed yet, both without a word. Starting unset is also what
    // guarantees the prop CHANGES when the choice is applied; re-sending a value
    // the prop already holds would not reach the lib at all.
    subtitlesAppliedForItemRef.current = false;
    autoAppliedDefaultRef.current = null;
    appliedSubtitlePreferenceRef.current = SUBTITLES_UNSET;
    setTextTrackLanguages([]);
    setAppliedSubtitlePreference(SUBTITLES_UNSET);
  }, [videoId, liveChannel]);

  /**
   * Waits for stable playback on purpose: AVFoundation wipes the legible selection ~0.4s in,
   * so anything applied earlier is thrown away. The rules are in videoPlayback/subtitleSession.
   */
  useEffect(() => {
    if (!hasStablePlayback || subtitlesAppliedForItemRef.current) return;
    // Nothing reported means no legible group to select in. This effect re-runs when the
    // report lands, which is why the languages are state.
    if (textTrackLanguages.length === 0) return;
    subtitlesAppliedForItemRef.current = true;

    // A live channel's audio tracks come off its stream, so the player's selected track names the language.
    const mappedAudio = isLiveRef.current ? undefined : (videoDetails?.MediaStreams ?? []).find((stream) => stream.Type === "Audio" && stream.Index === audioStreamIndexForReportingRef.current);
    const playingAudio = mappedAudio?.Language ?? reportedAudioLanguageRef.current;
    const plan = planSubtitleApplication({
      stored: getSubtitlePreferenceSync(playingAudio),
      languages: textTrackLanguages,
      defaultRenditionLanguage: subtitleRenditionsRef.current.find((rendition) => rendition.isDefault)?.language,
      forcedLanguage: forcedSubtitleLanguage(
        subtitleRenditionsRef.current,
        playingAudio,
        reportedTextTracksRef.current.some((track) => track.selected === true),
      ),
    });
    if (plan.kind === "leave") {
      logger.debug("📝 Subtitles: leaving automatic selection alone", { service: "useVideoPlayback", reason: plan.reason, available: textTrackLanguages.join(", ") });
      return;
    }
    if (plan.kind === "autoDefault") autoAppliedDefaultRef.current = plan.tag;
    // Settings that landed after the player opened: written before the select the props below trigger.
    // Read without the audio, the preference is the account's standing one.
    if (pinsCaptionsOn(plan, getSubtitlePreferenceSync())) showCaptionsAlways();
    // A language with several renditions is selected by position: the lib's language match takes the first.
    // The player's own pick in that language is held, since a twin of it can be missing from AVKit's Language list.
    const current =
      resolveSubtitlePick(subtitleRenditionsRef.current, reportedTextTracksRef.current, lastSubtitleRequestRef.current).rendition ??
      subtitleRenditionsRef.current.find((rendition) => rendition.index === viewerSubtitleStreamRef.current) ??
      null;
    const stream = transportRef.current !== "gateway" ? null : current && keepsCurrentPick(plan, current) ? current.index : renditionForPlan(plan, subtitleRenditionsRef.current);
    const selection = stream === null ? null : subtitleSelectionForReport(stream, subtitleRenditionsRef.current, reportedTextTracksRef.current);
    if (selection) {
      setSelectedSubtitleTrack(selection as SelectedTrack);
      // The track selected here is the one that is on from now, for the route's timing controls.
      const on = selection.type === "index" ? subtitleRenditionsRef.current.find((rendition) => rendition.index === stream) : undefined;
      setTextTrackReport({ url: streamUrlRef.current, active: on && !on.isImage ? { index: on.index, name: on.name, language: on.language } : null });
    }
    logger.debug("📝 Subtitles: selecting", {
      service: "useVideoPlayback",
      preference: plan.preference.kind === "language" ? plan.preference.tag : plan.preference.kind,
      fromFileDefault: plan.kind === "autoDefault",
    });
    appliedSubtitlePreferenceRef.current = plan.preference;
    setAppliedSubtitlePreference(plan.preference);
  }, [hasStablePlayback, textTrackLanguages, videoDetails, videoId]);

  /**
   * Start metadata fetch when in IDLE or FETCHING_METADATA state
   */
  useEffect(() => {
    // PlayerHost keeps this hook mounted for the life of the app so Picture in
    // Picture can outlive the /player route, and holds it here between sessions.
    // Everything else stays armed: the videoId-keyed effects above still run, so
    // ending a session tears its stream down exactly as unmounting used to.
    if (skip) return;
    if (state.type === "IDLE") {
      dispatch({ type: "FETCH_METADATA" });
    } else if (state.type === "FETCHING_METADATA") {
      // The machine's driver: entering a state triggers its async work, whose
      // completion dispatches the next state. The cascade is the design.

      fetchMetadata();
    }
  }, [skip, state.type, fetchMetadata]);

  /**
   * A session that never reaches the player: the origin (a live transcode on a dead upstream, or
   * an on-device/copy open the link cannot carry) can leave AVPlayer waiting minutes with no error.
   * Bound the open here so it bails to its next lane fast. Live gets a longer deadline; a movie on
   * the copy/direct lane (each of which has a server fallback) gets the shorter one.
   */
  useEffect(() => {
    if (skip || state.type !== "INITIALIZING_PLAYER") return;
    const live = isLiveRef.current;
    // The engine reading the original on a link that is no reason to ask the server: a slow open is waited out,
    // until the engine has shown it keeps up (engineProvenRef), when a player that still does not open is the fault.
    const linkHeld = videoDetails != null && currentModeRef.current === "localRemux" && !playsFromDisk(videoDetails.Id) && !linkRungsAllowed(videoDetails);
    if (!boundsOpen({ live, gateway: transportRef.current === "gateway", mode: currentModeRef.current, linkHeld, engineProven: engineProvenRef.current })) return;
    const attempt = requestIdRef.current;
    const source = streamUrlRef.current;
    const ms = live ? LIVE_START_DEADLINE_MS : VOD_OPEN_DEADLINE_MS;
    let active = true;
    const expire = (ms: number) => {
      if (!active) return;
      if (!isMountedRef.current || requestIdRef.current !== attempt || streamUrlRef.current !== source) return;
      logger.warn(live ? "Live channel did not start in time" : "Player did not open in time, bailing to the next lane", {
        service: "useVideoPlayback",
        lane: currentModeRef.current,
        seconds: ms / 1000,
      });
      playerErrorRef.current?.({ error: { errorString: `playback did not start within ${ms / 1000}s`, errorId: PLAYBACK_ERROR_IDS.OPEN_TIMEOUT } } as OnVideoErrorData);
      active = false;
    };
    const timer = setTimeout(() => expire(ms), ms);
    // Keep the full deadline for a slow origin. Once even the deepest live start buffer is ready
    // and AVPlayer still hasn't loaded the item, let the live controller retry sooner.
    const token = live ? localRemuxTokenRef.current : null;
    const checkMs = 10_000;
    const check = token
      ? setTimeout(async () => {
          const progress = await engineProgress(token);
          if (localRemuxTokenRef.current === token && progress?.alive && !progress.recovering && (progress.bufferedSeconds ?? 0) >= Math.max(...LIVE_START_STEPS)) expire(checkMs);
        }, checkMs)
      : null;
    return () => {
      active = false;
      clearTimeout(timer);
      if (check) clearTimeout(check);
    };
  }, [skip, state.type, streamUrl, videoDetails]);

  // Diagnostics records the ID the error screen shows, retried detours included.
  useEffect(() => {
    if (skip || state.type !== "ERROR" || !state.ref) return;
    probeEmit("errorCode", { code: formatErrorRef(state.ref, ""), willRetry: state.canRetryWithTranscode });
  }, [skip, state]);

  /**
   * Handle retry with transcoding when direct play fails
   */
  useEffect(() => {
    if (skip || state.type !== "ERROR" || !state.canRetryWithTranscode || !isMountedRef.current) return;
    // A drop the live controller reopens keeps this attempt: its next URL binds to it.
    const liveReopen = isLiveRef.current && liveChannel.state === "reopening";
    const attempt = liveReopen ? requestIdRef.current : ++requestIdRef.current;
    if (gatewayRecoveryRef.current) clearTimeout(gatewayRecoveryRef.current.timer);
    gatewayRecoveryRef.current = null;
    if (autoPlayTimerRef.current) clearTimeout(autoPlayTimerRef.current);
    if (seekTimerRef.current) clearTimeout(seekTimerRef.current);
    if (stablePlaybackTimerRef.current) clearTimeout(stablePlaybackTimerRef.current);
    if (resumePausedRef.current === null && autoPlayTriggeredRef.current) resumePausedRef.current = viewerPaused();
    if (!isLiveRef.current && currentTimeRef.current > 0) seekToPositionAfterLoadRef.current = currentTimeRef.current;

    // A failed DIRECT play gets the engine as its next rung, not the server: AVPlayer refusing
    // a file whose codec and container both check out is usually a wrapper fault, which is what
    // the engine fixes. The engine failing in turn lands here as localRemux and reaches the server.
    if (streamUrlRef.current !== null && !(heldEngineSpentRef.current && currentModeRef.current === "localRemux")) {
      if (currentModeRef.current === "direct" && !hasTriedTranscodingRef.current) {
        directPlayFailedRef.current = true;
      } else if (!state.retryGateway) {
        hasTriedTranscodingRef.current = true;
      }
    }
    if (state.retryGateway) gatewayRetriedRef.current = true;
    autoPlayTriggeredRef.current = false;
    isPlayingRef.current = false;
    hasStablePlaybackRef.current = false;
    streamUrlRef.current = null;
    stopLocalRemux(localRemuxTokenRef.current);
    localRemuxTokenRef.current = null;
    dropThroughputWatch(throughputRef.current);

    // Clear streamUrl to unmount Video component during retry
    // This prevents the old URL from firing additional errors
    setStreamUrl(null);
    if (liveReopen) {
      setHasStablePlayback(false);
      return;
    }

    const retry = () => {
      if (isMountedRef.current && requestIdRef.current === attempt) {
        setHasTriedTranscoding(hasTriedTranscodingRef.current);
        setHasStablePlayback(false);
        dispatch({ type: "RETRY_WITH_TRANSCODE" });
      }
    };
    const retryTimer = setTimeout(retry, state.autoRetry ? automaticRetryDelay(retryAttemptRef.current++) : 500);
    if (state.autoRetry) retryWindowStartRef.current ??= Date.now();

    return () => clearTimeout(retryTimer);
  }, [skip, state, viewerPaused, liveChannel]);

  /**
   * Playback control functions
   */
  const play = useCallback(() => {
    setPaused(false);
    reportPauseChange(false);
  }, [reportPauseChange]);

  const pause = useCallback(() => {
    setPaused(true);
    reportPauseChange(true);
  }, [reportPauseChange]);

  const togglePlay = useCallback(() => {
    if (!viewerPaused()) return pause();
    play();
    // After an AVKit pause `paused` is already false, so the prop alone would not change.
    videoRef.current?.resume();
  }, [viewerPaused, play, pause]);

  // Relative seek for remote-driven skips (tvOS audio-only: AVKit's audio presentation
  // exposes no focusable UI, so left/right remote events must seek from JS).
  const seekBy = useCallback((offsetSeconds: number) => {
    const duration = durationRef.current;
    if (duration <= 0) return; // not loaded yet
    const target = Math.max(0, Math.min(duration - 1, currentTimeRef.current + offsetSeconds));
    // Optimistic update so rapid presses accumulate instead of seeking from a stale position
    currentTimeRef.current = target;
    videoRef.current?.seek(target);
  }, []);

  // Absolute seek for the SyncPlay manager. pendingSeekTargetRef mutes the reporter's
  // pre-seek sampling, the same guard the auto-seek path uses.
  const seekTo = useCallback((seconds: number, toleranceMs?: number) => {
    const duration = durationRef.current;
    const target = duration > 0 ? Math.max(0, Math.min(duration - 1, seconds)) : Math.max(0, seconds);
    currentTimeRef.current = target;
    pendingSeekTargetRef.current = target;
    videoRef.current?.seek(target, toleranceMs);
  }, []);

  // With controls={true}, react-native-video's programmatic seek pauses the player
  // internally, mis-latches that pause as user intent (_paused), and re-applies it when
  // the seek completes, permanently stalling playback. onSeek fires after that re-apply
  // in the same native completion (RCTVideo.swift setSeek), so reasserting our intent
  // here always lands last. A seek issued while genuinely paused stays paused.
  const onSeek = useCallback(() => {
    // Seek completed, the player clock is trustworthy again for the reporter.
    pendingSeekTargetRef.current = null;
    // A seek empties AVPlayer's buffer; it is not a drain the engine should step down on.
    bufferReportRef.current = { at: 0, sinceSeek: true };
    syncPlayManager.noteSeekCompleted(currentTimeRef.current);
    if (!viewerPaused()) {
      videoRef.current?.resume();
    }
  }, [viewerPaused]);

  // A viewer touching AVKit's own transport surfaces here; the manager forwards it to
  // the group. Player changes the manager itself caused are marked and ignored.
  const onPlaybackStateChanged = useCallback(
    (event: OnPlaybackStateChangedData) => {
      syncPlayManager.notePlaybackState(event);
      playerPlayingRef.current = event.isPlaying;
      if (event.isPlaying && isLiveRef.current) {
        liveChannel.notePlaying();
        admitUntilPlaying(null);
        noteLiveStart();
      }
      // RNV's programmatic seek pauses the player itself and reports it with isSeeking.
      if (event.isPlaying) nativePausedRef.current = false;
      else if (!event.isSeeking) nativePausedRef.current = true;
      reportPauseChange(!event.isPlaying);
    },
    [reportPauseChange, liveChannel, noteLiveStart],
  );

  const onBandwidthUpdate = useCallback(
    (event: OnBandwidthUpdateData) => {
      if (!isMountedRef.current || Platform.OS !== "ios" || !Number.isFinite(event.bitrate) || event.bitrate <= 0) return;
      probeEmit("access", { indicated: event.bitrate, position: currentTimeRef.current });
      steadyBufferRef.current = forwardBufferFor(event.bitrate);
      if (videoRef.current) reportedBuffers.set(videoRef.current, steadyBufferRef.current);
      logger.info("Variant bitrate", { service: "useVideoPlayback", bps: event.bitrate, stable: hasStablePlaybackRef.current });
      if (hasStablePlaybackRef.current) setForwardBufferSeconds(steadyBufferRef.current);
    },
    [reportedBuffers],
  );

  useEffect(() => {
    if (forwardBufferSeconds !== null) logger.info("Forward buffer", { service: "useVideoPlayback", seconds: forwardBufferSeconds });
  }, [forwardBufferSeconds]);

  const onReadyForDisplay = useCallback(() => {
    if (!isMountedRef.current) return;
    probeEmit("displayReady", { position: currentTimeRef.current });
  }, []);

  useEffect(() => {
    probeEmit("cap", { bps: videoMaxBitRate });
  }, [videoMaxBitRate]);

  const reloadAtPlayhead = useCallback(
    (selectSubtitleStream?: number) => {
      if (!isMountedRef.current || !videoDetails) return;
      // A pick names the viewer's subtitle choice for the rebuilt stream.
      if (selectSubtitleStream !== undefined) viewerSubtitleStreamRef.current = selectSubtitleStream;
      const details = videoDetails;
      const position = currentTimeRef.current;
      const fullRestart = () => {
        probeEmit("engineRestart", { position: Math.round(position), reason: "subtitle list changed" });
        restartAtPlayhead(position);
      };
      const token = localRemuxTokenRef.current;
      // A running VOD engine session takes the new list in place: the session keeps its input, its
      // cushion and its measured link, and only the player item swaps to the fresh master.
      if (!token || transportRef.current !== "gateway" || isLiveRef.current) {
        fullRestart();
        return;
      }
      const attempt = ++requestIdRef.current;
      if (resumePausedRef.current === null && autoPlayTriggeredRef.current) resumePausedRef.current = viewerPaused();
      void updateSessionSubtitles(details, token, position, { serverVideoOnly: currentModeRef.current === "transcode" }).then((url) => {
        if (!isMountedRef.current || requestIdRef.current !== attempt || localRemuxTokenRef.current !== token) return;
        if (!url) {
          fullRestart();
          return;
        }
        subtitleRenditionsRef.current = sessionSubtitleRenditions(details);
        if (autoPlayTimerRef.current) clearTimeout(autoPlayTimerRef.current);
        if (seekTimerRef.current) clearTimeout(seekTimerRef.current);
        if (stablePlaybackTimerRef.current) clearTimeout(stablePlaybackTimerRef.current);
        autoPlayTriggeredRef.current = false;
        isPlayingRef.current = false;
        hasStablePlaybackRef.current = false;
        setHasStablePlayback(false);
        // A held subtitle ordinal names a position in the previous manifest; off still holds.
        setSelectedSubtitleTrack((current) => (current?.type === "index" ? null : current));
        // The fresh master carries the playhead as its start; the new item needs no seek.
        seekToPositionAfterLoadRef.current = null;
        setStartPositionMs(null);
        resetItemBuffer(details, currentModeRef.current, transportRef.current);
        streamGenerationRef.current += 1;
        streamUrlRef.current = url;
        setStreamUrl(url);
        probeEmit("stream", { mode: currentModeRef.current, url });
        dispatch({ type: "STREAM_REPLACED", streamUrl: url });
      });
    },
    [restartAtPlayhead, videoDetails, viewerPaused, resetItemBuffer],
  );

  /**
   * Retry playback from the beginning
   */
  const retry = useCallback(() => {
    requestIdRef.current += 1;
    if (gatewayRecoveryRef.current) clearTimeout(gatewayRecoveryRef.current.timer);
    gatewayRecoveryRef.current = null;
    // Clear any pending timers
    if (autoPlayTimerRef.current) {
      clearTimeout(autoPlayTimerRef.current);
      autoPlayTimerRef.current = null;
    }
    if (stablePlaybackTimerRef.current) {
      clearTimeout(stablePlaybackTimerRef.current);
      stablePlaybackTimerRef.current = null;
    }

    hasTriedTranscodingRef.current = false;
    setHasTriedTranscoding(false);
    setHasTriedSeekRecovery(false);
    hasTriedRemuxRestartRef.current = false;
    copyRebuiltRef.current = false;
    liveStarvedLoggedRef.current = false;
    liveRebufferedRef.current = false;
    setLiveEnded(false);
    liveChannel.reset();
    heldEngineSpentRef.current = false;
    resetPlaybackStages();
    stallFallbackRef.current = false;
    retryAttemptRef.current = 0;
    retryWindowStartRef.current = null;
    gatewayRetriedRef.current = false;
    setHasStablePlayback(false);
    hasStablePlaybackRef.current = false;
    autoPlayTriggeredRef.current = false;
    isPlayingRef.current = false;
    // A terminal error on the gateway lane leaves its session behind the error screen; the
    // retry opens its own, so this one goes the way the auto-retry tears its stream down.
    if (localRemuxTokenRef.current !== null && !isLiveRef.current) {
      streamUrlRef.current = null;
      stopLocalRemux(localRemuxTokenRef.current);
      localRemuxTokenRef.current = null;
      dropThroughputWatch(throughputRef.current);
      setStreamUrl(null);
    }
    dispatch({ type: "RETRY" });
  }, [liveChannel]);
  useEffect(() => {
    retryRef.current = retry;
  }, [retry]);

  /**
   * Compute UI state from state machine
   */
  // Check if current video is audio-only
  const isAudioOnlyFile = videoDetails ? isAudioOnly(videoDetails) : false;

  const isLoading =
    state.type === "FETCHING_METADATA" || state.type === "CREATING_STREAM" || state.type === "INITIALIZING_PLAYER" || state.type === "READY" || (state.type === "ERROR" && state.canRetryWithTranscode);

  const showLoadingOverlay = isLoading;

  /**
   * Video callbacks object for Video component props
   */
  const videoCallbacks = useMemo(() => {
    const generation = streamGenerationRef.current;
    const ownsSource = () => isMountedRef.current && streamUrl !== null && streamUrlRef.current === streamUrl && streamGenerationRef.current === generation;
    return {
      onLoad: (data: OnLoadData) => {
        if (ownsSource()) onLoad(data);
      },
      onProgress: (data: OnProgressData) => {
        if (ownsSource()) onProgress(data);
      },
      onError: (error: OnVideoErrorData) => {
        if (ownsSource()) onError(error);
      },
      onEnd: () => {
        if (ownsSource()) onEnd();
      },
      onSeek: () => {
        if (ownsSource()) onSeek();
      },
      onBuffer: (data: { isBuffering: boolean }) => {
        if (ownsSource()) onBuffer(data);
      },
      onAudioTracks: (data: { audioTracks: AudioTrack[] }) => {
        if (ownsSource()) onAudioTracks(data);
      },
      onTextTracks: (data: { textTracks: TextTrack[] }) => {
        if (ownsSource()) onTextTracks(data);
      },
      onPlaybackStateChanged: (data: OnPlaybackStateChangedData) => {
        if (ownsSource()) onPlaybackStateChanged(data);
      },
      onBandwidthUpdate: (data: OnBandwidthUpdateData) => {
        if (ownsSource()) onBandwidthUpdate(data);
      },
      onReadyForDisplay: () => {
        if (ownsSource()) onReadyForDisplay();
      },
    };
  }, [streamUrl, onLoad, onProgress, onError, onEnd, onSeek, onBuffer, onAudioTracks, onTextTracks, onPlaybackStateChanged, onBandwidthUpdate, onReadyForDisplay]);

  // A tuner or relayed channel's card takes its picture off this session, so nothing opens the tuner a second time for it.
  useEffect(() => {
    if (!isLiveRef.current || !hasStablePlayback || !streamUrl || !localRemuxToken(streamUrl)) return;
    return refreshLiveFrameWhilePlaying(videoId, playerSourceUrl(streamUrl), videoDetails?.liveSessionOnly);
  }, [videoId, hasStablePlayback, streamUrl, videoDetails?.liveSessionOnly]);

  // Hand the manager a way to drive this player while a group is joined. Re-registered
  // per item so a queue advance never leaves the manager holding the previous session.
  useEffect(() => {
    const detach = syncPlayManager.attachControls({
      videoId,
      seekTo,
      setPaused,
      getPositionSeconds: () => currentTimeRef.current,
    });
    return () => {
      detach();
      syncPlayManager.notePlayerGone(videoId);
    };
  }, [videoId, seekTo]);

  return {
    videoRef,
    sourceUri: streamUrl,
    startPositionMs,
    paused,
    maxBitRate: videoMaxBitRate,
    chapterFrameBaseUrl,
    forwardBufferSeconds,
    videoCallbacks,
    state,
    liveEnded,
    videoDetails,
    isAudioOnly: isAudioOnlyFile,
    isLoading,
    showLoadingOverlay,
    play,
    pause,
    togglePlay,
    seekBy,
    seekTo,
    retry,
    reloadAtPlayhead,
    applySubtitleTimeOffset,
    alignSubtitleTiming,
    // Bitmap subtitles: the engine's session URL to fetch cues and images from,
    // and which track the viewer selected. Both null unless local remux is the
    // active lane and an image track is on. Read off the reducer state rather
    // than currentModeRef, which is a ref and would not re-render the overlay.
    // The engine serves its sets over loopback; a held file's sit beside it, and the stream
    // URL is already inside that directory either way.
    imageSubtitleSessionUrl: "mode" in state && (streamTransport === "gateway" || (state.mode === "direct" && playsRepackaged(videoId))) ? streamUrl : null,
    activeImageSubtitleStream,
    currentTimeRef,
    selectedTextTrack,
    selectedAudioTrack,
    /** The text rendition of ours that is on, or null: nothing selected, a direct lane, or an image track. */
    activeTextSubtitle: textTrackReport.url === streamUrl ? textTrackReport.active : null,
  };
}
