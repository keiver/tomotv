/**
 * Mounts useVideoPlayback for real and drives it through the wiring the extracted-function
 * suites cannot reach: lane selection against live refs, the CREATING_STREAM effect that
 * builds each lane's URL, and session teardown on unmount.
 *
 * Rendered with react-test-renderer through a null-rendering harness that exposes the hook's
 * return value via a ref (the project's hook-testing pattern).
 */
import React, { forwardRef, useImperativeHandle } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { serverOffText } from "@/hooks/usePlaybackStage";
import { useVideoPlayback, type VideoPlaybackConfig, type VideoPlaybackResult } from "@/hooks/useVideoPlayback";
import { DIRECT_STALL_DEADLINE_MS, ENGINE_SEGMENT_DEADLINE_MS, LIVE_STALL_DEADLINE_MS, SUBTITLE_CAPTURE_SETTLE_MS, VOD_OPEN_DEADLINE_MS } from "@/hooks/videoPlayback/constants";
import { AUTOMATIC_RETRY_BUDGET_MS } from "@/hooks/videoPlayback/errorRecovery";
import { LiveProviderFullError } from "@keiver/tomo-engine";
import * as recordingHold from "@/services/recordingHold";
import { liveStartBufferSeconds, resetLiveStartBuffersForTests } from "@keiver/tomo-live";
import type { JellyfinVideoItem } from "@/types/jellyfin";
import {
  closeLiveStream,
  fetchVideoDetails,
  getTranscodingStreamUrl,
  getVideoStreamUrl,
  isAudioOnly,
  isLiveSource,
  needsTranscoding,
  getTextSubtitleStreams,
  noteOpenFailed,
  openChannel,
  sourceIsHdr,
} from "@/services/jellyfinApi";
import {
  canRemuxLocally,
  isLocalRemuxAvailable,
  needsSingleServerTranscode,
  engineProgress,
  liveSubtitleRenditions,
  offeredTierBandwidths,
  prepareRemainingTracks,
  resolveSubtitlePick,
  serverIFramePlan,
  sessionSubtitleRenditions,
  startFrameProvider,
  startLocalRemux,
  startPlaylistShim,
  stopLocalRemux,
  stopPlaylistShim,
  slipstreamEligible,
  subscribeEngineLink,
  subscribeEngineTier,
} from "@/services/localRemux";
import { getQualitySettings } from "@/services/jellyfin/session";
import { NativeModules, Platform } from "react-native";
import { rememberedBitrate } from "@/services/jellyfin/bitrateTest";
import { probeEmit } from "@/services/playbackProbe";
import { recordTimeoutVerdict, recordVerdict, rememberedVerdict } from "@/services/engineVerdicts";
import { observeFailedItems, hasFailedItem, getAudioTracks, isMultiAudioAvailable, prepareMultiAudioPlayback, shouldUseMultiAudio } from "@/services/multiAudioLoader";
import { getSubtitlePreferenceSync, observedFromReport, selectedTextTrackFor } from "@/services/subtitlePreference";
import { getAudioPreferenceSync, readAudioPreference, saveAudioPreference } from "@/services/audioPreference";
import { updateUiPreferences } from "@/services/uiPreferences";
import { logger } from "@/utils/logger";

jest.mock("@/utils/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn() } }));
jest.mock("@/services/audioPlayerManager", () => ({ audioPlayerManager: { stop: jest.fn(() => Promise.resolve()) } }));
const mockResetSession = jest.fn();
/** What the hook hands the reporter: the refs its reports read identity from. */
const mockReporterArgs: { current: { isLiveRef?: { current: boolean } } | null } = { current: null };
jest.mock("@/hooks/usePlaybackReporter", () => ({
  usePlaybackReporter: (args: { isLiveRef?: { current: boolean } }) => {
    mockReporterArgs.current = args;
    return { markStarted: jest.fn(), markEnded: jest.fn(), reportPauseChange: jest.fn(), resetSession: mockResetSession };
  },
}));

jest.mock("@/services/jellyfinApi", () => ({
  JELLYFIN_TIME: { TICKS_PER_SECOND: 10_000_000 },
  fetchVideoDetails: jest.fn(),
  needsTranscoding: jest.fn(() => false),
  isAudioOnly: jest.fn(() => false),
  audioNeedsRewrap: jest.fn(() => false),
  getTextSubtitleStreams: jest.fn(() => []),
  getBurnInSubtitleStream: jest.fn(() => null),
  isImageBasedSubtitleCodec: jest.fn(() => false),
  getVideoStreamUrl: jest.fn(() => "https://server/Videos/id/stream.mkv"),
  getTranscodingStreamUrl: jest.fn(() => Promise.resolve("https://server/Videos/id/master.m3u8")),
  sourceIsHdr: jest.fn(() => false),
  isDemoMode: jest.fn(() => false),
  connectToDemoServer: jest.fn(),
  refreshConfig: jest.fn(() => Promise.resolve()),
  getConfig: jest.fn(() => Promise.resolve({ apiKey: "key", serverUrl: "https://server", userId: "user" })),
  generatePlaySessionId: jest.fn(() => "session-1"),
  isLiveSource: jest.fn(() => false),
  isHardwareTunerSource: (source: { Protocol?: string; Path?: string }) => /^udp$/i.test(source?.Protocol ?? "") && /^https?:\/\//i.test(source?.Path ?? ""),
  closeLiveStream: jest.fn(() => Promise.resolve()),
  openChannel: jest.fn(),
  noteOpenFailed: jest.fn(),
}));

/** Whether the session opened with a server tier; a tier session survives a slow segment 0. */
let mockTierDeclared = false;

/** The engine's own failure report; null while the session lives. */
let mockFailure: () => { token: string; message: string } | null = () => null;
let mockProgress: () => {
  readWindowSeconds?: number;
  alive: boolean;
  bytesRead: number;
  readSeconds: number;
  elapsedSeconds: number;
  sourceState?: string;
  recovering?: boolean;
  hasPlayableSupplier?: boolean;
  hasSdrVariant?: boolean;
} | null = () => null;
let throughputListener: ((sample: unknown) => void) | null = null;
/** The live session's subtitle playlist requests, as the engine reports them. */
let mockSubtitleRequest: ((request: { token: string; streamIndex: number; requestedAt: number }) => void) | null = null;

/** Segment 0 as the engine would time it; a test overrides it to make the pre-flight fail, or
 *  returns null for a session that never produced one. */
let mockPreflight: () => Record<string, unknown> | null = () => ({
  token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
  generation: 0,
  segment: 0,
  produceSeconds: 1,
  segmentSeconds: 6,
  cushion: 0,
  throttled: false,
  thermal: "nominal",
});

const mockPlaysFromDisk = jest.fn((_itemId: string) => false);
jest.mock("@/services/downloads/localSource", () => ({
  playsFromDisk: (id: string) => mockPlaysFromDisk(id),
  playsRepackaged: jest.fn(() => false),
  playsConverted: jest.fn(() => false),
  heldImageSubtitleForOrdinal: jest.fn(() => null),
}));

jest.mock("@/services/localRemux", () => ({
  belowRealtime: jest.requireActual("@/services/localRemux").belowRealtime,
  engineStarving: jest.requireActual("@/services/localRemux").engineStarving,
  liveStarving: jest.requireActual("@/services/localRemux").liveStarving,
  subscribeEngineThroughput: jest.fn((_token: string, listener: (sample: unknown) => void) => {
    throughputListener = listener;
    queueMicrotask(() => {
      const sample = mockPreflight();
      if (sample) listener(sample);
    });
    return jest.fn();
  }),
  offeredTierBandwidths: jest.fn(() => [496_000, 896_000]),
  subscribeEngineLink: jest.fn(() => jest.fn()),
  reportPlayerBuffer: jest.fn(async () => 0),
  prepareRemainingTracks: jest.fn(async () => true),
  subscribeEngineStage: jest.fn(() => jest.fn()),
  subscribeEngineTier: jest.fn(() => jest.fn()),
  subscribeEngineFailure: jest.fn((_token: string, listener: (failure: unknown) => void) => {
    queueMicrotask(() => {
      const failure = mockFailure();
      if (failure) listener(failure);
    });
    return jest.fn();
  }),
  engineInputMissing: jest.requireActual("@/services/localRemux").engineInputMissing,
  engineInputOverLimit: jest.requireActual("@/services/localRemux").engineInputOverLimit,
  engineProgress: jest.fn(() => Promise.resolve(mockProgress())),
  readBound: jest.requireActual("@/services/localRemux").readBound,
  READ_BOUND_SHARE: jest.requireActual("@/services/localRemux").READ_BOUND_SHARE,
  canRemuxLocally: jest.fn(() => Promise.resolve(false)),
  isLocalRemuxAvailable: jest.fn(() => false),
  needsSingleServerTranscode: jest.fn(() => Promise.resolve(false)),
  liveSubtitleRenditions: jest.fn(() => Promise.resolve(null)),
  subscribeSubtitleRequests: jest.fn((_token: string, listener: (request: { token: string; streamIndex: number; requestedAt: number }) => void) => {
    mockSubtitleRequest = listener;
    return jest.fn();
  }),
  deficitExceedsCushion: jest.fn(() => false),
  localRemuxToken: jest.fn((url: string) => `token:${url}`),
  posterFrameWorkInFlight: jest.fn(() => false),
  resolveSubtitlePick: jest.fn(() => null),
  serverIFramePlan: jest.fn(() => Promise.resolve(null)),
  iframeStreamInf: jest.requireActual("@/services/localRemux").iframeStreamInf,
  sessionBaseUrl: jest.fn((url: string) => url.slice(0, url.lastIndexOf("/") + 1)),
  slipstreamEligible: jest.fn(() => false),
  slipstreamInputBandwidth: jest.fn((details: JellyfinVideoItem) => details.MediaSources?.[0]?.Bitrate ?? 0),
  slipstreamTierBandwidth: jest.fn(() => null),
  startFrameProvider: jest.fn(() => Promise.resolve("http://127.0.0.1:9999/frame-1/")),
  startLocalRemux: jest.fn(() => Promise.resolve("http://127.0.0.1:9999/s/abc/master.m3u8")),
  startPlaylistShim: jest.fn(() => Promise.resolve(null)),
  tierDeclaredFor: jest.fn(() => mockTierDeclared),
  stopFrameProvider: jest.fn(),
  stopLocalRemux: jest.fn(),
  stopPlaylistShim: jest.fn(),
  subtitleRenditions: jest.fn(() => []),
  sessionSubtitleRenditions: jest.fn(() => []),
  videoDecodeSupport: jest.fn(() => Promise.resolve({ hevc: true, hevcMain10: true, av1: false, h264MaxHeight: null, hevcMaxHeight: null })),
}));

jest.mock("@/services/engineVerdicts", () => ({
  rememberedVerdict: jest.fn(() => Promise.resolve(null)),
  recordVerdict: jest.fn(() => Promise.resolve(true)),
  recordTimeoutVerdict: jest.fn(() => Promise.resolve(true)),
}));
jest.mock("@/services/downloads/manager", () => ({ downloadManager: { getState: () => ({ entries: [] }) } }));

const mockTakeHot = jest.fn((_id: string): unknown => null);
const mockRetain = jest.fn((_channel: unknown) => false);
const mockOneConnection = jest.fn((_id: string) => false);
jest.mock("@/services/liveRing", () => ({
  takeRingSession: (id: string) => Promise.resolve(mockTakeHot(id)),
  retainLiveSession: (channel: unknown) => mockRetain(channel),
  takeWarmDetails: () => null,
  yieldLiveRing: jest.fn(),
  channelOnOneConnection: (id: string) => mockOneConnection(id),
}));

jest.mock("@/services/multiAudioLoader", () => ({
  observeFailedItems: jest.fn(),
  hasFailedItem: jest.fn(),
  prepareMultiAudioPlayback: jest.fn(() => Promise.resolve("jellyfin-multi://session")),
  shouldUseMultiAudio: jest.fn(() => false),
  isMultiAudioAvailable: jest.fn(() => false),
  getAudioTracks: jest.fn(() => []),
}));

jest.mock("@/services/playbackProbe", () => ({ setPlaybackProbeEnabled: jest.fn(), probeEmit: jest.fn(), probeFirstPlaying: jest.fn(), probeProgress: jest.fn(), sourceSummary: jest.fn(() => ({})) }));

jest.mock("@/services/jellyfin/trackSettings", () => ({ refreshTrackSettings: jest.fn(() => Promise.resolve()) }));

jest.mock("@/services/audioPreference", () => ({
  audioLanguageToStore: jest.requireActual("@/services/audioPreference").audioLanguageToStore,
  preferredAudioStreamIndex: jest.requireActual("@/services/audioPreference").preferredAudioStreamIndex,
  getAudioPreferenceSync: jest.fn(() => null),
  readAudioPreference: jest.fn(() => Promise.resolve(null)),
  saveAudioPreference: jest.fn(),
}));

jest.mock("@/services/subtitlePreference", () => ({
  canonicalLanguage: jest.requireActual("@/services/subtitlePreference").canonicalLanguage,
  knownLanguage: jest.requireActual("@/services/subtitlePreference").knownLanguage,
  reportedSpelling: jest.requireActual("@/services/subtitlePreference").reportedSpelling,
  getSubtitlePreferenceSync: jest.fn(() => ({ kind: "system" })),
  nextPreference: jest.fn((p: unknown) => p),
  observedFromReport: jest.fn(() => null),
  saveSubtitlePreference: jest.fn(),
  selectedTextTrackFor: jest.fn(() => ({ type: "system" })),
}));

jest.mock("@/services/jellyfin/bitrateTest", () => ({ rememberedBitrate: jest.fn(() => Promise.resolve(null)) }));
jest.mock("@/services/jellyfin/session", () => ({
  getQualitySettings: jest.fn(() => Promise.resolve({ mode: "auto", index: 5, label: "Original" })),
  getCachedConfig: jest.fn(() => ({ server: "", apiKey: "", userId: "", deviceId: "" })),
}));

const mockDetails = fetchVideoDetails as jest.Mock;
const mockNeedsTranscoding = needsTranscoding as jest.Mock;
const mockCanRemux = canRemuxLocally as jest.Mock;
const mockStartLocalRemux = startLocalRemux as jest.Mock;
const mockStopLocalRemux = stopLocalRemux as jest.Mock;
const mockDirectUrl = getVideoStreamUrl as jest.Mock;
const mockTranscodeUrl = getTranscodingStreamUrl as jest.Mock;
const mockRememberedBitrate = rememberedBitrate as jest.Mock;
const mockProbeEmit = probeEmit as jest.Mock;
const mockRememberedVerdict = rememberedVerdict as jest.Mock;
const mockRecordVerdict = recordVerdict as jest.Mock;

function videoItem(overrides: Partial<JellyfinVideoItem> = {}): JellyfinVideoItem {
  return {
    Id: "video-1",
    Name: "Test Video",
    Type: "Video",
    RunTimeTicks: 36_000_000_000,
    MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000 }],
    MediaStreams: [{ Type: "Video", Index: 0, Codec: "h264" }],
    ...overrides,
  } as JellyfinVideoItem;
}

type HookRef = { get: () => VideoPlaybackResult };

const Harness = forwardRef<HookRef, VideoPlaybackConfig>(function Harness(config, ref) {
  const result = useVideoPlayback(config);
  useImperativeHandle(ref, () => ({ get: () => result }), [result]);
  return null;
});

const mounted = new Set<TestRenderer.ReactTestRenderer>();

/** Mounts the hook and flushes the metadata fetch plus the stream-creation effect. */
async function mount(config: VideoPlaybackConfig) {
  const ref = React.createRef<HookRef>();
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<Harness ref={ref} {...config} />);
  });
  mounted.add(renderer);
  await act(async () => {
    // The engine lane awaits its segment-0 sample after startLocalRemux, a few microtasks deep;
    // microtask hops rather than a timer, since some tests run under fake timers.
    for (let hop = 0; hop < 10; hop++) await Promise.resolve();
  });
  return { ref, renderer };
}

describe("useVideoPlayback (mounted)", () => {
  // A player left mounted keeps its open deadline armed past the run.
  afterEach(async () => {
    for (const renderer of mounted) await act(async () => renderer.unmount());
    mounted.clear();
  });

  beforeEach(() => {
    mockTierDeclared = false;
    jest.clearAllMocks();
    mockDetails.mockResolvedValue(videoItem());
    mockNeedsTranscoding.mockReturnValue(false);
    mockCanRemux.mockResolvedValue(false);
    (isLocalRemuxAvailable as jest.Mock).mockReturnValue(false);
    (needsSingleServerTranscode as jest.Mock).mockResolvedValue(false);
    mockRememberedBitrate.mockResolvedValue(null);
    mockDirectUrl.mockReturnValue("https://server/Videos/id/stream.mkv");
    mockTranscodeUrl.mockResolvedValue("https://server/Videos/id/master.m3u8");
    mockStartLocalRemux.mockResolvedValue("http://127.0.0.1:9999/s/abc/master.m3u8");
    mockRememberedVerdict.mockResolvedValue(null);
    mockPlaysFromDisk.mockReturnValue(false);
    (getTextSubtitleStreams as jest.Mock).mockReturnValue([]);
    (sourceIsHdr as jest.Mock).mockReturnValue(false);
    (getAudioTracks as jest.Mock).mockReturnValue([]);
    (sessionSubtitleRenditions as jest.Mock).mockReturnValue([]);
    (resolveSubtitlePick as jest.Mock).mockReturnValue({ imageStreamIndex: null, rendition: null, ordinal: null });
    (observedFromReport as jest.Mock).mockReturnValue(null);
    (isMultiAudioAvailable as jest.Mock).mockReturnValue(false);
    (shouldUseMultiAudio as jest.Mock).mockReturnValue(false);
    (prepareMultiAudioPlayback as jest.Mock).mockResolvedValue("jellyfin-multi://session");
    mockFailure = () => null;
    mockProgress = () => null;
    throughputListener = null;
    (subscribeEngineLink as jest.Mock).mockImplementation(() => jest.fn());
    (slipstreamEligible as jest.Mock).mockReturnValue(false);
    (getQualitySettings as jest.Mock).mockResolvedValue({ mode: "auto", index: 5, label: "Original" });
    (isLiveSource as jest.Mock).mockReturnValue(false);
    mockPreflight = () => ({
      token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
      generation: 0,
      segment: 0,
      produceSeconds: 1,
      segmentSeconds: 6,
      cushion: 0,
      throttled: false,
      thermal: "nominal",
    });
  });

  describe("skip", () => {
    it("holds IDLE and fetches nothing", async () => {
      const { ref } = await mount({ videoId: "video-1", skip: true });

      expect(ref.current!.get().state).toEqual({ type: "IDLE" });
      expect(mockDetails).not.toHaveBeenCalled();
      expect(ref.current!.get().sourceUri).toBeNull();
    });
  });

  describe("missing metadata", () => {
    it.each(["empty details", "HTTP 404"])("shows a terminal error for %s until the viewer retries", async (failure) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        if (failure === "empty details") mockDetails.mockResolvedValue(null);
        else mockDetails.mockRejectedValue(new Error("Failed to fetch video details: 404 Not Found"));

        const mounted = await mount({ videoId: "video-1" });
        const { ref } = mounted;
        renderer = mounted.renderer;
        const terminalError = { type: "ERROR", error: "Video not found on server", autoRetry: false, canRetryWithTranscode: false, ref: { id: "PB-META" } };
        expect(ref.current!.get().state).toEqual(terminalError);
        expect(ref.current!.get().showLoadingOverlay).toBe(false);

        await act(async () => jest.advanceTimersByTime(180_000));
        expect(mockDetails).toHaveBeenCalledTimes(1);
        expect(ref.current!.get().state).toEqual(terminalError);

        await act(async () => ref.current!.get().retry());
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().state).toEqual(terminalError);
        expect(ref.current!.get().showLoadingOverlay).toBe(false);
        await act(async () => jest.advanceTimersByTime(180_000));
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(mockStartLocalRemux).not.toHaveBeenCalled();
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      } finally {
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });
  });

  describe("lane selection", () => {
    it("keeps a forbidden-server source on the engine at startup and when production slows", async () => {
      mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: false }] }));
      mockCanRemux.mockResolvedValue(true);
      mockRememberedVerdict.mockResolvedValue({ app: "x", at: 1, reason: "below realtime at start", produceSeconds: 9, segmentSeconds: 6, thermal: "nominal" });
      const sample = { token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", generation: 0, segment: 0, produceSeconds: 9, segmentSeconds: 6, cushion: 0, throttled: false, thermal: "nominal" };
      mockPreflight = () => sample;

      const { ref, renderer } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
      expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ keptForNoServer: true }));
      ref.current!.get().currentTimeRef.current = 42;
      await act(async () => {
        throughputListener!({ ...sample, segment: 1 });
        throughputListener!({ ...sample, segment: 2 });
      });

      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(mockStopLocalRemux).not.toHaveBeenCalled();
      expect(mockRememberedVerdict).not.toHaveBeenCalled();
      expect(mockRecordVerdict).not.toHaveBeenCalled();
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
      await act(async () => renderer.unmount());
    });

    it("asks the engine for the remaining audio tracks once after 45s of played time, seek jumps and pauses left out", async () => {
      mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: false }] }));
      mockCanRemux.mockResolvedValue(true);
      const sample = { token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", generation: 0, segment: 0, produceSeconds: 3, segmentSeconds: 6, cushion: 2, throttled: false, thermal: "nominal" };
      mockPreflight = () => sample;
      const { ref, renderer } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
      await act(async () => {
        ref.current!.get().videoCallbacks.onLoad({ duration: 3600 } as never);
      });
      const tick = (currentTime: number) => ref.current!.get().videoCallbacks.onProgress({ currentTime, playableDuration: currentTime + 12, seekableDuration: 3600 } as never);
      await act(async () => {
        for (let second = 0; second <= 44; second++) tick(second);
      });
      expect(prepareRemainingTracks).not.toHaveBeenCalled();
      await act(async () => {
        // A seek: the jump is not played time, and the clock standing still while paused counts nothing.
        tick(600);
        tick(600);
        tick(600.5);
      });
      expect(prepareRemainingTracks).not.toHaveBeenCalled();
      await act(async () => {
        tick(601);
        tick(602);
      });
      expect(prepareRemainingTracks).toHaveBeenCalledTimes(1);
      expect(prepareRemainingTracks).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/abc/master.m3u8");
      await act(async () => {
        for (let second = 603; second <= 700; second++) tick(second);
      });
      expect(prepareRemainingTracks).toHaveBeenCalledTimes(1);
      await act(async () => renderer.unmount());
    });

    it("hands the engine the subtitle track the stored choice lands on", async () => {
      mockDetails.mockResolvedValue(
        videoItem({
          MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: false }],
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "hevc" },
            { Type: "Audio", Index: 1, Codec: "truehd", Language: "eng", IsDefault: true },
            { Type: "Subtitle", Index: 7, Codec: "pgssub", Language: "eng", IsDefault: true },
            { Type: "Subtitle", Index: 9, Codec: "pgssub", Language: "eng" },
          ],
        }),
      );
      mockCanRemux.mockResolvedValue(true);
      (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "language", tag: "eng" }));
      (sessionSubtitleRenditions as jest.Mock).mockReturnValue([
        { index: 7, name: "English", language: "eng", isDefault: true, isForced: false, isImage: true, isEngineText: false },
        { index: 9, name: "English SDH", language: "eng", isDefault: false, isForced: false, isImage: true, isEngineText: false },
      ]);
      mockPreflight = () => ({
        token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
        generation: 0,
        segment: 0,
        produceSeconds: 3,
        segmentSeconds: 6,
        cushion: 2,
        throttled: false,
        thermal: "nominal",
      });
      try {
        const { renderer } = await mount({ videoId: "video-1" });
        expect(mockStartLocalRemux).toHaveBeenCalledWith(expect.objectContaining({ Id: "video-1" }), undefined, undefined, { selectedSubtitleIndex: 7 });
        expect(getSubtitlePreferenceSync).toHaveBeenCalledWith("eng");
        await act(async () => renderer.unmount());
      } finally {
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "system" }));
      }
    });

    it("settles a same-language tie with the subtitle rendition AVPlayer asks the engine for after the report", async () => {
      mockCanRemux.mockResolvedValue(true);
      (resolveSubtitlePick as jest.Mock).mockImplementation((_renditions, tracks: { selected: boolean }[], requested) =>
        !tracks.some((track) => track.selected)
          ? { imageStreamIndex: null, rendition: null, ordinal: null }
          : requested === 4
            ? { imageStreamIndex: 4, rendition: null, ordinal: 0 }
            : { imageStreamIndex: null, rendition: null, ordinal: null, reason: "2 tracks report selected" },
      );
      const { ref } = await mount({ videoId: "video-1" });
      const twins = [0, 1].map((index) => ({ index, title: `twin ${index}`, language: "eng", type: "text/vtt", selected: true }));

      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: twins } as never);
      });
      expect(ref.current!.get().activeImageSubtitleStream).toBeNull();

      await act(async () => {
        mockSubtitleRequest!({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", streamIndex: 4, requestedAt: Date.now() });
      });
      expect(ref.current!.get().activeImageSubtitleStream).toBe(4);
      expect(resolveSubtitlePick).toHaveBeenLastCalledWith(expect.anything(), twins, 4);

      // And a report landing after the request reads it too.
      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: twins.map((track) => ({ ...track, selected: false })) } as never);
      });
      expect(ref.current!.get().activeImageSubtitleStream).toBeNull();
      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: twins } as never);
      });
      expect(ref.current!.get().activeImageSubtitleStream).toBe(4);
    });

    // Picking an image rendition leaves the item's tracks unchanged, so no report follows it (probed).
    it("draws a VOD image track the moment AVPlayer asks the engine for it, with no report", async () => {
      mockCanRemux.mockResolvedValue(true);
      (sessionSubtitleRenditions as jest.Mock).mockReturnValue([
        { index: 4, name: "English", language: "eng", vttUrl: "", localVtt: "", isDefault: false, isForced: false, isImage: true, isEngineText: false },
        { index: 5, name: "English SRT", language: "eng", vttUrl: "", localVtt: "", isDefault: false, isForced: false, isImage: false, isEngineText: true },
      ]);
      const { ref } = await mount({ videoId: "video-1" });
      const request = (streamIndex: number, requestedAt: number) =>
        act(async () => {
          mockSubtitleRequest!({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", streamIndex, requestedAt });
        });

      await request(4, Date.now() + 1);
      expect(ref.current!.get().activeImageSubtitleStream).toBe(4);

      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, title: "English", language: "eng", type: "text/vtt", selected: false }] } as never);
      });
      expect(ref.current!.get().activeImageSubtitleStream).toBeNull();
      // A request that left before the deselect is the old selection's; picking the same track again is not.
      await request(4, Date.now() - 1_000);
      expect(ref.current!.get().activeImageSubtitleStream).toBeNull();
      await request(4, Date.now() + 5);
      expect(ref.current!.get().activeImageSubtitleStream).toBe(4);
    });

    describe("a VOD image track picked with no report", () => {
      const { saveSubtitlePreference, nextPreference } = jest.requireMock("@/services/subtitlePreference") as { saveSubtitlePreference: jest.Mock; nextPreference: jest.Mock };
      const rendition = (index: number, name: string, language: string, isImage: boolean, isDefault = false) => ({
        index,
        name,
        language,
        vttUrl: "",
        localVtt: "",
        isDefault,
        isForced: false,
        isImage,
        isEngineText: !isImage,
      });
      const srt = rendition(8, "English SRT", "eng", false);
      const tracks = (selected: number | null) =>
        ["Deutsch", "English", "English SRT", "Unknown"].map((title, index) => ({ index, title, language: ["deu", "eng", "eng", ""][index], type: "text/vtt", selected: index === selected }));
      const settle = () => act(async () => jest.advanceTimersByTime(SUBTITLE_CAPTURE_SETTLE_MS));

      /** Plays the engine lane to stable playback; `openingRequest` is the default's request before then, if any. */
      async function playing(openingRequest: boolean) {
        mockCanRemux.mockResolvedValue(true);
        (sessionSubtitleRenditions as jest.Mock).mockReturnValue([rendition(4, "Deutsch", "deu", true, true), rendition(6, "English", "eng", true), srt, rendition(9, "Unknown", "", true)]);
        nextPreference.mockImplementation(jest.requireActual("@/services/subtitlePreference").nextPreference);
        const { ref, renderer } = await mount({ videoId: "video-1" });
        const request = (streamIndex: number) =>
          act(async () => {
            mockSubtitleRequest!({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", streamIndex, requestedAt: Date.now() + 1 });
          });
        const report = (selected: number | null) =>
          act(async () => {
            ref.current!.get().videoCallbacks.onTextTracks({ textTracks: tracks(selected) } as never);
          });
        await report(0);
        if (openingRequest) await request(4);
        jest.useFakeTimers();
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        return { ref, renderer, request, report };
      }

      afterEach(() => {
        nextPreference.mockImplementation((p: unknown) => p);
        jest.useRealTimers();
      });

      it("asks the server for no settings sync at open when the item plays from disk", async () => {
        const { refreshTrackSettings } = jest.requireMock("@/services/jellyfin/trackSettings") as { refreshTrackSettings: jest.Mock };
        mockPlaysFromDisk.mockReturnValue(true);
        const { renderer } = await mount({ videoId: "video-1" });
        expect(refreshTrackSettings).not.toHaveBeenCalled();
        mockPlaysFromDisk.mockReturnValue(false);
        await act(async () => renderer.unmount());
      });

      it("stores a choice the viewer made when the item changes before the settle", async () => {
        const { ref, renderer, request } = await playing(false);
        await request(6);
        expect(saveSubtitlePreference).not.toHaveBeenCalled();
        await act(async () => {
          renderer.update(<Harness ref={ref} videoId="video-2" />);
        });
        expect(saveSubtitlePreference).toHaveBeenCalledWith({ kind: "language", tag: "eng" });
        await act(async () => renderer.unmount());
      });

      it("holds and remembers it once it settles, and ignores the opening track's repeat requests", async () => {
        const { ref, renderer, request } = await playing(true);
        await request(4);
        await settle();
        expect(saveSubtitlePreference).not.toHaveBeenCalled();

        await request(6);
        expect(ref.current!.get().activeImageSubtitleStream).toBe(6);
        await settle();
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "1" });
        expect(saveSubtitlePreference).toHaveBeenCalledWith({ kind: "language", tag: "eng" });
        await request(6);
        await settle();
        expect(saveSubtitlePreference).toHaveBeenCalledTimes(1);
        await act(async () => renderer.unmount());
      });

      it("never stores the file's own default when its first request lands after playback is stable", async () => {
        const { ref, renderer, request } = await playing(false);
        await request(4);
        await settle();
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "0" });
        expect(saveSubtitlePreference).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
      });

      it("never stores an image track whose language is unknown", async () => {
        const { ref, renderer, request } = await playing(true);
        await request(9);
        await settle();
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "3" });
        expect(saveSubtitlePreference).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
      });

      it("lets the later image pick win over a text pick still settling", async () => {
        const { ref, renderer, request, report } = await playing(true);
        (resolveSubtitlePick as jest.Mock).mockReturnValueOnce({ imageStreamIndex: null, rendition: srt, ordinal: 2 });
        (observedFromReport as jest.Mock).mockReturnValueOnce({ kind: "language", tag: "eng-srt" });
        await report(2);
        await request(6);
        await settle();
        expect(saveSubtitlePreference.mock.calls).toEqual([[{ kind: "language", tag: "eng" }]]);
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "1" });
        await act(async () => renderer.unmount());
      });

      it("weighs a return to an image track after a text pick", async () => {
        const { ref, renderer, request, report } = await playing(true);
        await request(6);
        await settle();
        (resolveSubtitlePick as jest.Mock).mockReturnValueOnce({ imageStreamIndex: null, rendition: srt, ordinal: 2 });
        (observedFromReport as jest.Mock).mockReturnValueOnce({ kind: "language", tag: "fra" });
        await report(2);
        await settle();
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "2" });
        await request(6);
        expect(ref.current!.get().activeImageSubtitleStream).toBe(6);
        await settle();
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "1" });
        expect(saveSubtitlePreference.mock.calls.at(-1)).toEqual([{ kind: "language", tag: "eng" }]);
        await act(async () => renderer.unmount());
      });
    });

    it.each(["auto", "fixed"])("does not apply a %s ladder cap when video transcoding is forbidden", async (mode) => {
      mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: false }] }));
      mockCanRemux.mockResolvedValue(true);
      (slipstreamEligible as jest.Mock).mockReturnValue(true);
      (getQualitySettings as jest.Mock).mockResolvedValue({ mode, index: 1, bitrate: 896_000 });
      (subscribeEngineLink as jest.Mock).mockImplementation((token, listener) => {
        listener({ token, bps: 600_000, copyListed: true });
        return jest.fn();
      });

      const { ref, renderer } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().maxBitRate).toBeNull();
      const listener = (subscribeEngineLink as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => listener({ bps: 30_000_000, copyListed: true }));
      expect(ref.current!.get().maxBitRate).toBeNull();
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      await act(async () => renderer.unmount());
    });

    it.each([false, true])("shows a terminal error when the engine cannot take the file and video transcoding is forbidden (engine available: %s)", async (engineAvailable) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", SupportsTranscoding: false }] }));
        mockNeedsTranscoding.mockReturnValue(true);
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(engineAvailable);
        (isMultiAudioAvailable as jest.Mock).mockReturnValue(true);
        (shouldUseMultiAudio as jest.Mock).mockReturnValue(true);

        const mounted = await mount({ videoId: "video-1" });
        const { ref } = mounted;
        renderer = mounted.renderer;
        const terminalError = { type: "ERROR", error: "Failed to load video", autoRetry: false, canRetryWithTranscode: false, serverOff: { by: "account", needed: true }, ref: { id: "PB-NOLANE" } };
        expect(ref.current!.get().state).toEqual(terminalError);
        expect(ref.current!.get().showLoadingOverlay).toBe(false);

        await act(async () => jest.advanceTimersByTime(180_000));
        expect(mockDetails).toHaveBeenCalledTimes(1);
        expect(ref.current!.get().state).toEqual(terminalError);

        await act(async () => ref.current!.get().retry());
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().state).toEqual(terminalError);
        expect(ref.current!.get().showLoadingOverlay).toBe(false);
        await act(async () => jest.advanceTimersByTime(180_000));
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(mockStartLocalRemux).not.toHaveBeenCalled();
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
      } finally {
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });

    it("names this device's setting when nothing but the server takes the file", async () => {
      updateUiPreferences({ serverTranscoding: "never" });
      try {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", SupportsTranscoding: true }] }));
        mockNeedsTranscoding.mockReturnValue(true);
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: false, canRetryWithTranscode: false, serverOff: { by: "device", needed: true }, ref: { id: "PB-NOLANE" } });
        expect(mockProbeEmit).toHaveBeenCalledWith("errorCode", { code: "PB-NOLANE", willRetry: false });
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
      } finally {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
      }
    });

    it("says the account kept the server off when the engine's stream fails in the player", async () => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: false }] }));
        mockCanRemux.mockResolvedValue(true);
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        const mounted = await mount({ videoId: "video-1" });
        renderer = mounted.renderer;
        await act(async () => {
          mounted.ref.current!.get().videoCallbacks.onError({ error: { code: -11800, domain: "AVFoundationErrorDomain" } } as never);
        });
        await act(async () => jest.advanceTimersByTime(1));
        expect(mounted.ref.current!.get().state).toMatchObject({
          type: "ERROR",
          serverOff: { by: "account", needed: false },
          ref: { id: "PB-AVPLAYER", lane: "ENG", native: { domain: "AVFoundationErrorDomain", code: -11800 } },
        });
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      } finally {
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });

    it.each(["startup", "playback"])("retries the local engine after a %s failure when server video is forbidden", async (failureAt) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: false }] }));
        mockCanRemux.mockResolvedValue(true);
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        if (failureAt === "startup") mockStartLocalRemux.mockRejectedValueOnce(new Error("engine failed"));

        const mounted = await mount({ videoId: "video-1" });
        const { ref } = mounted;
        renderer = mounted.renderer;
        if (failureAt === "playback") {
          ref.current!.get().currentTimeRef.current = 42;
          await act(async () => {
            ref.current!.get().videoCallbacks.onError({ error: { code: -12971, domain: "CoreMediaErrorDomain" } } as never);
          });
          await act(async () => jest.advanceTimersByTime(1));
        }
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", retryGateway: true });
        expect(ref.current!.get().sourceUri).toBeNull();
        expect(ref.current!.get().imageSubtitleSessionUrl).toBeNull();
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });

        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(mockStartLocalRemux.mock.calls[1][3]).toEqual({ selectedSubtitleIndex: null });
        expect(mockStartLocalRemux.mock.calls[1][2]).toBe(failureAt === "playback" ? 42 : undefined);
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
        expect(ref.current!.get().imageSubtitleSessionUrl).toBe(ref.current!.get().sourceUri);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
      } finally {
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });

    /** The three ways the connection stops being a reason to ask the server. */
    const linkHeldBy = (by: string) => {
      if (by !== "account") updateUiPreferences({ serverTranscoding: by === "never" ? "never" : "fileOnly" });
      mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 8_000_000, SupportsTranscoding: by !== "account" }] }));
    };

    it.each(["account", "never", "fileOnly"])("waits out a slow player open on the engine when the link is no reason to ask the server (%s)", async (by) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        linkHeldBy(by);
        mockCanRemux.mockResolvedValue(true);
        const mounted = await mount({ videoId: "video-1" });
        renderer = mounted.renderer;
        expect(mounted.ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
        await act(async () => jest.advanceTimersByTime(VOD_OPEN_DEADLINE_MS * 4));
        expect(mounted.ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      } finally {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });

    describe("failed VOD player item", () => {
      const uri = "http://127.0.0.1:9999/s/abc/master.m3u8";
      const failure = { uri, domain: "test", code: 404, localizedDescription: "The requested URL was not found on this server." };
      const notify = (source = uri) => (observeFailedItems as jest.Mock).mock.calls.at(-1)[0]({ ...failure, uri: source });

      beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        linkHeldBy("fileOnly");
        mockCanRemux.mockResolvedValue(true);
        const sample = mockPreflight();
        mockPreflight = () => ({ ...sample, produceSeconds: 33.06, segmentSeconds: 6.006, readSeconds: 32.92 });
      });

      afterEach(() => {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
        jest.useRealTimers();
      });

      it.each(["native", "component"])("leaves a permanent failure on the error screen when %s reports first", async (first) => {
        const { ref } = await mount({ videoId: "video-1" });
        const callbacks = ref.current!.get().videoCallbacks;
        if (first === "component") (hasFailedItem as jest.Mock).mockResolvedValueOnce(true);
        await act(async () => {
          notify("http://127.0.0.1:9999/old/master.m3u8");
          if (first === "native") notify();
          await callbacks.onError({ error: failure });
          notify();
        });
        await act(async () => jest.advanceTimersByTime(125_000));
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false });
        expect(mockProbeEmit.mock.calls.filter(([event]) => event === "error")).toHaveLength(1);
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      });
    });

    it.each(["account", "never", "fileOnly"])("waits out a stall the engine reads through when the link is no server reason (%s), then recovers", async (by) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      const flush = async () => {
        for (let hop = 0; hop < 12; hop++) await Promise.resolve();
      };
      try {
        linkHeldBy(by);
        mockCanRemux.mockResolvedValue(true);
        let bytes = 0;
        let reading = true;
        mockProgress = () => ({ alive: true, bytesRead: reading ? (bytes += 500_000) : bytes, readSeconds: 19, elapsedSeconds: 20, recovering: false, hasPlayableSupplier: true });
        const mounted = await mount({ videoId: "video-1" });
        renderer = mounted.renderer;
        mounted.ref.current!.get().currentTimeRef.current = 12;
        await act(async () => {
          mounted.ref.current!.get().videoCallbacks.onError({ error: { code: -12889, domain: "CoreMediaErrorDomain" } } as never);
        });
        await act(flush);
        for (let round = 0; round < 3; round += 1) {
          await act(async () => jest.advanceTimersByTime(ENGINE_SEGMENT_DEADLINE_MS));
          await act(flush);
        }
        expect(mounted.ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER" });
        reading = false;
        await act(async () => jest.advanceTimersByTime(ENGINE_SEGMENT_DEADLINE_MS));
        await act(flush);
        await act(async () => jest.advanceTimersByTime(1));
        expect(mounted.ref.current!.get().state).toMatchObject({ type: "ERROR", ref: { id: "PB-AVPLAYER", lane: "ENG" } });
      } finally {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });

    it.each([
      ["startup", "account"],
      ["playback", "account"],
      ["playback", "never"],
    ])("shows the error after one fresh engine session when a %s failure repeats with server video blocked by %s", async (failureAt, by) => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        linkHeldBy(by);
        mockCanRemux.mockResolvedValue(true);
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        if (failureAt === "startup") mockStartLocalRemux.mockRejectedValueOnce(new Error("engine failed")).mockRejectedValueOnce(new Error("engine failed"));

        const mounted = await mount({ videoId: "video-1" });
        const { ref } = mounted;
        renderer = mounted.renderer;
        const failPlayback = async () => {
          if (failureAt !== "playback") return;
          await act(async () => {
            ref.current!.get().videoCallbacks.onError({ error: { code: -11800, domain: "AVFoundationErrorDomain" } } as never);
          });
          await act(async () => jest.advanceTimersByTime(1));
        };
        await failPlayback();
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        await failPlayback();

        expect(ref.current!.get().state).toMatchObject({
          type: "ERROR",
          canRetryWithTranscode: false,
          autoRetry: false,
          serverOff: { by: by === "never" ? "device" : "account", needed: false },
          ref: { id: failureAt === "startup" ? "PB-ENGINE-START" : "PB-AVPLAYER", lane: "ENG" },
        });
        const state = ref.current!.get().state;
        if (failureAt === "playback" && state.type === "ERROR") {
          expect(state.error).toBe(by === "never" ? "This device couldn't play this file locally." : "Failed to load video");
          if (by === "never") expect(state.serverOff && serverOffText(state.serverOff)).toBe("Enable server transcoding in Settings to play this file.");
        }
        await act(async () => jest.advanceTimersByTime(AUTOMATIC_RETRY_BUDGET_MS));
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      } finally {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
        await act(async () => renderer?.unmount());
        jest.useRealTimers();
      }
    });

    it("opens a direct-compatible network file through the gateway", async () => {
      mockCanRemux.mockResolvedValue(true);
      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.state).toEqual({ type: "INITIALIZING_PLAYER", mode: "localRemux", streamUrl: "http://127.0.0.1:9999/s/abc/master.m3u8" });
      expect(result.sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
    });

    it("routes an unsupported file the engine can take to local remux", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);

      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
      expect(result.sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
    });

    it("hands a segment 0 that ran below realtime to the server before the player is bound", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockPreflight = () => ({
        token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
        generation: 0,
        segment: 0,
        produceSeconds: 9,
        segmentSeconds: 6,
        cushion: 0,
        throttled: false,
        thermal: "nominal",
      });

      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(result.sourceUri).toBe("https://server/Videos/id/master.m3u8");
      expect(mockStopLocalRemux).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockRecordVerdict).toHaveBeenCalledWith(expect.objectContaining({ Id: "video-1" }), expect.objectContaining({ produceSeconds: 9 }), "below realtime at start", { busy: false });
      expect(mockProbeEmit).toHaveBeenCalledWith("fallback", { from: "localRemux", to: "transcode", reason: "engine below realtime" });
      expect(mockProbeEmit).not.toHaveBeenCalledWith("error", expect.anything());
    });

    it("keeps a segment 0 that ran below realtime because its bytes arrived slowly, with no verdict", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockPreflight = () => ({
        token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
        generation: 0,
        segment: 0,
        produceSeconds: 12,
        segmentSeconds: 11,
        readSeconds: 10,
        cushion: 0,
        throttled: false,
        thermal: "nominal",
      });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockRecordVerdict).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
      expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ keptForLink: true, readSeconds: 10, remembered: false }));
    });

    describe("at the deadline with no segment", () => {
      const flush = async () => {
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
      };
      beforeEach(() => {
        mockNeedsTranscoding.mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        mockPreflight = () => null;
        jest.useFakeTimers();
      });
      afterEach(() => {
        jest.useRealTimers();
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
      });

      it("waits on a session still pulling its bytes at the link's pace, then keeps the segment it delivers", async () => {
        let bytes = 40_000_000;
        mockProgress = () => ({ alive: true, bytesRead: (bytes += 40_000_000), readSeconds: 19, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });

        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        await act(flush);
        expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ extendedSeconds: 20 }));
        expect(recordTimeoutVerdict).not.toHaveBeenCalled();

        await act(async () => {
          throughputListener!({
            token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
            generation: 0,
            segment: 0,
            produceSeconds: 30,
            segmentSeconds: 11,
            readSeconds: 28,
            cushion: 0,
            throttled: false,
            thermal: "nominal",
          });
        });
        await act(flush);

        // No ladder declared for this session, so a link-bound segment 0 keeps the engine (the link
        // is slow, not the device) rather than blocklisting the file.
        expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ keptForLink: true }));
        expect(mockRecordVerdict).not.toHaveBeenCalled();
      });

      it("hands over to the server when the session is not pulling", async () => {
        mockProgress = () => ({ alive: true, bytesRead: 1_000, readSeconds: 2, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });

        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        await act(flush);

        expect(recordTimeoutVerdict).toHaveBeenCalledWith(expect.objectContaining({ Id: "video-1" }), 20, { busy: false });
        expect(mockProbeEmit).toHaveBeenCalledWith("fallback", { from: "localRemux", to: "transcode", reason: "engine produced no segment within 20s" });
        expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
      });

      it.each(["account", "device"])("with the server off by the %s, waits past the cap while bytes keep arriving, at any pace, then plays the segment", async (by) => {
        if (by === "device") updateUiPreferences({ serverTranscoding: "never" });
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 6_000_000, SupportsTranscoding: by === "device" }] }));
        let bytes = 0;
        mockProgress = () => ({ alive: true, bytesRead: (bytes += 1_000_000), readSeconds: 2, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });
        for (let round = 0; round < 4; round += 1) {
          await act(async () => jest.advanceTimersByTime(20_000));
          await act(flush);
        }
        expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ extendedSeconds: 80 }));
        expect(ref.current!.get().state.type).toBe("CREATING_STREAM");
        await act(async () => {
          throughputListener!({
            token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
            generation: 0,
            segment: 0,
            produceSeconds: 85,
            segmentSeconds: 6,
            readSeconds: 84,
            cushion: 0,
            throttled: false,
            thermal: "nominal",
          });
        });
        await act(flush);
        expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(recordTimeoutVerdict).not.toHaveBeenCalled();
        expect(mockRecordVerdict).not.toHaveBeenCalled();
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      });

      it("at Only for files, waits past the cap on a read the link holds back, and never asks the server for it", async () => {
        updateUiPreferences({ serverTranscoding: "fileOnly" });
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 6_000_000 }] }));
        let bytes = 0;
        mockProgress = () => ({ alive: true, bytesRead: (bytes += 1_000_000), readSeconds: 19, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });
        for (let round = 0; round < 4; round += 1) {
          await act(async () => jest.advanceTimersByTime(20_000));
          await act(flush);
        }
        expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ extendedSeconds: 80 }));
        expect(ref.current!.get().state.type).toBe("CREATING_STREAM");
        expect(recordTimeoutVerdict).not.toHaveBeenCalled();
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      });

      it("at Only for files, still sends a session the device holds back to the server", async () => {
        updateUiPreferences({ serverTranscoding: "fileOnly" });
        mockProgress = () => ({ alive: true, bytesRead: 1_000, readSeconds: 2, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });
        await act(async () => jest.advanceTimersByTime(20_000));
        await act(flush);
        expect(recordTimeoutVerdict).toHaveBeenCalledWith(expect.objectContaining({ Id: "video-1" }), 20, { busy: false });
        expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
      });

      it("with the server off, ends at the error once a round adds no bytes, with no device verdict", async () => {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 6_000_000, SupportsTranscoding: false }] }));
        mockProgress = () => ({ alive: true, bytesRead: 5_000_000, readSeconds: 19, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });
        await act(async () => jest.advanceTimersByTime(20_000));
        await act(flush);
        expect(ref.current!.get().state.type).toBe("CREATING_STREAM");
        await act(async () => jest.advanceTimersByTime(20_000));
        await act(flush);
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", ref: { id: "PB-ENGINE-NOSEG", lane: "ENG" } });
        expect(recordTimeoutVerdict).not.toHaveBeenCalled();
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      });

      it("at Only for files, ends at the error once a round adds no bytes, with no device verdict and no server", async () => {
        updateUiPreferences({ serverTranscoding: "fileOnly" });
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 6_000_000 }] }));
        mockProgress = () => ({ alive: true, bytesRead: 5_000_000, readSeconds: 19, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });
        await act(async () => jest.advanceTimersByTime(20_000));
        await act(flush);
        expect(ref.current!.get().state.type).toBe("CREATING_STREAM");
        await act(async () => jest.advanceTimersByTime(20_000));
        await act(flush);
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", ref: { id: "PB-ENGINE-NOSEG", lane: "ENG" } });
        expect(recordTimeoutVerdict).not.toHaveBeenCalled();
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      });

      it("records no verdict for a session that read nothing", async () => {
        mockProgress = () => ({ alive: true, bytesRead: 0, readSeconds: 0, elapsedSeconds: 20 });
        const { ref } = await mount({ videoId: "video-1" });

        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        await act(flush);

        expect(recordTimeoutVerdict).not.toHaveBeenCalled();
        expect(mockProbeEmit).toHaveBeenCalledWith("fallback", { from: "localRemux", to: "transcode", reason: "the stream delivered no data in 20s" });
        expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
      });
    });

    it("sends an HDR source's server stream through the shim, whatever the resume position", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(false);
      (sourceIsHdr as jest.Mock).mockReturnValue(true);
      (startPlaylistShim as jest.Mock).mockResolvedValue("http://127.0.0.1:9999/shim-1/master.m3u8");

      const { ref } = await mount({ videoId: "video-1" });

      expect(startPlaylistShim).toHaveBeenCalledWith("https://server/Videos/id/master.m3u8", 0, { sdrInit: true });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/shim-1/master.m3u8");
    });

    // A text burn-in makes Jellyfin extract every subtitle track from the whole file first.
    it("burns nothing in for a forced-only text file on the server lane", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(false);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Codec: "subrip", Index: 2, Language: "eng", IsForced: true }]);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ mode: "transcode" });
      expect(mockTranscodeUrl).toHaveBeenCalled();
      expect(mockTranscodeUrl.mock.calls[0][4]).toBeUndefined();
    });

    it("scrubs the server stream on the source's keyframes: a frame provider's line in the shimmed master", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(false);
      const plan = { transcode: true, durationSeconds: 3600, bandwidth: 2_000_000, averageBandwidth: 1_000_000, codecs: "avc1.640028", width: 1920, height: 1080 };
      (serverIFramePlan as jest.Mock).mockResolvedValueOnce(plan);
      (startPlaylistShim as jest.Mock).mockResolvedValueOnce("http://127.0.0.1:9999/shim-1/master.m3u8");

      const { ref } = await mount({ videoId: "video-1" });

      expect(startFrameProvider).toHaveBeenCalledWith(expect.any(String), "video-1", { transcode: true, durationSeconds: 3600 });
      expect(startPlaylistShim).toHaveBeenCalledWith("https://server/Videos/id/master.m3u8", 0, {
        sdrInit: false,
        iframeStreamInf:
          '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=2000000,AVERAGE-BANDWIDTH=1000000,CODECS="avc1.640028",RESOLUTION=1920x1080,VIDEO-RANGE=SDR,URI="http://127.0.0.1:9999/frame-1/iframes.m3u8"',
      });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/shim-1/master.m3u8");
    });

    it("plays the server stream as it is when no frame provider starts", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(false);
      (serverIFramePlan as jest.Mock).mockResolvedValueOnce({ transcode: true, durationSeconds: 3600, bandwidth: 1, averageBandwidth: 1, codecs: "avc1.640028", width: 0, height: 0 });
      (startFrameProvider as jest.Mock).mockResolvedValueOnce(null);

      const { ref } = await mount({ videoId: "video-1" });

      expect(startPlaylistShim).not.toHaveBeenCalled();
      expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
    });

    it("ends as not found when the server answers the engine's read with a 404, without asking the server to convert", async () => {
      // Both lanes read the same path on the server, so the transcode would fail the same way,
      // and a session that read nothing measured nothing about the device.
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Server returned 404 Not Found" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toEqual({ type: "ERROR", error: "Video not found on server", canRetryWithTranscode: false, ref: { id: "PB-INPUT-404", lane: "ENG" } });
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(mockStopLocalRemux).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(recordTimeoutVerdict).not.toHaveBeenCalled();
      expect(mockRecordVerdict).not.toHaveBeenCalled();
      expect(mockProbeEmit).toHaveBeenCalledWith("preflight", {
        produceSeconds: null,
        segmentSeconds: null,
        thermal: "unknown",
        remembered: false,
        failed: "open_input: Server returned 404 Not Found",
      });
      expect(mockProbeEmit).toHaveBeenCalledWith("error", { mode: "localRemux", message: "open_input: Server returned 404 Not Found", willRetry: false });
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("falls back to the server at once on any other engine failure, with no verdict", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Input/output error" });

      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(result.sourceUri).toBe("https://server/Videos/id/master.m3u8");
      expect(recordTimeoutVerdict).not.toHaveBeenCalled();
      expect(mockProbeEmit).toHaveBeenCalledWith("fallback", { from: "localRemux", to: "transcode", reason: "engine failed: open_input: Input/output error" });
      expect(mockProbeEmit).not.toHaveBeenCalledWith("error", expect.anything());
    });

    it("keeps a below-realtime session that carries a server tier, instead of spending the file on the server lane", async () => {
      // The slow link is why a tier was declared. AVPlayer opens on that rung while the source
      // pull catches up, so handing the file to the server here would defeat the tier and pin
      // the file to the server lane with a verdict.
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockTierDeclared = true;
      mockPreflight = () => ({
        token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
        generation: 0,
        segment: 0,
        produceSeconds: 16,
        segmentSeconds: 6,
        cushion: 0,
        throttled: false,
        thermal: "nominal",
      });

      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockStopLocalRemux).not.toHaveBeenCalled();
      expect(mockRecordVerdict).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.objectContaining({ reason: "engine below realtime" }));
      expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ keptForTier: true, remembered: false }));
    });

    it("sends a file the engine measured below realtime before straight to the server", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockRememberedVerdict.mockResolvedValue({ app: "x", at: 1, reason: "below realtime at start", produceSeconds: 9, segmentSeconds: 6, thermal: "nominal" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(mockStartLocalRemux).not.toHaveBeenCalled();
      expect(mockProbeEmit).toHaveBeenCalledWith("decline", expect.objectContaining({ reason: "engine below realtime on an earlier play" }));
    });

    // Downloaded, already an MP4, so the repackager declined it and `repackaged` stayed false.
    // Its mov_text tracks used to push it off direct play, into the loopback engine, and from
    // there to a server that a download exists to do without.
    it("direct-plays a held file whose text subtitles are already inside it", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([
        { Type: "Subtitle", Index: 2, Codec: "mov_text", IsExternal: false },
        { Type: "Subtitle", Index: 3, Codec: "mov_text", IsExternal: false },
      ]);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "direct" });
      expect(mockStartLocalRemux).not.toHaveBeenCalled();
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
    });

    it("applies the stored subtitle choice on a held file playing direct", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "mov_text", IsExternal: false }]);
      const { getSubtitlePreferenceSync, selectedTextTrackFor } = jest.requireMock("@/services/subtitlePreference") as { getSubtitlePreferenceSync: jest.Mock; selectedTextTrackFor: jest.Mock };
      getSubtitlePreferenceSync.mockReturnValue({ kind: "off" });
      selectedTextTrackFor.mockImplementation((preference: { kind: string }) => (preference.kind === "off" ? { type: "disabled" } : { type: "system" }));

      const { ref, renderer } = await mount({ videoId: "video-1" });
      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, title: "", language: "en", type: "text/vtt", selected: true }] } as never);
      });
      jest.useFakeTimers();
      await act(async () => {
        ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
        jest.advanceTimersByTime(101);
      });
      await act(async () => {
        ref.current!.get().play();
      });
      await act(async () => {
        ref.current!.get().videoCallbacks.onProgress({ currentTime: 1, playableDuration: 60, seekableDuration: 120 } as never);
        ref.current!.get().videoCallbacks.onProgress({ currentTime: 2, playableDuration: 60, seekableDuration: 120 } as never);
        jest.advanceTimersByTime(501);
      });
      expect(ref.current!.get().selectedTextTrack).toEqual({ type: "disabled" });
      jest.useRealTimers();
      getSubtitlePreferenceSync.mockImplementation(() => ({ kind: "system" }));
      selectedTextTrackFor.mockImplementation(() => ({ type: "system" }));
      mockPlaysFromDisk.mockReturnValue(false);
      await act(async () => renderer.unmount());
    });

    // A sidecar cannot be attached to a progressive file, so this one still wants the engine.
    it("still reaches the engine for a held file whose subtitles sit beside it", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "subrip", IsExternal: true }]);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
    });

    it("uses the subtitle-capable server fallback when the network gateway cannot open", async () => {
      mockCanRemux.mockResolvedValue(false);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "subrip", IsExternal: true }]);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(mockTranscodeUrl).toHaveBeenCalled();
    });

    // The engine session never opening is not a reason to ask a server for a file this device
    // already holds. Reached by the pre-flight throw too.
    it("replays a held file from its disk when the engine session throws", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "subrip", IsExternal: true }]);
      mockStartLocalRemux.mockRejectedValue(new Error("engine produced no segment within 20s"));

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/stream.mkv");
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(mockProbeEmit).toHaveBeenCalledWith("fallback", expect.objectContaining({ from: "localRemux", to: "direct" }));
    });

    it("reads no verdict for a file on disk: a download must not be sent to the server", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockPlaysFromDisk.mockReturnValue(true);
      mockRememberedVerdict.mockResolvedValue({ app: "x", at: 1, reason: "below realtime at start", produceSeconds: 9, segmentSeconds: 6, thermal: "nominal", strikes: 2 });

      const { ref } = await mount({ videoId: "video-1" });

      expect(mockRememberedVerdict).not.toHaveBeenCalled();
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
    });

    it("falls back to the server when the engine cannot take the file", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(false);

      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(result.sourceUri).toBe("https://server/Videos/id/master.m3u8");
      expect(mockStartLocalRemux).not.toHaveBeenCalled();
    });

    it("falls back to the server when the engine session throws", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockStartLocalRemux.mockRejectedValue(new Error("engine unavailable"));

      const { ref } = await mount({ videoId: "video-1" });

      const result = ref.current!.get();
      expect(result.sourceUri).toBe("https://server/Videos/id/master.m3u8");
      expect(result.state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
    });

    it("routes a direct-playable file off direct play when the link measures under the source", async () => {
      mockRememberedBitrate.mockResolvedValue(4_000_000); // source is 8 Mbps
      mockCanRemux.mockResolvedValue(true);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ mode: "localRemux" });
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
    });

    it("keeps the gateway when the link carries the source", async () => {
      mockRememberedBitrate.mockResolvedValue(20_000_000);
      mockCanRemux.mockResolvedValue(true);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ mode: "localRemux" });
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
    });
  });

  describe("live channels", () => {
    function liveChannel(overrides: Partial<JellyfinVideoItem> = {}) {
      return videoItem({
        Id: "video-1",
        Type: "TvChannel",
        RunTimeTicks: undefined,
        MediaSources: [{ Id: "source-1", Container: "hls", IsInfiniteStream: true }],
        PlaySessionId: "ps-1",
        LiveStreamId: "ls-1",
        liveStreamUrl: "https://origin/live/high.m3u8",
        ...overrides,
      });
    }
    /** A channel resolved from its origin: nothing opened on the server. */
    const originChannel = () => liveChannel({ LiveStreamId: undefined });
    beforeEach(() => {
      (isLiveSource as jest.Mock).mockReturnValue(true);
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockDetails.mockResolvedValue(liveChannel());
      (openChannel as jest.Mock).mockReset().mockRejectedValue(new Error("The server did not open video-1"));
    });

    it("shows a full provider on the first relay reservation without ordinary video retries", async () => {
      jest.useFakeTimers();
      try {
        mockDetails.mockRejectedValue(new LiveProviderFullError("No connection left on the provider"));
        const { ref } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({
          type: "ERROR",
          error: "Your live TV provider limits how many streams can play at once, and another device is using them",
          canRetryWithTranscode: false,
          ref: { id: "PB-LIVE-LIMIT" },
        });
        await act(async () => jest.advanceTimersByTimeAsync(AUTOMATIC_RETRY_BUDGET_MS));
        expect(mockDetails).toHaveBeenCalledTimes(1);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("checks for a recording that took the provider while the initial relay was opening", async () => {
      const admit = jest.spyOn(recordingHold, "admitOnOneConnection").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      try {
        mockDetails.mockRejectedValue(new LiveProviderFullError("No connection left on the provider"));
        const { ref } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false, ref: { id: "PB-LIVE-RECORDING" } });
      } finally {
        admit.mockRestore();
      }
    });

    it("retries an initial refusal only during the one-connection admission window", async () => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
      try {
        recordingHold.admitUntilPlaying("video-1", Date.now() - recordingHold.ADMIT_WAIT_MS + 500);
        mockDetails.mockRejectedValue(new LiveProviderFullError("No connection left on the provider"));
        const { ref } = await mount({ videoId: "video-1" });
        expect(mockProbeEmit).toHaveBeenCalledWith("error", expect.objectContaining({ mode: "metadata", willRetry: true }));
        await act(async () => jest.advanceTimersByTimeAsync(500));
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false, ref: { id: "PB-LIVE-LIMIT" } });
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      } finally {
        recordingHold.admitUntilPlaying(null);
        jest.useRealTimers();
      }
    });

    it("keeps a live source that finished probing late and delivers segment zero after 40 seconds", async () => {
      mockDetails.mockResolvedValue(originChannel());
      mockPreflight = () => null;
      jest.useFakeTimers();
      let ready = false;
      mockProgress = () =>
        ready
          ? { alive: true, bytesRead: 470092, elapsedSeconds: 40, readSeconds: 8.16, readWindowSeconds: 8.22, sourceState: "ready" }
          : { alive: true, bytesRead: 22900, elapsedSeconds: 20, readSeconds: 0, sourceState: "warming" };
      try {
        const { ref, renderer } = await mount({ videoId: "video-1" });
        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        ready = true;
        await act(async () => {
          jest.advanceTimersByTime(20_000);
        });
        expect(mockProbeEmit).toHaveBeenCalledWith("preflight", expect.objectContaining({ extendedSeconds: 40 }));
        await act(async () => {
          jest.advanceTimersByTime(1790);
          throughputListener!({ generation: 0, segment: 0, produceSeconds: 10, segmentSeconds: 5, readSeconds: 10, cushion: 0, throttled: false, thermal: "nominal" });
        });
        expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(mockProbeEmit).not.toHaveBeenCalledWith("error", expect.anything());
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it("plays a channel read from its origin with no server open", async () => {
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(openChannel).not.toHaveBeenCalled();
      expect(closeLiveStream).not.toHaveBeenCalled();
    });

    it("reopens a channel the engine could not start, never opening it on the server", async () => {
      mockDetails.mockResolvedValue(originChannel());
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Input/output error" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(openChannel).not.toHaveBeenCalled();
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("releases the channel's open when its engine start fails, before opening it again", async () => {
      mockDetails.mockResolvedValue(liveChannel());
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Input/output error" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(closeLiveStream).toHaveBeenCalledWith("ls-1");
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
    });

    it("reopens a channel on the engine whatever the server transcoding setting says", async () => {
      updateUiPreferences({ serverTranscoding: "never" });
      try {
        mockPreflight = () => null;
        mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Input/output error" });
        const { ref } = await mount({ videoId: "video-1" });
        expect(openChannel).not.toHaveBeenCalled();
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true, ref: { id: "PB-ENGINE-FAILED", lane: "ENG" } });
      } finally {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
      }
    });

    it("plays a channel as a live session on the engine", async () => {
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockReporterArgs.current?.isLiveRef?.current).toBe(true);
    });

    describe("adaptive start buffer on under-delivery", () => {
      const starving = { produceSeconds: 9, segmentSeconds: 6, readSeconds: 8, cushion: 0, throttled: false };
      beforeEach(() => {
        resetLiveStartBuffersForTests();
        mockDetails.mockResolvedValue(originChannel());
      });
      afterEach(() => resetLiveStartBuffersForTests());

      async function playToStable() {
        const mounted = await mount({ videoId: "video-1" });
        await act(async () => {
          jest.advanceTimersByTime(1);
        });
        expect(mounted.ref.current!.get().state.type).toBe("INITIALIZING_PLAYER");
        await act(async () => {
          mounted.ref.current!.get().videoCallbacks.onLoad({ duration: 0 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => mounted.ref.current!.get().play());
        await act(async () => {
          mounted.ref.current!.get().videoCallbacks.onProgress({ currentTime: 1, playableDuration: 60, seekableDuration: 120 } as never);
          mounted.ref.current!.get().videoCallbacks.onProgress({ currentTime: 2, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        expect(mounted.ref.current!.get().state.type).toBe("PLAYING");
        return mounted;
      }

      const feed = async () => {
        await act(async () => {
          throughputListener!({ ...starving, segment: 1 });
          throughputListener!({ ...starving, segment: 2 });
          throughputListener!({ ...starving, segment: 3 });
        });
      };

      it("counts an early stall once even when three slow segments straddle the first minute", async () => {
        jest.useFakeTimers();
        try {
          const { ref, renderer } = await playToStable();
          await act(async () => {
            ref.current!.get().videoCallbacks.onPlaybackStateChanged({ isPlaying: true, isSeeking: false } as never);
            jest.advanceTimersByTime(55_000);
            throughputListener!({ ...starving, segment: 1 });
            throughputListener!({ ...starving, segment: 2 });
            ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
          });
          expect(liveStartBufferSeconds("video-1")).toBe(6);
          await act(async () => {
            jest.advanceTimersByTime(6000);
            ref.current!.get().videoCallbacks.onBuffer({ isBuffering: false });
            throughputListener!({ ...starving, segment: 3 });
          });
          expect(liveStartBufferSeconds("video-1")).toBe(6);
          expect(mockProbeEmit).not.toHaveBeenCalledWith("rebuffer", expect.anything());
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
        }
      });

      it("does not escalate a first-minute stall still active after three more slow segments", async () => {
        jest.useFakeTimers();
        try {
          const { ref, renderer } = await playToStable();
          await act(async () => {
            jest.advanceTimersByTime(55_000);
            ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
            jest.advanceTimersByTime(30_000);
          });
          await feed();
          expect(liveStartBufferSeconds("video-1")).toBe(6);
          expect(mockProbeEmit).not.toHaveBeenCalledWith("rebuffer", expect.anything());
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
        }
      });

      it("does not reopen during the first minute even when only playhead progress reports playback", async () => {
        jest.useFakeTimers();
        try {
          const { renderer } = await playToStable();
          await feed();
          expect(liveStartBufferSeconds("video-1")).toBe(2);
          expect(mockProbeEmit).not.toHaveBeenCalledWith("rebuffer", expect.anything());
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
        }
      });

      it("keeps playing through three slightly late five-second MLB segments", async () => {
        jest.useFakeTimers();
        try {
          const { ref, renderer } = await playToStable();
          await act(async () => {
            jest.advanceTimersByTime(60_000);
            [5.3, 5.19, 5.39].forEach((produceSeconds, i) => {
              throughputListener!({ ...starving, segment: 20 + i, segmentSeconds: 5, produceSeconds, readSeconds: produceSeconds - 0.01, cushion: 1 });
            });
          });
          expect(ref.current!.get().state.type).toBe("PLAYING");
          expect(mockProbeEmit).not.toHaveBeenCalledWith("rebuffer", expect.anything());
          expect(liveStartBufferSeconds("video-1")).toBe(2);
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
        }
      });

      it("autoplays the deeper session and ignores the automatic subtitle deselection during replacement", async () => {
        jest.useFakeTimers();
        const { saveSubtitlePreference } = jest.requireMock("@/services/subtitlePreference");
        (getSubtitlePreferenceSync as jest.Mock).mockReturnValue({ kind: "language", tag: "en" });
        (selectedTextTrackFor as jest.Mock).mockImplementation(jest.requireActual("@/services/subtitlePreference").selectedTextTrackFor);
        try {
          const { ref, renderer } = await playToStable();
          const current = () => ref.current!.get();
          const report = (selected: boolean) => current().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, language: "en", selected }] } as never);
          await act(async () => report(true));
          expect(current().selectedTextTrack).toMatchObject({ type: "language", value: "en" });
          mockStartLocalRemux.mockResolvedValue("http://127.0.0.1:9999/s/new/master.m3u8");
          await act(async () => {
            jest.advanceTimersByTime(60_000);
          });
          await feed();
          for (let i = 0; i < 5; i++)
            await act(async () => {
              jest.advanceTimersByTime(20);
            });
          expect(current().sourceUri).toContain("/new/");
          expect(current().state.type).toBe("INITIALIZING_PLAYER");
          (observedFromReport as jest.Mock).mockReturnValue({ kind: "off" });
          await act(async () => {
            report(false);
            jest.advanceTimersByTime(SUBTITLE_CAPTURE_SETTLE_MS + 1);
          });
          expect(saveSubtitlePreference).not.toHaveBeenCalled();
          await act(async () => {
            current().videoCallbacks.onLoad({ duration: 10 } as never);
            jest.advanceTimersByTime(101);
          });
          expect(current().paused).toBe(false);
          await act(async () => {
            current().videoCallbacks.onProgress({ currentTime: 1 } as never);
            current().videoCallbacks.onProgress({ currentTime: 2 } as never);
            jest.advanceTimersByTime(501);
          });
          expect(current().state.type).toBe("PLAYING");
          expect(current().selectedTextTrack).toMatchObject({ type: "language", value: "en" });
          await act(async () => renderer.unmount());
        } finally {
          (getSubtitlePreferenceSync as jest.Mock).mockReturnValue({ kind: "system" });
          (selectedTextTrackFor as jest.Mock).mockReturnValue({ type: "system" });
          jest.useRealTimers();
        }
      });

      it("steps the start buffer up once the feed under-delivers after the first minute", async () => {
        jest.useFakeTimers();
        try {
          const { ref, renderer } = await playToStable();
          expect(liveStartBufferSeconds("video-1")).toBe(2);
          mockProbeEmit.mockClear();
          await act(async () => {
            jest.advanceTimersByTime(60_000);
          });
          await feed();
          expect(liveStartBufferSeconds("video-1")).toBe(6);
          // A deliberate reopen, not a failure: it reports a rebuffer and raises no error.
          expect(mockProbeEmit).toHaveBeenCalledWith("rebuffer", { mode: "localRemux" });
          expect(mockProbeEmit).not.toHaveBeenCalledWith("error", expect.anything());
          expect(ref.current!.get().state.type).not.toBe("ERROR");
          jest.clearAllTimers();
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
        }
      });

      it("does not step before stable playback", async () => {
        const { renderer } = await mount({ videoId: "video-1" });
        await feed();
        expect(liveStartBufferSeconds("video-1")).toBe(2);
        await act(async () => renderer.unmount());
      });

      it("does not step a channel on a one-connection provider", async () => {
        mockOneConnection.mockReturnValue(true);
        jest.useFakeTimers();
        try {
          const { renderer } = await playToStable();
          await act(async () => {
            jest.advanceTimersByTime(60_000);
          });
          await feed();
          expect(liveStartBufferSeconds("video-1")).toBe(2);
          jest.clearAllTimers();
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
          mockOneConnection.mockReturnValue(false);
        }
      });

      it("does not step a hardware tuner channel, so the tuner is never released on under-delivery", async () => {
        mockDetails.mockResolvedValue(liveChannel({ LiveStreamId: undefined, MediaSources: [{ Id: "source-1", Protocol: "udp", Path: "http://10.0.0.5:5004/auto/v6.1", IsInfiniteStream: true }] }));
        jest.useFakeTimers();
        try {
          const { renderer } = await playToStable();
          await act(async () => {
            jest.advanceTimersByTime(60_000);
          });
          await feed();
          expect(liveStartBufferSeconds("video-1")).toBe(2);
          jest.clearAllTimers();
          await act(async () => renderer.unmount());
        } finally {
          jest.useRealTimers();
        }
      });
    });

    it("reads a channel's playing audio language from the player's selected track, not from the server's track list", async () => {
      jest.useFakeTimers();
      try {
        // The server lists English first and default; the stream plays Spanish.
        (getAudioTracks as jest.Mock).mockReturnValue([
          { Index: 1, Language: "eng", IsDefault: true },
          { Index: 2, Language: "spa", IsDefault: false },
        ]);
        mockDetails.mockResolvedValue(
          liveChannel({
            LiveStreamId: undefined,
            MediaStreams: [
              { Type: "Audio", Index: 1, Codec: "aac", Language: "eng", IsDefault: true },
              { Type: "Audio", Index: 2, Codec: "aac", Language: "spa" },
            ],
          }),
        );
        const { ref, renderer } = await mount({ videoId: "video-1" });
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 0 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        (getSubtitlePreferenceSync as jest.Mock).mockClear();
        await act(async () =>
          ref.current!.get().videoCallbacks.onAudioTracks({
            audioTracks: [
              { index: 0, language: "es", selected: true },
              { index: 1, language: "en", selected: false },
            ],
          } as never),
        );
        await act(async () => ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, language: "es", selected: false }] } as never));
        expect(getSubtitlePreferenceSync).toHaveBeenCalledWith("es");
        expect(getSubtitlePreferenceSync).not.toHaveBeenCalledWith("eng");
        await act(async () => renderer.unmount());
      } finally {
        (getAudioTracks as jest.Mock).mockReturnValue([]);
        jest.useRealTimers();
      }
    });

    it("reopens a channel frozen past the stall deadline, keeping its report session", async () => {
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });

      jest.useFakeTimers();
      try {
        mockResetSession.mockClear();
        await act(async () => {
          ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
        });
        await act(async () => {
          jest.advanceTimersByTime(LIVE_STALL_DEADLINE_MS - 1_000);
        });
        expect(ref.current!.get().state.type).not.toBe("ERROR");

        await act(async () => {
          jest.advanceTimersByTime(1_100);
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
        expect(mockResetSession).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("keeps a live channel whose playhead moves again inside the stall deadline", async () => {
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });

      jest.useFakeTimers();
      try {
        await act(async () => {
          ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
          jest.advanceTimersByTime(10_000);
          ref.current!.get().videoCallbacks.onBuffer({ isBuffering: false });
          jest.advanceTimersByTime(LIVE_STALL_DEADLINE_MS);
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
        expect(ref.current!.get().state.type).not.toBe("ERROR");
      } finally {
        jest.useRealTimers();
      }
    });

    it("lets AVPlayer recover from early live stalls while learning the next start buffer once per stall", async () => {
      resetLiveStartBuffersForTests();
      mockDetails.mockResolvedValue(originChannel());
      const { ref, renderer } = await mount({ videoId: "video-1" });
      jest.useFakeTimers();
      try {
        await act(async () => {
          ref.current!.get().play();
          ref.current!.get().videoCallbacks.onPlaybackStateChanged({ isPlaying: true, isSeeking: false } as never);
        });
        for (const [recoveryMs, nextBuffer] of [
          [2843, 6],
          [360, 15],
        ]) {
          await act(async () => {
            jest.advanceTimersByTime(10_000);
            ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
            ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
          });
          expect(liveStartBufferSeconds("video-1")).toBe(nextBuffer);
          expect(ref.current!.get().paused).toBe(false);
          await act(async () => {
            jest.advanceTimersByTime(recoveryMs);
            ref.current!.get().videoCallbacks.onBuffer({ isBuffering: false });
          });
          expect(ref.current!.get().paused).toBe(false);
        }
        await act(async () => {
          jest.advanceTimersByTime(LIVE_STALL_DEADLINE_MS);
        });
        expect(ref.current!.get().state.type).not.toBe("ERROR");
        expect(liveStartBufferSeconds("video-1")).toBe(15);
      } finally {
        await act(async () => renderer.unmount());
        jest.useRealTimers();
        resetLiveStartBuffersForTests();
      }
    });

    it("preserves a viewer pause during early live buffering and recovery", async () => {
      resetLiveStartBuffersForTests();
      mockDetails.mockResolvedValue(originChannel());
      const { ref, renderer } = await mount({ videoId: "video-1" });
      jest.useFakeTimers();
      try {
        await act(async () => {
          ref.current!.get().play();
          ref.current!.get().videoCallbacks.onPlaybackStateChanged({ isPlaying: true, isSeeking: false } as never);
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
        });
        expect(ref.current!.get().paused).toBe(false);
        await act(async () => {
          ref.current!.get().pause();
          ref.current!.get().videoCallbacks.onBuffer({ isBuffering: false });
          jest.advanceTimersByTime(15_000);
        });
        expect(ref.current!.get().paused).toBe(true);
      } finally {
        await act(async () => renderer.unmount());
        jest.useRealTimers();
        resetLiveStartBuffersForTests();
      }
    });

    it("leaves a live channel's start buffer alone when it stalls after its first minute", async () => {
      resetLiveStartBuffersForTests();
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });

      jest.useFakeTimers();
      try {
        await act(async () => {
          ref.current!.get().videoCallbacks.onPlaybackStateChanged({ isPlaying: true, isSeeking: false } as never);
          ref.current!.get().play();
        });
        await act(async () => {
          jest.advanceTimersByTime(61_000);
          ref.current!.get().videoCallbacks.onBuffer({ isBuffering: true });
        });
        expect(ref.current!.get().paused).toBe(false);
        expect(liveStartBufferSeconds("video-1")).toBe(2);
      } finally {
        jest.useRealTimers();
        resetLiveStartBuffersForTests();
      }
    });

    it("reopens an origin channel on the engine after every drop, never opening it on the server", async () => {
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });
      const dropAndRetry = async (waitMs: number) => {
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { errorString: "dropped", code: -12885 } } as never);
          await new Promise((resolve) => setImmediate(resolve));
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
      };

      await dropAndRetry(600);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
      await dropAndRetry(1_100);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(3);
      expect(openChannel).not.toHaveBeenCalled();
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
    });

    it("fails a warming ring session that already ended at once, and opens the channel again", async () => {
      // Ended before the pre-flight subscribed: no segment and no failure report will ever arrive.
      mockPreflight = () => null;
      mockProgress = () => ({ alive: false, bytesRead: 0, readSeconds: 0, elapsedSeconds: 1 });
      mockTakeHot.mockImplementationOnce(() => ({ channelId: "video-1", details: originChannel(), url: "http://127.0.0.1:9999/s/warm/master.m3u8", token: "token-warm", ready: false }));
      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
      expect(openChannel).not.toHaveBeenCalled();
    });

    it("fails a cold start whose session already ended the same way, and opens the channel again", async () => {
      mockPreflight = () => null;
      mockProgress = () => ({ alive: false, bytesRead: 0, readSeconds: 0, elapsedSeconds: 1 });
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });

      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
    });

    it("binds a ready ring session without asking the engine whether it lives", async () => {
      mockTakeHot.mockImplementationOnce(() => ({ channelId: "video-1", details: originChannel(), url: "http://127.0.0.1:9999/s/hot/master.m3u8", token: "token-hot", ready: true }));
      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/hot/master.m3u8");
      expect(engineProgress).not.toHaveBeenCalled();
    });

    it("takes a ring session still cutting its first segments and times it, opening nothing again", async () => {
      const WARM = "http://127.0.0.1:9999/s/warm/master.m3u8";
      mockTakeHot.mockImplementationOnce(() => ({ channelId: "video-1", details: originChannel(), url: WARM, token: "token-warm", ready: false }));
      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBe(WARM);
      expect(mockDetails).not.toHaveBeenCalled();
      expect(mockStartLocalRemux).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("draws the image track AVPlayer asks the engine for, and stops at a report that nothing is selected", async () => {
      const found = [{ index: 3, name: "eng", language: "eng", vttUrl: "", localVtt: "", isDefault: false, isForced: false, isImage: true, isEngineText: false }];
      (liveSubtitleRenditions as jest.Mock).mockResolvedValueOnce(found);
      (resolveSubtitlePick as jest.Mock).mockReturnValue({ imageStreamIndex: null, rendition: null, ordinal: null });
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });
      const request = (streamIndex: number, requestedAt: number) =>
        act(async () => {
          mockSubtitleRequest!({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", streamIndex, requestedAt });
        });

      await request(3, Date.now() + 1);
      expect(ref.current!.get().activeImageSubtitleStream).toBe(3);
      // A stream the engine did not publish as an image track draws nothing.
      await request(7, Date.now() + 2);
      expect(ref.current!.get().activeImageSubtitleStream).toBe(3);

      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, title: "eng", language: "eng", type: "text/vtt", selected: false }] } as never);
      });
      expect(ref.current!.get().activeImageSubtitleStream).toBeNull();
      // A request that left before the deselect is the old selection's.
      await request(3, Date.now() - 1_000);
      expect(ref.current!.get().activeImageSubtitleStream).toBeNull();
      await request(3, Date.now() + 5);
      expect(ref.current!.get().activeImageSubtitleStream).toBe(3);
    });

    it("resolves subtitle picks against the tracks the engine found on the channel", async () => {
      const found = [{ index: 4, name: "deu", language: "deu", vttUrl: "", localVtt: "", isDefault: false, isForced: false, isImage: true, isEngineText: false }];
      (liveSubtitleRenditions as jest.Mock).mockResolvedValueOnce(found);
      (resolveSubtitlePick as jest.Mock).mockReturnValue({ imageStreamIndex: 4, rendition: found[0], ordinal: 0 });
      mockDetails.mockResolvedValue(originChannel());
      const { ref } = await mount({ videoId: "video-1" });

      await act(async () => {
        ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, title: "deu", language: "deu", type: "text/vtt", selected: true }] } as never);
      });
      expect(resolveSubtitlePick).toHaveBeenCalledWith(found, expect.anything(), null);
    });

    it("plays through the engine when it opens, and never builds a server URL of its own", async () => {
      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(closeLiveStream).not.toHaveBeenCalled();
    });

    it("binds a hot ring session with no open, no engine start and no pre-flight, and stops it on teardown", async () => {
      const HOT = "http://127.0.0.1:9999/s/hot/master.m3u8";
      mockTakeHot.mockImplementationOnce(() => ({ channelId: "video-1", details: liveChannel(), url: HOT, token: "token-hot", ready: true }));
      const { ref, renderer } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBe(HOT);
      expect(mockDetails).not.toHaveBeenCalled();
      expect(mockStartLocalRemux).not.toHaveBeenCalled();

      await act(async () => {
        renderer.unmount();
      });
      expect(mockStopLocalRemux).toHaveBeenCalledWith("token-hot");
      expect(closeLiveStream).toHaveBeenCalledWith("ls-1");
    });

    it("hands a channel that was playing to the ring on teardown instead of stopping it", async () => {
      mockRetain.mockImplementationOnce(() => true);
      const { ref, renderer } = await mount({ videoId: "video-1" });
      await act(async () => {
        ref.current!.get().videoCallbacks.onLoad({ duration: 0, currentTime: 0, naturalSize: { width: 1280, height: 720, orientation: "landscape" } } as never);
      });
      await act(async () => {
        ref.current!.get().play();
      });
      await act(async () => {
        ref.current!.get().videoCallbacks.onProgress({ currentTime: 0.75, playableDuration: 6, seekableDuration: 0 } as never);
        ref.current!.get().videoCallbacks.onProgress({ currentTime: 1, playableDuration: 6, seekableDuration: 0 } as never);
        await new Promise((resolve) => setTimeout(resolve, 600));
      });

      await act(async () => {
        renderer.unmount();
      });
      expect(mockRetain).toHaveBeenCalledWith({
        channelId: "video-1",
        details: expect.objectContaining({ LiveStreamId: "ls-1" }),
        url: "http://127.0.0.1:9999/s/abc/master.m3u8",
        token: "abc",
      });
      expect(mockStopLocalRemux).not.toHaveBeenCalledWith("abc");
      expect(closeLiveStream).not.toHaveBeenCalled();
    });

    it("builds no server URL when the engine cannot open the channel", async () => {
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Input/output error" });

      await mount({ videoId: "video-1" });

      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(mockProbeEmit).toHaveBeenCalledWith("error", { mode: "localRemux", message: "engine failed: open_input: Input/output error", willRetry: true });
    });

    it("keeps the engine when segment 0 runs below realtime, with no verdict", async () => {
      mockPreflight = () => ({
        token: "token:http://127.0.0.1:9999/s/abc/master.m3u8",
        generation: 0,
        segment: 0,
        produceSeconds: 9,
        segmentSeconds: 2,
        cushion: 0,
        throttled: false,
        thermal: "nominal",
      });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockRecordVerdict).not.toHaveBeenCalled();
      expect(mockStopLocalRemux).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("ends in the error when the engine reports the channel gone for good", async () => {
      mockDetails.mockResolvedValue(liveChannel());
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "live input gone: Server returned 404 Not Found" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false });
      expect(closeLiveStream).toHaveBeenCalledWith("ls-1");
    });

    it("says the provider's streams are in use when the channel's open gets a 429, without opening it on the server", async () => {
      mockDetails.mockResolvedValue(originChannel());
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Server returned 429 Too Many Requests" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toEqual({
        type: "ERROR",
        error: "Your live TV provider limits how many streams can play at once, and another device is using them",
        canRetryWithTranscode: false,
        ref: { id: "PB-LIVE-LIMIT", lane: "ENG" },
      });
      expect(openChannel).not.toHaveBeenCalled();
      expect(noteOpenFailed).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("says the same on a server-lane channel whose 429 would come back through the server", async () => {
      mockPreflight = () => null;
      mockFailure = () => ({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", message: "open_input: Server returned 429 Too Many Requests" });

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", ref: { id: "PB-LIVE-LIMIT", lane: "ENG" } });
      expect(closeLiveStream).toHaveBeenCalledWith("ls-1");
    });

    it("refuses a channel whose open gave the engine nothing to read, never starting it on the server", async () => {
      mockDetails.mockResolvedValue(liveChannel({ liveStreamUrl: undefined }));
      mockCanRemux.mockResolvedValue(false);

      const { ref } = await mount({ videoId: "video-1" });

      expect(ref.current!.get().sourceUri).toBeNull();
      expect(mockStartLocalRemux).not.toHaveBeenCalled();
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false });
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("retries a live item that has enough buffered media but still hasn't loaded after ten seconds", async () => {
      jest.useFakeTimers();
      try {
        const { ref, renderer } = await mount({ videoId: "video-1" });
        await act(async () => {
          jest.advanceTimersByTime(20);
        });
        expect(ref.current!.get().state.type).toBe("INITIALIZING_PLAYER");
        (engineProgress as jest.Mock).mockResolvedValueOnce({ alive: true, bufferedSeconds: 30 });
        await act(async () => {
          jest.advanceTimersByTime(10_000);
        });
        await act(async () => {
          jest.advanceTimersByTime(1);
        });
        expect(ref.current!.get().state.type).toBe("ERROR");
        expect(mockStopLocalRemux).toHaveBeenCalledWith("abc");
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it("treats a stream the player has not opened in 45s as dropped", async () => {
      jest.useFakeTimers();
      try {
        const { ref } = await mount({ videoId: "video-1" });
        // The engine lane's deferred steps ride timers under fake time; a few short advances land it.
        for (let round = 0; round < 5 && ref.current!.get().state.type !== "INITIALIZING_PLAYER"; round++) {
          await act(async () => {
            jest.advanceTimersByTime(20);
            for (let hop = 0; hop < 10; hop++) await Promise.resolve();
          });
        }
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER" });
        await act(async () => {
          jest.advanceTimersByTime(44_000);
        });
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER" });
        await act(async () => {
          jest.advanceTimersByTime(1_500);
        });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", error: "Playback stalled while waiting for the server", canRetryWithTranscode: true });
        expect(mockStopLocalRemux).toHaveBeenCalledWith("abc");
      } finally {
        jest.useRealTimers();
      }
    });

    it("reopens on the engine after each drop, waiting longer each time, and never moves to the server", async () => {
      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");

      const drop = async () => {
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { errorString: "dropped", code: -12885 } } as never);
          await new Promise((resolve) => setImmediate(resolve));
        });
      };
      const wait = async (ms: number) => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
      };

      await drop();
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
      await wait(600);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);

      await drop();
      await wait(600);
      // The second drop waits a second, not half of one.
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
      await wait(500);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(3);
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
    });

    it("ignores a native failure that names a source the player moved on from", async () => {
      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");

      await act(async () => {
        ref.current!.get().videoCallbacks.onError({ error: { errorString: "gone", code: -1100 }, uri: "http://127.0.0.1:9999/s/left/master.m3u8" } as never);
        await new Promise((resolve) => setImmediate(resolve));
      });

      expect(ref.current!.get().state.type).not.toBe("ERROR");
      expect(mockStopLocalRemux).not.toHaveBeenCalled();
      expect(closeLiveStream).not.toHaveBeenCalled();
    });

    it("errors on a 401 without reopening the channel", async () => {
      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");

      await act(async () => {
        ref.current!.get().videoCallbacks.onError({ error: { errorString: "401 Unauthorized", code: -1013 } } as never);
        await new Promise((resolve) => setImmediate(resolve));
      });
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
    });

    it("closes the open of a ring session that lands after a flip, along with its engine", async () => {
      mockDetails.mockImplementation(async (id: string) => liveChannel({ Id: id, LiveStreamId: `ls-${id}` }));
      let handSession!: (session: unknown) => void;
      mockTakeHot.mockImplementationOnce(() => new Promise((resolve) => (handSession = resolve)));
      const { ref, renderer } = await mount({ videoId: "video-1" });

      await act(async () => {
        renderer.update(<Harness ref={ref} videoId="video-2" />);
      });
      await act(async () => {
        for (let hop = 0; hop < 20; hop++) await Promise.resolve();
      });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      (closeLiveStream as jest.Mock).mockClear();
      mockStopLocalRemux.mockClear();

      await act(async () => {
        handSession({ channelId: "video-1", details: liveChannel({ LiveStreamId: "ls-ring" }), url: "http://127.0.0.1:9999/s/ring/master.m3u8", token: "token-ring", ready: true });
        for (let hop = 0; hop < 20; hop++) await Promise.resolve();
      });
      expect(mockStopLocalRemux).toHaveBeenCalledWith("token-ring");
      expect(closeLiveStream).toHaveBeenCalledWith("ls-ring");
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
    });

    it("ignores the previous channel's failed open after a flip", async () => {
      mockDetails.mockImplementation(async (id: string) => liveChannel({ Id: id, LiveStreamId: `ls-${id}` }));
      let rejectFirst!: (error: Error) => void;
      mockStartLocalRemux.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => (rejectFirst = reject)));
      const { ref, renderer } = await mount({ videoId: "video-1" });

      await act(async () => {
        renderer.update(<Harness ref={ref} videoId="video-2" />);
      });
      await act(async () => {
        for (let hop = 0; hop < 20; hop++) await Promise.resolve();
      });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      (closeLiveStream as jest.Mock).mockClear();

      await act(async () => {
        rejectFirst(new Error("outgoing channel failed"));
        for (let hop = 0; hop < 20; hop++) await Promise.resolve();
      });
      expect(closeLiveStream).not.toHaveBeenCalled();
      expect(ref.current!.get().state.type).not.toBe("ERROR");
    });
  });

  describe("stale runs", () => {
    const setTV = (value: boolean) => Object.defineProperty(Platform, "isTV", { configurable: true, value });
    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    afterEach(() => setTV(false));

    it("an item change while the engine lane is starting starts nothing for the old item, and the stale session is stopped", async () => {
      mockDetails.mockImplementation(async (id: string) => videoItem({ Id: id }));
      mockNeedsTranscoding.mockImplementation((details: JellyfinVideoItem) => details.Id === "video-1");
      mockCanRemux.mockImplementation(async (details: JellyfinVideoItem) => details.Id === "video-1");
      let resolveA: (url: string) => void = () => {};
      mockStartLocalRemux.mockImplementationOnce(() => new Promise<string>((resolve) => (resolveA = resolve)));

      const { ref, renderer } = await mount({ videoId: "video-1" });
      await act(flush);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);

      await act(async () => {
        renderer.update(<Harness ref={ref} videoId="video-2" />);
      });
      await act(flush);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");

      await act(async () => {
        resolveA("http://127.0.0.1:9999/s/stale/master.m3u8");
      });
      await act(flush);
      expect(mockStopLocalRemux).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/stale/master.m3u8");
      expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
    });

    it("a metadata failure from an item the player already left raises no error", async () => {
      let rejectFirst!: (error: Error) => void;
      mockDetails.mockImplementation(async (id: string) => videoItem({ Id: id }));
      mockDetails.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectFirst = reject)));
      const { ref, renderer } = await mount({ videoId: "video-1" });

      await act(async () => {
        renderer.update(<Harness ref={ref} videoId="video-2" />);
      });
      await act(flush);
      await act(async () => {
        rejectFirst(new Error("channel open timed out"));
      });
      await act(flush);

      expect(ref.current!.get().state.type).not.toBe("ERROR");
      expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
    });

    it("a pre-flight gone stale at its deadline leaves the next item's engine session for its own teardown", async () => {
      const A = "http://127.0.0.1:9999/s/a/master.m3u8";
      const B = "http://127.0.0.1:9999/s/b/master.m3u8";
      mockDetails.mockImplementation(async (id: string) => videoItem({ Id: id }));
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockStartLocalRemux.mockResolvedValueOnce(A).mockResolvedValue(B);
      mockPreflight = () => null;
      jest.useFakeTimers();
      try {
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);

        mockPreflight = () => ({ token: `token:${B}`, generation: 0, segment: 0, produceSeconds: 1, segmentSeconds: 6, cushion: 0, throttled: false, thermal: "nominal" });
        await act(async () => {
          renderer.update(<Harness ref={ref} videoId="video-2" />);
        });
        for (let round = 0; round < 5 && ref.current!.get().sourceUri !== B; round++) {
          await act(async () => {
            jest.advanceTimersByTime(20);
            await flush();
          });
        }
        expect(ref.current!.get().sourceUri).toBe(B);

        // The first item's pre-flight reaches its deadline only now, with the second session live.
        await act(async () => {
          jest.advanceTimersByTime(20_000);
          await flush();
        });
        expect(mockStopLocalRemux).toHaveBeenCalledWith(`token:${A}`);
        mockStopLocalRemux.mockClear();

        await act(async () => {
          renderer.unmount();
        });
        expect(mockStopLocalRemux).toHaveBeenCalledWith(`token:${B}`);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("session teardown", () => {
    it("stops the engine session this player started when it unmounts", async () => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);

      const { renderer } = await mount({ videoId: "video-1" });
      expect(mockStopLocalRemux).not.toHaveBeenCalled();

      await act(async () => {
        renderer.unmount();
      });

      expect(mockStopLocalRemux).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(stopPlaylistShim).toHaveBeenCalled();
    });

    it("starts no session to stop on the direct lane", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      const { renderer } = await mount({ videoId: "video-1" });

      await act(async () => {
        renderer.unmount();
      });

      expect(mockStopLocalRemux).toHaveBeenCalledWith(null);
    });
  });

  describe("copy-only master", () => {
    const token = "token:http://127.0.0.1:9999/s/abc/master.m3u8";
    // Read-bound (8 of 9s reading) and below realtime (9s for 6s), with nothing ahead of the player.
    const starving = { token, generation: 0, produceSeconds: 9, segmentSeconds: 6, readSeconds: 8, cushion: 0, throttled: false, thermal: "nominal" };

    async function laddered(state: "copy" | "declined") {
      (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockTierDeclared = true;
      const mounted = await mount({ videoId: "video-1" });
      const tier = (subscribeEngineTier as jest.Mock).mock.calls.at(-1)![1];
      const link = (subscribeEngineLink as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => link({ bps: 1_500_000 }));
      await act(async () => tier({ token, state }));
      return { ...mounted, link };
    }

    it("takes the cap off, and no later link reading puts one under the only variant", async () => {
      const { ref, renderer, link } = await laddered("copy");
      expect(ref.current!.get().maxBitRate).toBeNull();
      await act(async () => link({ bps: 100_000 }));
      expect(ref.current!.get().maxBitRate).toBeNull();
      await act(async () => renderer.unmount());
    });

    it("rebuilds a link-bound starvation on the engine once, then hands the next to the server, without a verdict on the device", async () => {
      const { ref, renderer } = await laddered("copy");
      ref.current!.get().currentTimeRef.current = 42;
      const starts = mockStartLocalRemux.mock.calls.length;
      await act(async () => {
        throughputListener!({ ...starving, segment: 1 });
        throughputListener!({ ...starving, segment: 2 });
      });
      expect(mockStopLocalRemux).toHaveBeenCalledWith(token);
      expect(mockProbeEmit).toHaveBeenCalledWith("engineRestart", expect.objectContaining({ position: 42, reason: "copy starved on the link" }));
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await new Promise((resolve) => setImmediate(resolve));
        });
      }
      expect(mockStartLocalRemux.mock.calls.length).toBeGreaterThan(starts);
      expect(mockStartLocalRemux.mock.calls.at(-1)?.[3]).toEqual({ selectedSubtitleIndex: null });

      const tier = (subscribeEngineTier as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => tier({ token, state: "copy" }));
      await act(async () => {
        throughputListener!({ ...starving, segment: 3 });
        throughputListener!({ ...starving, segment: 4 });
      });
      expect(mockProbeEmit).toHaveBeenCalledWith("fallback", expect.objectContaining({ from: "localRemux", to: "transcode" }));
      expect(mockRecordVerdict).not.toHaveBeenCalled();
      await act(async () => renderer.unmount());
    });

    it("keeps a link-bound starvation on the engine when the ladder was declined for another reason", async () => {
      const { ref, renderer } = await laddered("declined");
      ref.current!.get().currentTimeRef.current = 42;
      await act(async () => {
        throughputListener!({ ...starving, segment: 1 });
        throughputListener!({ ...starving, segment: 2 });
      });
      expect(mockStopLocalRemux).not.toHaveBeenCalled();
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
      await act(async () => renderer.unmount());
    });
  });

  describe("player callbacks", () => {
    it("opens HDR fallback through the same complete-catalogue gateway contract", async () => {
      (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockTierDeclared = true;
      (sourceIsHdr as jest.Mock).mockReturnValue(true);
      mockStartLocalRemux.mockRejectedValueOnce(new Error("encoder unavailable"));
      const details = videoItem({
        MediaStreams: [
          { Type: "Video", Index: 0, Codec: "hevc" },
          { Type: "Audio", Index: 3, Codec: "aac" },
          { Type: "Audio", Index: 7, Codec: "truehd" },
          { Type: "Subtitle", Index: 9, Codec: "pgssub" },
        ],
      });
      mockDetails.mockResolvedValue(details);
      (getAudioTracks as jest.Mock).mockReturnValue([{ Index: 3 }, { Index: 7 }]);
      const { ref, renderer } = await mount({ videoId: "video-1", startPositionTicks: 420_000_000 });

      expect(mockStartLocalRemux).toHaveBeenLastCalledWith(details, undefined, 42, { serverVideoOnly: true, selectedSubtitleIndex: null });
      expect(offeredTierBandwidths).toHaveBeenLastCalledWith(details, { serverVideoOnly: true });
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      expect(ref.current!.get().imageSubtitleSessionUrl).toBe(ref.current!.get().sourceUri);
      expect(ref.current!.get().currentTimeRef.current).toBe(42);
      expect(ref.current!.get().forwardBufferSeconds).toBe(12);
      const listener = (subscribeEngineLink as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => listener({ bps: 1_500_000 }));
      expect(ref.current!.get().maxBitRate).toBe(1_200_000);
      await act(async () => listener({ bps: 100_000 }));
      expect(ref.current!.get().maxBitRate).toBe(496_000);
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
      await act(async () => renderer.unmount());
    });

    it.each([
      ["above", { Codec: "hevc", Width: 3840, Height: 2160 }],
      ["under", { Codec: "h264", Width: 1280, Height: 720 }],
    ])("opens a video %s the Always quality on the server gateway, leaving the cap to the link", async (_side, video) => {
      updateUiPreferences({ serverTranscoding: "always", alwaysQuality: 3 });
      try {
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        mockTierDeclared = true;
        (getQualitySettings as jest.Mock).mockResolvedValue({ mode: "fixed", index: 0, bitrate: 1_500_000 });
        mockDetails.mockResolvedValue(videoItem({ MediaStreams: [{ Type: "Video", Index: 0, ...video }] }));
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(mockCanRemux).not.toHaveBeenCalled();
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        expect(mockStartLocalRemux).toHaveBeenCalledWith(expect.objectContaining({ Id: "video-1" }), undefined, undefined, { serverVideoOnly: true, selectedSubtitleIndex: null });
        expect(ref.current!.get().state).toMatchObject({ mode: "transcode" });
        expect(ref.current!.get().maxBitRate).toBeNull();
        await act(async () => renderer.unmount());
      } finally {
        updateUiPreferences({ serverTranscoding: "linkOrFile" });
      }
    });

    it("retries a failed server gateway instead of silently dropping to an incomplete URL", async () => {
      (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
      mockStartLocalRemux.mockRejectedValue(new Error("subtitle supplier unavailable"));
      const { ref, renderer } = await mount({ videoId: "video-1" });
      expect(mockStartLocalRemux).toHaveBeenCalledWith(expect.objectContaining({ Id: "video-1" }), undefined, undefined, { serverVideoOnly: true, selectedSubtitleIndex: null });
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: true });
      expect(ref.current!.get().sourceUri).toBeNull();
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
      await act(async () => renderer.unmount());
    });

    it("plays 8K the device does not copy as one server transcode, never the gateway or a job per track", async () => {
      (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
      (needsSingleServerTranscode as jest.Mock).mockResolvedValue(true);
      (isMultiAudioAvailable as jest.Mock).mockReturnValue(true);
      (shouldUseMultiAudio as jest.Mock).mockReturnValue(true);
      const { ref, renderer } = await mount({ videoId: "video-1" });
      expect(mockStartLocalRemux).not.toHaveBeenCalled();
      expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
      expect(mockTranscodeUrl).toHaveBeenCalledTimes(1);
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
      expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/master.m3u8");
      await act(async () => renderer.unmount());
    });

    it("reports an unsupported source's server processing without losing gateway controls", async () => {
      mockCanRemux.mockResolvedValue(true);
      mockTierDeclared = true;
      mockProgress = () => ({ alive: true, bytesRead: 100, readSeconds: 1, elapsedSeconds: 2, sourceState: "unavailable", recovering: false, hasPlayableSupplier: true });
      const { ref, renderer } = await mount({ videoId: "video-1" });
      const originalUrl = ref.current!.get().sourceUri;
      expect(ref.current!.get().state).toMatchObject({ mode: "transcode" });
      const listener = (subscribeEngineLink as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => listener({ bps: 1_500_000 }));
      expect(ref.current!.get().maxBitRate).toBe(1_200_000);
      expect(ref.current!.get().sourceUri).toBe(originalUrl);
      expect(ref.current!.get().imageSubtitleSessionUrl).toBe(originalUrl);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(mockTranscodeUrl).not.toHaveBeenCalled();
      await act(async () => renderer.unmount());
    });

    it("uses the full multi-audio fallback after engine startup fails and clears its cap", async () => {
      mockCanRemux.mockResolvedValue(true);
      mockStartLocalRemux.mockRejectedValue(new Error("encoder unavailable"));
      (slipstreamEligible as jest.Mock).mockReturnValue(true);
      (getQualitySettings as jest.Mock).mockResolvedValue({ mode: "fixed", index: 1, bitrate: 896_000 });
      (getAudioTracks as jest.Mock).mockReturnValue([{ Index: 3 }, { Index: 7 }]);
      (shouldUseMultiAudio as jest.Mock).mockReturnValue(true);
      (isMultiAudioAvailable as jest.Mock).mockReturnValue(true);
      const { ref, renderer } = await mount({ videoId: "video-1", startPositionTicks: 420_000_000 });

      expect(prepareMultiAudioPlayback).toHaveBeenCalledWith("video-1", expect.objectContaining({ Id: "video-1" }), "https://server/Videos/id/master.m3u8", "key", "");
      expect(ref.current!.get()).toMatchObject({ sourceUri: "jellyfin-multi://session", maxBitRate: null, forwardBufferSeconds: null, imageSubtitleSessionUrl: null });
      expect(ref.current!.get().state).toMatchObject({ mode: "transcode" });
      expect(mockTranscodeUrl.mock.calls[0].slice(2, 6)).toEqual([undefined, undefined, undefined, undefined]);
      await act(async () => renderer.unmount());
    });

    it.each(["image", "off"])("preserves all tracks, selected audio, %s subtitles, pause and position in server-gateway recovery", async (subtitleChoice) => {
      jest.useFakeTimers();
      try {
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        mockTierDeclared = true;
        (sourceIsHdr as jest.Mock).mockReturnValue(true);
        const details = videoItem({
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "hevc" },
            { Type: "Audio", Index: 3, Codec: "aac", Language: "eng" },
            { Type: "Audio", Index: 7, Codec: "truehd", Language: "spa" },
            { Type: "Subtitle", Index: 9, Codec: "pgssub", Language: "eng" },
            { Type: "Subtitle", Index: 11, Codec: "subrip", Language: "eng" },
          ],
        });
        mockDetails.mockResolvedValue(details);
        (getAudioTracks as jest.Mock).mockImplementation(jest.requireActual("@/services/multiAudioLoader").getAudioTracks);
        (sessionSubtitleRenditions as jest.Mock).mockReturnValue([
          { index: 9, name: "English PGS", language: "eng", isImage: true },
          { index: 11, name: "English Text", language: "eng", isImage: false },
        ]);
        (resolveSubtitlePick as jest.Mock).mockImplementation(jest.requireActual("@/services/localRemux").resolveSubtitlePick);
        (observedFromReport as jest.Mock).mockImplementation(jest.requireActual("@/services/subtitlePreference").observedFromReport);
        const textTracks = (imageSelected: boolean, textSelected = false) => [
          { index: 0, title: "English PGS", language: "eng", selected: imageSelected },
          { index: 1, title: "English Text", language: "eng", selected: textSelected },
        ];
        const { ref, renderer } = await mount({ videoId: "video-1" });
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onAudioTracks({
            audioTracks: [
              { index: 0, selected: true },
              { index: 1, selected: false },
            ],
          } as never);
          ref.current!.get().videoCallbacks.onTextTracks({ textTracks: textTracks(false, true) } as never);
          jest.advanceTimersByTime(501);
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onAudioTracks({
            audioTracks: [
              { index: 0, selected: false },
              { index: 1, selected: true },
            ],
          } as never);
          ref.current!.get().videoCallbacks.onTextTracks({ textTracks: textTracks(subtitleChoice === "image") } as never);
          ref.current!.get().pause();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { code: -12971, domain: "CoreMediaErrorDomain" } } as never);
          jest.advanceTimersByTime(1);
        });
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockStartLocalRemux).toHaveBeenLastCalledWith(details, 7, 42, { serverVideoOnly: true, selectedSubtitleIndex: null });
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
        expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(ref.current!.get().imageSubtitleSessionUrl).toBe(ref.current!.get().sourceUri);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        expect(prepareMultiAudioPlayback).not.toHaveBeenCalled();
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          ref.current!.get().videoCallbacks.onAudioTracks({
            audioTracks: [
              { index: 0, selected: false },
              { index: 1, selected: true },
            ],
          } as never);
          ref.current!.get().videoCallbacks.onTextTracks({ textTracks: textTracks(false, true) } as never);
          jest.advanceTimersByTime(101);
        });
        expect(ref.current!.get().selectedAudioTrack).toEqual({ type: "index", value: "1" });
        expect(ref.current!.get().selectedTextTrack).toEqual(subtitleChoice === "image" ? { type: "index", value: "0" } : { type: "disabled" });
        await act(async () => {
          ref.current!.get().videoCallbacks.onTextTracks({ textTracks: textTracks(subtitleChoice === "image") } as never);
        });
        expect(ref.current!.get().activeImageSubtitleStream).toBe(subtitleChoice === "image" ? 9 : null);
        expect(ref.current!.get().paused).toBe(true);
        expect(ref.current!.get().currentTimeRef.current).toBe(42);
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it("holds a settled subtitle pick by ordinal so a foreground re-apply keeps it", async () => {
      jest.useFakeTimers();
      try {
        mockDetails.mockResolvedValue(
          videoItem({
            MediaStreams: [
              { Type: "Video", Index: 0, Codec: "h264" },
              { Type: "Subtitle", Index: 2, Codec: "mov_text", Language: "eng" },
              { Type: "Subtitle", Index: 3, Codec: "mov_text", Language: "jpn" },
            ],
          }),
        );
        (observedFromReport as jest.Mock).mockImplementation(jest.requireActual("@/services/subtitlePreference").observedFromReport);
        const { ref, renderer } = await mount({ videoId: "video-1" });
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onTextTracks({
            textTracks: [
              { index: 0, language: "en", selected: false },
              { index: 1, language: "ja", selected: true },
            ],
          } as never);
          jest.advanceTimersByTime(5000);
        });
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "1" });
        const settles = () =>
          [...(logger.debug as jest.Mock).mock.calls, ...(logger.info as jest.Mock).mock.calls].filter(([message]) => /nothing to remember|remembering the viewer/.test(String(message))).length;
        const before = settles();
        await act(async () => {
          ref.current!.get().videoCallbacks.onTextTracks({
            textTracks: [
              { index: 0, language: "en", selected: false },
              { index: 1, language: "ja", selected: true },
            ],
          } as never);
          jest.advanceTimersByTime(5000);
        });
        // An unchanged re-report (a variant switch) is not a choice to weigh.
        expect(settles()).toBe(before);
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ["audio", "en", { type: "system" }],
      ["audio", "ja", { type: "language", value: "en" }],
      ["text", "ja", { type: "system" }],
    ])("weighs Smart subtitles against the reported audio on a held file playing direct when the %s report lands first (%s audio)", async (first, audioLanguage, expected) => {
      jest.useFakeTimers();
      try {
        (selectedTextTrackFor as jest.Mock).mockImplementation(jest.requireActual("@/services/subtitlePreference").selectedTextTrackFor);
        mockPlaysFromDisk.mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "mov_text", IsExternal: false }]);
        mockDetails.mockResolvedValue(
          videoItem({
            MediaStreams: [
              { Type: "Video", Index: 0, Codec: "h264" },
              { Type: "Audio", Index: 1, Codec: "aac", Language: "eng" },
              { Type: "Subtitle", Index: 2, Codec: "mov_text", Language: "eng" },
            ],
          }),
        );
        // The app mounts the hook idle, so an item opens unset; the setting only matters from here.
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ mode: "direct" });
        // Smart with English: subtitles only under audio known to be in another language.
        const smart = { audioLanguage: null, playDefaultAudio: true, subtitleMode: "Smart", subtitleLanguage: "eng" };
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation((audio?: string | null) => jest.requireActual("@/services/subtitlePreference").subtitlePreferenceFrom(smart, audio));
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        const reportAudio = () => ref.current!.get().videoCallbacks.onAudioTracks({ audioTracks: [{ index: 0, language: audioLanguage, selected: true }] } as never);
        const reportText = () => ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, language: "en", selected: false }] } as never);
        await act(async () => (first === "audio" ? reportAudio() : reportText()));
        await act(async () => (first === "audio" ? reportText() : reportAudio()));
        expect(ref.current!.get().selectedTextTrack).toEqual(expected);
        await act(async () => renderer.unmount());
      } finally {
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "system" }));
        (selectedTextTrackFor as jest.Mock).mockImplementation(() => ({ type: "system" }));
        jest.useRealTimers();
      }
    });

    // Probed: a track the player picked itself is re-selected without AVKit hearing of it, so the
    // menu only reads On when always-on is already set as the player opens.
    it.each([
      ["Always", 1],
      ["Smart", 0],
      ["None", 0],
    ])("pins captions on before the player opens for a standing %s setting", async (subtitleMode, calls) => {
      const showCaptionsAlways = jest.fn();
      const modules = NativeModules as Record<string, unknown>;
      const original = modules.DeviceEnvironment;
      modules.DeviceEnvironment = { showCaptionsAlways };
      try {
        const settings = { audioLanguage: null, playDefaultAudio: true, subtitleMode, subtitleLanguage: "eng" };
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation((audio?: string | null) => jest.requireActual("@/services/subtitlePreference").subtitlePreferenceFrom(settings, audio));
        mockDetails.mockResolvedValue(videoItem());
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER" });
        expect(showCaptionsAlways).toHaveBeenCalledTimes(calls);
        await act(async () => renderer.unmount());
      } finally {
        modules.DeviceEnvironment = original;
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "system" }));
      }
    });

    it.each([
      ["Always", 1],
      ["Smart", 0],
    ])("pins captions on before applying a %s language", async (subtitleMode, calls) => {
      jest.useFakeTimers();
      const showCaptionsAlways = jest.fn();
      const modules = NativeModules as Record<string, unknown>;
      const original = modules.DeviceEnvironment;
      modules.DeviceEnvironment = { showCaptionsAlways };
      try {
        (selectedTextTrackFor as jest.Mock).mockImplementation(jest.requireActual("@/services/subtitlePreference").selectedTextTrackFor);
        mockPlaysFromDisk.mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "mov_text", IsExternal: false }]);
        mockDetails.mockResolvedValue(
          videoItem({
            MediaStreams: [
              { Type: "Video", Index: 0, Codec: "h264" },
              { Type: "Audio", Index: 1, Codec: "aac", Language: "jpn" },
              { Type: "Subtitle", Index: 2, Codec: "mov_text", Language: "eng" },
            ],
          }),
        );
        const { ref, renderer } = await mount({ videoId: "video-1" });
        const settings = { audioLanguage: null, playDefaultAudio: true, subtitleMode, subtitleLanguage: "eng" };
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation((audio?: string | null) => jest.requireActual("@/services/subtitlePreference").subtitlePreferenceFrom(settings, audio));
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        await act(async () => ref.current!.get().videoCallbacks.onAudioTracks({ audioTracks: [{ index: 0, language: "ja", selected: true }] } as never));
        await act(async () => ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, language: "en", selected: false }] } as never));
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "language", value: "en" });
        expect(showCaptionsAlways).toHaveBeenCalledTimes(calls);
        await act(async () => renderer.unmount());
      } finally {
        modules.DeviceEnvironment = original;
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "system" }));
        (selectedTextTrackFor as jest.Mock).mockImplementation(() => ({ type: "system" }));
        jest.useRealTimers();
      }
    });

    // Device log: AVPlayer picked English SDH at load and a stored "eng" moved it to a plain twin AVKit's Language list lacks.
    it("holds the player's own pick when it is already in the stored language", async () => {
      mockCanRemux.mockResolvedValue(true);
      const plain = { index: 2, name: "English", language: "eng", vttUrl: "", localVtt: "", isDefault: false, isForced: false, isImage: true, isEngineText: false };
      const sdh = { ...plain, index: 4, name: "English SDH", isHearingImpaired: true };
      (sessionSubtitleRenditions as jest.Mock).mockReturnValue([plain, sdh]);
      (resolveSubtitlePick as jest.Mock).mockReturnValue({ imageStreamIndex: 4, rendition: sdh, ordinal: 1 });
      const { ref, renderer } = await mount({ videoId: "video-1" });
      jest.useFakeTimers();
      try {
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "language", tag: "eng" }));
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onTextTracks({
            textTracks: [
              { index: 0, title: "English", language: "eng", selected: false },
              { index: 1, title: "English SDH", language: "eng", selected: true },
            ],
          } as never);
        });
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "index", value: "1" });
        await act(async () => renderer.unmount());
      } finally {
        (getSubtitlePreferenceSync as jest.Mock).mockImplementation(() => ({ kind: "system" }));
        jest.useRealTimers();
      }
    });

    it("keeps subtitles off through a server restart of the stream", async () => {
      jest.useFakeTimers();
      try {
        mockDetails.mockResolvedValue(
          videoItem({
            MediaStreams: [
              { Type: "Video", Index: 0, Codec: "h264" },
              { Type: "Subtitle", Index: 2, Codec: "mov_text", Language: "eng" },
            ],
          }),
        );
        (observedFromReport as jest.Mock).mockImplementation(jest.requireActual("@/services/subtitlePreference").observedFromReport);
        const { ref, renderer } = await mount({ videoId: "video-1" });
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(501);
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, language: "en", selected: true }] } as never);
          jest.advanceTimersByTime(5000);
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onTextTracks({ textTracks: [{ index: 0, language: "en", selected: false }] } as never);
          jest.advanceTimersByTime(5000);
        });
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "disabled" });
        const builds = mockTranscodeUrl.mock.calls.length;
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { code: -11800, domain: "AVFoundationErrorDomain" } } as never);
          jest.advanceTimersByTime(5000);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockTranscodeUrl.mock.calls.length).toBeGreaterThan(builds);
        expect(ref.current!.get().selectedTextTrack).toEqual({ type: "disabled" });
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ["es", 7],
      [null, undefined],
    ])("opens the engine on the remembered audio language (%s) and remembers the viewer's next pick", async (remembered, expectedStream) => {
      jest.useFakeTimers();
      try {
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        (getAudioPreferenceSync as jest.Mock).mockReturnValue(remembered);
        (readAudioPreference as jest.Mock).mockResolvedValue(remembered);
        const details = videoItem({
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "h264" },
            { Type: "Audio", Index: 3, Codec: "aac", Language: "eng", IsDefault: true },
            { Type: "Audio", Index: 7, Codec: "aac", Language: "spa" },
          ],
        });
        mockDetails.mockResolvedValue(details);
        (getAudioTracks as jest.Mock).mockImplementation(jest.requireActual("@/services/multiAudioLoader").getAudioTracks);
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(mockStartLocalRemux.mock.calls[0][1]).toBe(expectedStream);
        // Spanish sits at position 1 in the file's order; the remembered language opens there.
        const opens = remembered === "es" ? 1 : 0;
        const next = 1 - opens;
        const report = (selected: number) => ({ audioTracks: [0, 1].map((index) => ({ index, selected: index === selected })) }) as never;
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120 } as never);
          jest.advanceTimersByTime(101);
        });
        expect(ref.current!.get().selectedAudioTrack).toEqual(remembered === "es" ? { type: "index", value: "1" } : undefined);
        await act(async () => {
          ref.current!.get().play();
        });
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 41.75, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 42, playableDuration: 60, seekableDuration: 120 } as never);
          ref.current!.get().videoCallbacks.onAudioTracks(report(opens));
          jest.advanceTimersByTime(501);
        });
        expect(saveAudioPreference).not.toHaveBeenCalled();
        await act(async () => {
          ref.current!.get().videoCallbacks.onAudioTracks(report(next));
        });
        // Stored in Jellyfin's spelling.
        expect(saveAudioPreference).toHaveBeenCalledWith(remembered === "es" ? "eng" : "spa");
        expect(ref.current!.get().selectedAudioTrack).toEqual({ type: "index", value: String(next) });
        await act(async () => renderer.unmount());
      } finally {
        (getAudioPreferenceSync as jest.Mock).mockReturnValue(null);
        (readAudioPreference as jest.Mock).mockResolvedValue(null);
        jest.useRealTimers();
      }
    });

    it.each([
      { hasPlayableSupplier: true, grace: ENGINE_SEGMENT_DEADLINE_MS },
      { hasPlayableSupplier: false, grace: 0 },
    ])("bounds server-only gateway initialization with supplier viability $hasPlayableSupplier", async ({ hasPlayableSupplier, grace }) => {
      jest.useFakeTimers();
      try {
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        mockTierDeclared = true;
        mockProgress = () => ({ alive: true, bytesRead: 0, readSeconds: 0, elapsedSeconds: 60, sourceState: "unavailable", recovering: false, hasPlayableSupplier });
        const { ref, renderer } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "transcode" });
        (engineProgress as jest.Mock).mockClear();
        await act(async () => jest.advanceTimersByTime(VOD_OPEN_DEADLINE_MS - 1));
        expect(engineProgress).not.toHaveBeenCalled();
        await act(async () => jest.advanceTimersByTime(1));
        expect(engineProgress).toHaveBeenCalledTimes(1);
        if (grace > 0) {
          await act(async () => jest.advanceTimersByTime(grace / 2));
          await act(async () => {
            ref.current!.get().videoCallbacks.onError({ error: { code: -12889, domain: "CoreMediaErrorDomain" } } as never);
          });
          expect(engineProgress).toHaveBeenCalledTimes(1);
          await act(async () => jest.advanceTimersByTime(grace / 2));
        }
        await act(async () => jest.advanceTimersByTime(1));
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: true });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(mockStartLocalRemux).toHaveBeenLastCalledWith(expect.objectContaining({ Id: "video-1" }), undefined, undefined, { serverVideoOnly: true, selectedSubtitleIndex: null });
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      { linkHeld: true, ladderOffered: false, copyOnly: false, hasSdrVariant: false, grace: 0 },
      { linkHeld: false, ladderOffered: false, copyOnly: false, hasSdrVariant: false, grace: 0 },
      { linkHeld: false, ladderOffered: false, copyOnly: false, hasSdrVariant: true, grace: ENGINE_SEGMENT_DEADLINE_MS },
      { linkHeld: false, ladderOffered: false, copyOnly: false, hasSdrVariant: undefined, grace: ENGINE_SEGMENT_DEADLINE_MS },
      { linkHeld: false, ladderOffered: true, copyOnly: false, hasSdrVariant: false, grace: ENGINE_SEGMENT_DEADLINE_MS },
      { linkHeld: false, ladderOffered: true, copyOnly: true, hasSdrVariant: false, grace: ENGINE_SEGMENT_DEADLINE_MS },
    ])(
      "retries an engine copy the player never opened $grace ms after the open deadline (link held: $linkHeld, ladder offered: $ladderOffered, copy-only master: $copyOnly, hasSdrVariant: $hasSdrVariant)",
      async ({ linkHeld, ladderOffered, copyOnly, hasSdrVariant, grace }) => {
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        try {
          updateUiPreferences({ serverTranscoding: linkHeld ? "fileOnly" : "linkOrFile" });
          (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
          mockCanRemux.mockResolvedValue(true);
          mockTierDeclared = ladderOffered;
          mockProgress = () => ({
            alive: true,
            bytesRead: 5_000_000,
            readSeconds: 1,
            elapsedSeconds: 30,
            sourceState: "ready",
            recovering: false,
            hasPlayableSupplier: true,
            ...(hasSdrVariant === undefined ? {} : { hasSdrVariant }),
          });
          const { ref, renderer } = await mount({ videoId: "video-1" });
          if (copyOnly) {
            const tier = (subscribeEngineTier as jest.Mock).mock.calls.at(-1)![1];
            await act(async () => tier({ token: "token:http://127.0.0.1:9999/s/abc/master.m3u8", state: "copy" }));
          }
          expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
          await act(async () => jest.advanceTimersByTime(VOD_OPEN_DEADLINE_MS));
          if (grace > 0) {
            await act(async () => jest.advanceTimersByTime(grace - 1));
            expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
            await act(async () => jest.advanceTimersByTime(1));
          }
          await act(async () => jest.advanceTimersByTime(1));
          expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: true, ref: { id: "PB-OPEN-TIMEOUT" } });
          expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
          await act(async () => {
            jest.advanceTimersByTime(500);
            for (let hop = 0; hop < 30; hop++) await Promise.resolve();
          });
          expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
          await act(async () => renderer.unmount());
        } finally {
          updateUiPreferences({ serverTranscoding: "linkOrFile" });
          jest.useRealTimers();
        }
      },
    );

    it("lets a viable recovering supplier recover on the same item when the playhead advances", async () => {
      jest.useFakeTimers();
      try {
        mockCanRemux.mockResolvedValue(true);
        mockTierDeclared = true;
        mockProgress = () => ({ alive: true, bytesRead: 100, readSeconds: 1, elapsedSeconds: 2, recovering: true, hasPlayableSupplier: true });
        const { ref, renderer } = await mount({ videoId: "video-1" });
        const originalUrl = ref.current!.get().sourceUri;
        ref.current!.get().currentTimeRef.current = 12;
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { code: -12889, domain: "CoreMediaErrorDomain" } } as never);
        });
        expect(engineProgress).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        await act(async () => {
          ref.current!.get().videoCallbacks.onProgress({ currentTime: 13, playableDuration: 20, seekableDuration: 120 } as never);
          jest.advanceTimersByTime(20_000);
        });
        expect(ref.current!.get().sourceUri).toBe(originalUrl);
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it("bounds a recovering supplier's stall instead of ignoring it forever", async () => {
      jest.useFakeTimers();
      try {
        mockCanRemux.mockResolvedValue(true);
        mockTierDeclared = true;
        mockProgress = () => ({ alive: true, bytesRead: 100, readSeconds: 1, elapsedSeconds: 2, recovering: true, hasPlayableSupplier: true });
        const { ref, renderer } = await mount({ videoId: "video-1" });
        ref.current!.get().currentTimeRef.current = 12;
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { code: -12889, domain: "CoreMediaErrorDomain" } } as never);
        });
        await act(async () => {
          jest.advanceTimersByTime(19_999);
        });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        await act(async () => {
          jest.advanceTimersByTime(2);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockStopLocalRemux).toHaveBeenCalledWith("token:http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: true, retryGateway: true });
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(mockStartLocalRemux.mock.calls[1][2]).toBe(12);
        expect(mockStartLocalRemux.mock.calls[1][3]).toEqual({ selectedSubtitleIndex: null });
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(["Connection reset", "Connection timed out", "playback did not start"])("keeps original-capable gateway retries after repeated %s failures", async (errorString) => {
      jest.useFakeTimers();
      try {
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        mockTierDeclared = true;
        mockProgress = () => ({ alive: true, bytesRead: 0, readSeconds: 0, elapsedSeconds: 2, recovering: false, hasPlayableSupplier: false });
        const { ref, renderer } = await mount({ videoId: "video-1" });
        ref.current!.get().currentTimeRef.current = 42;
        for (const delay of [500, 1000]) {
          await act(async () => {
            ref.current!.get().videoCallbacks.onError({ error: { errorString } } as never);
          });
          await act(async () => jest.advanceTimersByTime(1));
          expect(ref.current!.get().state).toMatchObject({ type: "ERROR", retryGateway: true });
          await act(async () => {
            jest.advanceTimersByTime(delay);
            for (let hop = 0; hop < 30; hop++) await Promise.resolve();
          });
          expect(mockStartLocalRemux).toHaveBeenLastCalledWith(expect.objectContaining({ Id: "video-1" }), undefined, 42, { selectedSubtitleIndex: null });
          expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });
        }
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(3);
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it("ignores late native callbacks and progress reads after the item changes", async () => {
      mockCanRemux.mockResolvedValue(true);
      mockTierDeclared = true;
      let finishProgress!: (progress: null) => void;
      const { ref, renderer } = await mount({ videoId: "video-1" });
      (engineProgress as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishProgress = resolve;
          }),
      );
      const oldCallbacks = ref.current!.get().videoCallbacks;
      const oldLink = (subscribeEngineLink as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => {
        oldCallbacks.onError({ error: { code: -12889, domain: "CoreMediaErrorDomain" } } as never);
      });
      mockDetails.mockResolvedValue(videoItem({ Id: "video-2" }));
      await act(async () => {
        renderer.update(<Harness ref={ref} videoId="video-2" />);
      });
      const state = ref.current!.get().state;
      const starts = mockStartLocalRemux.mock.calls.length;
      await act(async () => {
        finishProgress(null);
        oldCallbacks.onError({ error: { errorString: "old failure" } } as never);
        oldLink({ bps: 100_000_000 });
      });
      expect(ref.current!.get().state).toBe(state);
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(starts);
      expect(ref.current!.get().maxBitRate).toBeNull();
      await act(async () => renderer.unmount());
    });

    it("retries server startup failures with increasing delays and cancels on exit", async () => {
      jest.useFakeTimers();
      try {
        const { ref, renderer } = await mount({ videoId: "video-1" });
        for (const delay of [500, 1000, 2000]) {
          const starts = mockTranscodeUrl.mock.calls.length;
          await act(async () => {
            ref.current!.get().videoCallbacks.onError({ error: { errorString: "Connection reset" } } as never);
            jest.advanceTimersByTime(1);
          });
          expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: true, canRetryWithTranscode: true });
          await act(async () => {
            jest.advanceTimersByTime(delay - 1);
          });
          expect(mockTranscodeUrl).toHaveBeenCalledTimes(starts);
          await act(async () => {
            jest.advanceTimersByTime(1);
            for (let hop = 0; hop < 30; hop++) await Promise.resolve();
          });
          expect(mockTranscodeUrl).toHaveBeenCalledTimes(starts + 1);
        }
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { errorString: "Connection reset" } } as never);
          jest.advanceTimersByTime(1);
        });
        await act(async () => renderer.unmount());
        const starts = mockTranscodeUrl.mock.calls.length;
        await act(async () => {
          jest.advanceTimersByTime(30_000);
        });
        expect(mockTranscodeUrl).toHaveBeenCalledTimes(starts);
      } finally {
        jest.useRealTimers();
      }
    });

    it("stops automatic retries at the budget and shows the error", async () => {
      jest.useFakeTimers();
      try {
        const { ref, renderer } = await mount({ videoId: "video-1" });
        const fail = async () => {
          await act(async () => {
            ref.current!.get().videoCallbacks.onError({ error: { errorString: "Connection reset" } } as never);
            jest.advanceTimersByTime(1);
          });
        };
        await fail();
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: true });
        await act(async () => {
          jest.advanceTimersByTime(AUTOMATIC_RETRY_BUDGET_MS);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        await fail();
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: false, canRetryWithTranscode: false });
        const starts = mockTranscodeUrl.mock.calls.length;
        await act(async () => {
          jest.advanceTimersByTime(60_000);
        });
        expect(mockTranscodeUrl).toHaveBeenCalledTimes(starts);
        await act(async () => renderer.unmount());
      } finally {
        jest.useRealTimers();
      }
    });

    it("keeps a corrupt file off the retry loop once the server lane has failed too", async () => {
      const { ref, renderer } = await mount({ videoId: "video-1" });
      await act(async () => {
        ref.current!.get().videoCallbacks.onError({ error: { errorString: "The file appears to be corrupted" } } as never);
        await new Promise((resolve) => setImmediate(resolve));
      });
      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", autoRetry: false, canRetryWithTranscode: false });
      await act(async () => renderer.unmount());
    });

    it.each(["auto", "fixed"])("keeps the %s cap when a link report arrives during engine startup", async (mode) => {
      mockNeedsTranscoding.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      mockTierDeclared = true;
      (slipstreamEligible as jest.Mock).mockReturnValue(true);
      (getQualitySettings as jest.Mock).mockResolvedValue({ mode, index: 1, bitrate: 896_000 });
      (subscribeEngineLink as jest.Mock).mockImplementation((token, listener) => {
        listener({ token, bps: 1_500_000, copyListed: false });
        return jest.fn();
      });
      const { ref, renderer } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().maxBitRate).toBe(mode === "fixed" ? 1_016_000 : 1_200_000);
      const listener = (subscribeEngineLink as jest.Mock).mock.calls.at(-1)![1];
      await act(async () => {
        listener({ bps: 30_000_000, copyListed: false });
      });
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
      expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.objectContaining({ reason: "link recovered above source" }));
      await act(async () => renderer.unmount());
      mockProbeEmit.mockClear();
      listener({ bps: 600_000, copyListed: false });
      expect(mockProbeEmit).not.toHaveBeenCalled();
    });

    it("records display readiness separately from playback progress", async () => {
      const { ref, renderer } = await mount({ videoId: "video-1" });
      const result = ref.current!.get();
      result.currentTimeRef.current = 3;
      mockProbeEmit.mockClear();
      result.videoCallbacks.onReadyForDisplay();
      expect(mockProbeEmit).toHaveBeenCalledWith("displayReady", { position: 3 });
      expect(mockProbeEmit).not.toHaveBeenCalledWith("playing", expect.anything());
      await act(async () => renderer.unmount());
      mockProbeEmit.mockClear();
      result.videoCallbacks.onReadyForDisplay();
      expect(mockProbeEmit).not.toHaveBeenCalled();
    });

    it("records AVPlayer's indicated bitrate at the playhead without changing the cap", async () => {
      const { ref, renderer } = await mount({ videoId: "video-1" });
      const result = ref.current!.get();
      result.currentTimeRef.current = 2.25;
      const cap = result.maxBitRate;
      const state = result.state;

      await act(async () => {
        result.videoCallbacks.onBandwidthUpdate({ bitrate: 6_256_603 });
      });

      expect(mockProbeEmit).toHaveBeenCalledWith("access", { indicated: 6_256_603, position: 2.25 });
      expect(ref.current!.get().maxBitRate).toBe(cap);
      expect(ref.current!.get().state).toBe(state);
      await act(async () => renderer.unmount());

      mockProbeEmit.mockClear();
      result.videoCallbacks.onBandwidthUpdate({ bitrate: 260_000 });
      expect(mockProbeEmit).not.toHaveBeenCalled();
    });

    it("does not record an unknown or invalid indicated bitrate", async () => {
      const { ref, renderer } = await mount({ videoId: "video-1" });
      mockProbeEmit.mockClear();

      for (const bitrate of [-1, 0, NaN, Infinity]) {
        ref.current!.get().videoCallbacks.onBandwidthUpdate({ bitrate });
      }

      expect(mockProbeEmit).not.toHaveBeenCalled();
      await act(async () => renderer.unmount());
    });

    it("does not label Android's bandwidth estimate as AVPlayer's indicated bitrate", async () => {
      const originalOS = Platform.OS;
      try {
        const { ref, renderer } = await mount({ videoId: "video-1" });
        Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
        mockProbeEmit.mockClear();
        ref.current!.get().videoCallbacks.onBandwidthUpdate({ bitrate: 6_256_603 });
        expect(mockProbeEmit).not.toHaveBeenCalled();
        await act(async () => renderer.unmount());
      } finally {
        Object.defineProperty(Platform, "OS", { configurable: true, value: originalOS });
      }
    });

    it("reaches PLAYING through onLoad and onProgress", async () => {
      const { ref } = await mount({ videoId: "video-1" });

      await act(async () => {
        ref.current!.get().videoCallbacks.onLoad({ duration: 120, currentTime: 0, naturalSize: { width: 1920, height: 1080, orientation: "landscape" } } as never);
      });
      expect(ref.current!.get().state).toMatchObject({ type: "READY", mode: "transcode" });

      // PLAYER_PLAYING rides the paused edge, so unpause before the tick.
      await act(async () => {
        ref.current!.get().play();
      });
      expect(ref.current!.get().paused).toBe(false);

      await act(async () => {
        ref.current!.get().videoCallbacks.onProgress({ currentTime: 2.75, playableDuration: 30, seekableDuration: 120 } as never);
        ref.current!.get().videoCallbacks.onProgress({ currentTime: 3, playableDuration: 30, seekableDuration: 120 } as never);
        await new Promise((resolve) => setImmediate(resolve));
      });
      expect(ref.current!.get().state).toMatchObject({ type: "PLAYING", mode: "transcode" });
      expect(ref.current!.get().currentTimeRef.current).toBe(3);
    });

    describe("keeps the spinner over a player still filling its buffer", () => {
      const tick = (ref: React.RefObject<HookRef | null>, currentTime: number) => ref.current!.get().videoCallbacks.onProgress({ currentTime, playableDuration: 30, seekableDuration: 120 } as never);
      const unpaused = async (ref: React.RefObject<HookRef | null>) => {
        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120, currentTime: 0, naturalSize: { width: 1920, height: 1080, orientation: "landscape" } } as never);
        });
        await act(async () => {
          ref.current!.get().play();
        });
      };

      it("on the start tick AVPlayer sends while it still waits", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await unpaused(ref);
        await act(async () => {
          tick(ref, 0);
          tick(ref, 0);
          await new Promise((resolve) => setTimeout(resolve, 600));
        });
        expect(ref.current!.get().state.type).toBe("READY");
        expect(ref.current!.get().showLoadingOverlay).toBe(true);
      });

      it("on a seek's jump", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await unpaused(ref);
        await act(async () => {
          tick(ref, 0);
          tick(ref, 1200);
          await new Promise((resolve) => setTimeout(resolve, 600));
        });
        expect(ref.current!.get().state.type).toBe("READY");
        expect(ref.current!.get().showLoadingOverlay).toBe(true);
      });

      it("and drops it once the player reports playing", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await unpaused(ref);
        await act(async () => {
          ref.current!.get().videoCallbacks.onPlaybackStateChanged({ isPlaying: true, isSeeking: false } as never);
          tick(ref, 0);
          await new Promise((resolve) => setTimeout(resolve, 600));
        });
        expect(ref.current!.get().state.type).toBe("PLAYING");
        expect(ref.current!.get().showLoadingOverlay).toBe(false);
      });

      it("and drops it the moment the player reports playing, with no wait for steady playback", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await unpaused(ref);
        await act(async () => {
          ref.current!.get().videoCallbacks.onPlaybackStateChanged({ isPlaying: true, isSeeking: false } as never);
          tick(ref, 0);
        });
        expect(ref.current!.get().state.type).toBe("PLAYING");
        expect(ref.current!.get().showLoadingOverlay).toBe(false);
      });

      it("and drops it once the playhead steps without a playing report", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await unpaused(ref);
        await act(async () => {
          tick(ref, 1200);
          tick(ref, 1200.25);
          await new Promise((resolve) => setTimeout(resolve, 600));
        });
        expect(ref.current!.get().state.type).toBe("PLAYING");
        expect(ref.current!.get().showLoadingOverlay).toBe(false);
      });
    });

    it("re-derives the chapter picture directory when the engine restarts its session", async () => {
      Object.defineProperty(Platform, "isTV", { configurable: true, value: true });
      try {
        mockCanRemux.mockResolvedValue(true);
        mockDetails.mockResolvedValue(
          videoItem({
            Chapters: [
              { StartPositionTicks: 0, Name: "One" },
              { StartPositionTicks: 600_000_000, Name: "Two" },
            ],
          } as never),
        );
        const { ref, renderer } = await mount({ videoId: "video-1" });
        const hops = async () => {
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        };
        const reachPlaying = async () => {
          await act(async () => {
            ref.current!.get().videoCallbacks.onLoad({ duration: 120, currentTime: 0, naturalSize: { width: 1920, height: 1080, orientation: "landscape" } } as never);
            jest.advanceTimersByTime(1);
            await hops();
          });
          await act(async () => {
            ref.current!.get().play();
          });
          await act(async () => {
            ref.current!.get().videoCallbacks.onProgress({ currentTime: 11.75, playableDuration: 30, seekableDuration: 120 } as never);
            ref.current!.get().videoCallbacks.onProgress({ currentTime: 12, playableDuration: 30, seekableDuration: 120 } as never);
            jest.advanceTimersByTime(1);
            await hops();
          });
          expect(ref.current!.get().state.type).toBe("PLAYING");
        };
        await reachPlaying();
        expect(ref.current!.get().chapterFrameBaseUrl).toBe("http://127.0.0.1:9999/s/abc/");

        // A mid-play starvation retries the gateway at the playhead: a new session, a new directory.
        // Fake timers from here, so the retry's 500ms is advanced; the mock hands the pre-flight its sample by queueMicrotask.
        jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
        mockProgress = () => ({ alive: false, bytesRead: 0, readSeconds: 0, elapsedSeconds: 1 });
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { code: -12889, domain: "CoreMediaErrorDomain" } } as never);
          await hops();
          jest.advanceTimersByTime(1);
          await hops();
        });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", retryGateway: true });
        mockProgress = () => null;
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let round = 0; round < 5; round++) {
            await hops();
            jest.advanceTimersByTime(1);
          }
        });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
        expect(ref.current!.get().chapterFrameBaseUrl).toBeNull();

        await reachPlaying();
        expect(ref.current!.get().chapterFrameBaseUrl).toBe("http://127.0.0.1:9999/s/abc/");
        await act(async () => renderer.unmount());
      } finally {
        Object.defineProperty(Platform, "isTV", { configurable: true, value: false });
        jest.useRealTimers();
      }
    });

    it("auto-plays once the player loads", async () => {
      jest.useFakeTimers();
      try {
        const { ref } = await mount({ videoId: "video-1" });

        await act(async () => {
          ref.current!.get().videoCallbacks.onLoad({ duration: 120, currentTime: 0, naturalSize: { width: 1920, height: 1080, orientation: "landscape" } } as never);
        });
        expect(ref.current!.get().paused).toBe(true);

        // Auto-play is a setTimeout then a setImmediate, so play() lands clear of onLoad.
        await act(async () => {
          jest.runAllTimers();
        });
        expect(ref.current!.get().paused).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it("automatically retries a failed server item", async () => {
      const { ref } = await mount({ videoId: "video-1" });

      await act(async () => {
        ref.current!.get().videoCallbacks.onError({ error: { errorString: "boom", code: -11800 } } as never);
      });

      expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
    });

    // The retry effect latches the transcode rung for every failure that is not direct play.
    // A held file taking that latch lands on the server, which offline is where the engine
    // failure became a dead end instead of a film playing without its sidecar.
    it("replays a held file from disk, not from the server, when its engine lane fails", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "subrip", IsExternal: true }]);

      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });

      // Faked only from here: the 500ms the retry effect waits before it re-picks the lane.
      jest.useFakeTimers();
      try {
        await act(async () => {
          ref.current!.get().videoCallbacks.onError({ error: { errorString: "Could not connect to the server.", code: -1004 } } as never);
        });
        // Two advances: the first lets the deferred error dispatch land, which is what schedules
        // the retry; the second fires that retry. The re-pick then runs several awaits deep.
        await act(async () => {
          jest.advanceTimersByTime(600);
        });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });
        await act(async () => {
          jest.advanceTimersByTime(600);
          for (let hop = 0; hop < 20; hop++) await Promise.resolve();
        });

        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "direct" });
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
        expect(mockStopLocalRemux).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    // Two failures for one session: RNV registers its AVPlayerItemFailedToPlayToEndTime
    // observer with object: nil, so any item's failure reaches every mounted player, and the
    // second player alive during a queue advance is inside that window.
    it("replays from disk even when a second error lands before the retry", async () => {
      mockPlaysFromDisk.mockReturnValue(true);
      mockCanRemux.mockResolvedValue(true);
      (getTextSubtitleStreams as jest.Mock).mockReturnValue([{ Type: "Subtitle", Index: 2, Codec: "subrip", IsExternal: true }]);

      const { ref } = await mount({ videoId: "video-1" });
      expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "localRemux" });

      jest.useFakeTimers();
      try {
        const boom = { error: { errorString: "Could not connect to the server.", code: -1004 } } as never;
        await act(async () => {
          ref.current!.get().videoCallbacks.onError(boom);
          ref.current!.get().videoCallbacks.onError(boom);
        });
        await act(async () => {
          jest.advanceTimersByTime(600);
        });
        await act(async () => {
          jest.advanceTimersByTime(600);
          for (let hop = 0; hop < 20; hop++) await Promise.resolve();
        });

        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER", mode: "direct" });
        expect(mockTranscodeUrl).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // RNV reports AVKit's own pause and play as isPlaying edges; a stall (waitingToPlay) sends none.
  describe("a pause from the player controls", () => {
    const nativePause = { isPlaying: false, isSeeking: false };
    const nativePlay = { isPlaying: true, isSeeking: false };
    const callbacks = (ref: React.RefObject<HookRef | null>) => ref.current!.get().videoCallbacks;

    /** Runs timers and promise hops until the stream URL the player mounts with is set. */
    async function settleStream(ref: React.RefObject<HookRef | null>) {
      for (let round = 0; round < 20 && ref.current!.get().sourceUri === null; round++) {
        await act(async () => {
          jest.advanceTimersByTime(100);
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
      }
      expect(ref.current!.get().sourceUri).not.toBeNull();
    }

    /** Loads the stream and lets its auto-play land. */
    async function load(ref: React.RefObject<HookRef | null>) {
      await settleStream(ref);
      await act(async () => {
        callbacks(ref).onLoad({ duration: 120 } as never);
        jest.advanceTimersByTime(101);
        for (let hop = 0; hop < 10; hop++) await Promise.resolve();
      });
    }

    /** Loads the session and plays it past the stable-playback mark. */
    async function playToStable(ref: React.RefObject<HookRef | null>) {
      await load(ref);
      expect(ref.current!.get().paused).toBe(false);
      await reachStablePlayback(ref, 10);
    }

    async function reachStablePlayback(ref: React.RefObject<HookRef | null>, currentTime = 12) {
      await act(async () => {
        callbacks(ref).onPlaybackStateChanged(nativePlay as never);
        callbacks(ref).onProgress({ currentTime, playableDuration: 30, seekableDuration: 120 } as never);
        jest.advanceTimersByTime(501);
      });
    }

    /** Fails the session in the order AVPlayer reports it (error, buffer flag clearing, PAUSED) and loads the retry. */
    async function failAndReload(ref: React.RefObject<HookRef | null>) {
      await act(async () => {
        callbacks(ref).onError({ error: { code: -12971, domain: "CoreMediaErrorDomain" } } as never);
        callbacks(ref).onBuffer({ isBuffering: false });
        callbacks(ref).onPlaybackStateChanged(nativePause as never);
        jest.advanceTimersByTime(1);
      });
      await act(async () => {
        jest.advanceTimersByTime(500);
        for (let hop = 0; hop < 30; hop++) await Promise.resolve();
      });
      expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
      await load(ref);
    }

    function mockVideoRef(ref: React.RefObject<HookRef | null>) {
      const video = { seek: jest.fn(), resume: jest.fn() };
      (ref.current!.get().videoRef as { current: unknown }).current = video;
      return video;
    }

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    // Streamed video never plays direct (laneDecision networkVideo); a streamed audio file does.
    describe("on a direct audio stream that stalls", () => {
      beforeEach(() => {
        (isAudioOnly as jest.Mock).mockReturnValue(true);
        mockDetails.mockResolvedValue(videoItem({ Type: "Audio", MediaSources: [{ Id: "source-1", Container: "mp3", Bitrate: 320_000 }], MediaStreams: [{ Type: "Audio", Index: 0, Codec: "mp3" }] }));
      });
      afterEach(() => (isAudioOnly as jest.Mock).mockReturnValue(false));

      async function stall(ref: React.RefObject<HookRef | null>, between: () => void) {
        await act(async () => {
          callbacks(ref).onBuffer({ isBuffering: true });
          between();
          jest.advanceTimersByTime(DIRECT_STALL_DEADLINE_MS * 3);
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
      }

      it("leaves a session the viewer paused during the stall alone", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ mode: "direct" });
        await playToStable(ref);
        await stall(ref, () => callbacks(ref).onPlaybackStateChanged(nativePause as never));
        expect(mockProbeEmit).not.toHaveBeenCalledWith("fallback", expect.anything());
        expect(ref.current!.get().sourceUri).toBe("https://server/Videos/id/stream.mkv");
      });

      it("re-routes a stall nobody paused", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await stall(ref, () => {});
        expect(mockProbeEmit).toHaveBeenCalledWith("fallback", expect.objectContaining({ reason: "silent stall" }));
      });

      it("re-routes a stall the viewer paused and played again", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await stall(ref, () => {
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
          callbacks(ref).onPlaybackStateChanged(nativePlay as never);
        });
        expect(mockProbeEmit).toHaveBeenCalledWith("fallback", expect.objectContaining({ reason: "silent stall" }));
      });
    });

    describe("across a rebuild after an error", () => {
      beforeEach(() => {
        (isLocalRemuxAvailable as jest.Mock).mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
      });

      it.each([true, false])("uses the previous buffer only for a retained PiP player (retained=%s)", async (retained) => {
        mockStartLocalRemux.mockResolvedValueOnce("http://127.0.0.1:9999/s/first/master.m3u8");
        const { ref } = await mount({ videoId: "video-1" });
        mockVideoRef(ref);
        await playToStable(ref);
        await act(async () => callbacks(ref).onBandwidthUpdate({ bitrate: 40_000_000 }));
        expect(ref.current!.get().forwardBufferSeconds).toBe(40);
        await failAndReload(ref);
        if (!retained) mockVideoRef(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBeNull();
        await reachStablePlayback(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBe(retained ? 40 : null);
      });

      it("keeps the local VOD source budget through startup and resets a reported variant on retry", async () => {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 90_900_000 }] }));
        mockStartLocalRemux.mockResolvedValueOnce("http://127.0.0.1:9999/s/first/master.m3u8");
        const { ref } = await mount({ videoId: "video-1" });
        await settleStream(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBe(17);
        const first = callbacks(ref);
        await act(async () => first.onBandwidthUpdate({ bitrate: -1 }));
        await playToStable(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBe(17);
        await act(async () => first.onBandwidthUpdate({ bitrate: 42_636_261 }));
        expect(ref.current!.get().forwardBufferSeconds).toBe(38);
        await failAndReload(ref);
        expect(ref.current!.get().state).toMatchObject({ mode: "transcode" });
        await act(async () => first.onBandwidthUpdate({ bitrate: 90_900_000 }));
        await reachStablePlayback(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBeNull();
        await act(async () => callbacks(ref).onBandwidthUpdate({ bitrate: 40_000_000 }));
        expect(ref.current!.get().forwardBufferSeconds).toBe(40);
      });

      it("opens a resumed copy with its source estimate and accepts an early low-rate variant at stability", async () => {
        mockDetails.mockResolvedValue(videoItem({ MediaSources: [{ Id: "source-1", Container: "mkv", Bitrate: 90_900_000 }] }));
        const { ref } = await mount({ videoId: "video-1", startPositionTicks: 420_000_000 });
        await settleStream(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBe(17);
        await act(async () => callbacks(ref).onBandwidthUpdate({ bitrate: 8_000_000 }));
        await playToStable(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBeNull();
      });

      it("comes back paused when the viewer paused a minute before", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await act(async () => {
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
          jest.advanceTimersByTime(60_000);
        });
        await failAndReload(ref);
        expect(ref.current!.get().paused).toBe(true);
      });

      it("comes back playing when the viewer was watching", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await failAndReload(ref);
        expect(ref.current!.get().paused).toBe(false);
      });

      it("comes back playing when the rebuilt session fails again before it plays", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await failAndReload(ref);
        await act(async () => {
          callbacks(ref).onError({ error: { code: -12971, domain: "CoreMediaErrorDomain" } } as never);
          jest.advanceTimersByTime(1);
        });
        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        await load(ref);
        expect(ref.current!.get().paused).toBe(false);
      });
    });

    describe("on a live channel that drops", () => {
      beforeEach(() => {
        (isLiveSource as jest.Mock).mockReturnValue(true);
        mockNeedsTranscoding.mockReturnValue(true);
        mockCanRemux.mockResolvedValue(true);
        mockDetails.mockResolvedValue(
          videoItem({
            Type: "TvChannel",
            RunTimeTicks: undefined,
            MediaSources: [{ Id: "source-1", Container: "hls", IsInfiniteStream: true }],
            liveStreamUrl: "https://origin/live/high.m3u8",
          }),
        );
      });

      async function drop(ref: React.RefObject<HookRef | null>) {
        await act(async () => {
          callbacks(ref).onError({ error: { errorString: "Could not connect to the server.", code: -1004 } } as never);
          callbacks(ref).onBuffer({ isBuffering: false });
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
          jest.advanceTimersByTime(1);
        });
        await act(async () => {
          jest.advanceTimersByTime(600);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        await load(ref);
      }

      it("retains an unchanged bitrate on live reopen until a new report restores automatic buffering", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        mockVideoRef(ref);
        await playToStable(ref);
        await act(async () => callbacks(ref).onBandwidthUpdate({ bitrate: 40_000_000 }));
        await drop(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBeNull();
        await reachStablePlayback(ref);
        expect(ref.current!.get().forwardBufferSeconds).toBe(40);
        await act(async () => callbacks(ref).onBandwidthUpdate({ bitrate: 8_000_000 }));
        expect(ref.current!.get().forwardBufferSeconds).toBeNull();
      });

      it("reopens playing when the drop's own pause edge follows the error", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await drop(ref);
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().paused).toBe(false);
      });

      it("reopens in the audio language the player was playing", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await act(async () => {
          callbacks(ref).onAudioTracks({
            audioTracks: [
              { index: 0, language: "en", selected: false },
              { index: 1, language: "es", selected: true },
            ],
          } as never);
        });
        await drop(ref);
        expect(mockStartLocalRemux.mock.calls[0][3]).not.toHaveProperty("audioLanguage");
        expect(mockStartLocalRemux.mock.calls[1][3]).toMatchObject({ audioLanguage: "es" });
      });

      it("binds the reopened channel's new session with no second pass through the metadata step", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await drop(ref);
        expect(mockProbeEmit.mock.calls.filter(([event]) => event === "mode")).toHaveLength(1);
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().sourceUri).toBe("http://127.0.0.1:9999/s/abc/master.m3u8");
      });

      it("hands a viewer's retry of a failed channel to the controller, which waits and opens it again", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await act(async () => {
          callbacks(ref).onError({ error: { errorString: "channel is DRM protected (com.apple.streamingkeydelivery)" } } as never);
          jest.advanceTimersByTime(1);
        });
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false });

        mockDetails.mockRejectedValueOnce(new Error("The server did not open video-1"));
        await act(async () => {
          ref.current!.get().retry();
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(1);
        });
        expect(mockDetails).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: true });

        await act(async () => {
          jest.advanceTimersByTime(500);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockDetails).toHaveBeenCalledTimes(3);
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        for (let round = 0; round < 5 && ref.current!.get().state.type !== "INITIALIZING_PLAYER"; round++) {
          await act(async () => {
            jest.advanceTimersByTime(20);
            for (let hop = 0; hop < 10; hop++) await Promise.resolve();
          });
        }
        expect(ref.current!.get().state).toMatchObject({ type: "INITIALIZING_PLAYER" });
        expect(mockProbeEmit.mock.calls.filter(([event]) => event === "mode")).toHaveLength(1);
      });

      it("stops reopening a channel the engine found DRM protected", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await act(async () => {
          callbacks(ref).onError({ error: { errorString: "channel is DRM protected (com.apple.streamingkeydelivery)" } } as never);
          jest.advanceTimersByTime(1);
        });
        await act(async () => {
          jest.advanceTimersByTime(10_000);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(1);
        expect(ref.current!.get().state).toMatchObject({ type: "ERROR", canRetryWithTranscode: false });
      });

      it("reopens paused when the viewer paused before the drop", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await act(async () => {
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
        });
        await drop(ref);
        expect(mockStartLocalRemux).toHaveBeenCalledTimes(2);
        expect(ref.current!.get().paused).toBe(true);
      });
    });

    describe("on a seek", () => {
      it("does not resume a session the viewer paused", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        const video = mockVideoRef(ref);
        await act(async () => {
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
          ref.current!.get().seekBy(10);
          callbacks(ref).onSeek();
        });
        expect(video.seek).toHaveBeenCalledWith(20);
        expect(video.resume).not.toHaveBeenCalled();
      });

      it("resumes a playing session through RNV's own seek pause", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        const video = mockVideoRef(ref);
        await act(async () => {
          ref.current!.get().seekBy(10);
          callbacks(ref).onPlaybackStateChanged({ isPlaying: false, isSeeking: true } as never);
          callbacks(ref).onSeek();
        });
        expect(video.resume).toHaveBeenCalledTimes(1);
      });
    });

    describe("on an audio switch that restarts the stream", () => {
      beforeEach(() => {
        mockNeedsTranscoding.mockReturnValue(true);
        mockDetails.mockResolvedValue(
          videoItem({
            MediaStreams: [
              { Type: "Video", Index: 0, Codec: "mpeg2video" },
              { Type: "Audio", Index: 1, Codec: "aac", Language: "eng" },
              { Type: "Audio", Index: 2, Codec: "aac", Language: "spa" },
            ],
          }),
        );
        (getAudioTracks as jest.Mock).mockImplementation(jest.requireActual("@/services/multiAudioLoader").getAudioTracks);
      });

      it("comes back paused when the viewer paused from the controls", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        expect(ref.current!.get().state).toMatchObject({ mode: "transcode" });
        await playToStable(ref);
        const tracks = (selected: number) => ({ audioTracks: [0, 1].map((index) => ({ index, selected: index === selected })) }) as never;
        await act(async () => {
          callbacks(ref).onAudioTracks(tracks(0));
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
        });
        const before = mockTranscodeUrl.mock.calls.length;
        await act(async () => {
          callbacks(ref).onAudioTracks(tracks(1));
          jest.advanceTimersByTime(1);
          for (let hop = 0; hop < 30; hop++) await Promise.resolve();
        });
        expect(mockTranscodeUrl.mock.calls.length).toBe(before + 1);
        await load(ref);
        await act(async () => {
          jest.advanceTimersByTime(101);
          for (let hop = 0; hop < 10; hop++) await Promise.resolve();
        });
        expect(ref.current!.get().paused).toBe(true);
      });
    });

    describe("on the play/pause toggle", () => {
      it("plays a session the viewer paused from the controls in one press", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        const video = mockVideoRef(ref);
        await act(async () => {
          callbacks(ref).onPlaybackStateChanged(nativePause as never);
          ref.current!.get().togglePlay();
        });
        expect(ref.current!.get().paused).toBe(false);
        expect(video.resume).toHaveBeenCalledTimes(1);
      });

      it("pauses a playing session", async () => {
        const { ref } = await mount({ videoId: "video-1" });
        await playToStable(ref);
        await act(async () => {
          ref.current!.get().togglePlay();
        });
        expect(ref.current!.get().paused).toBe(true);
      });
    });
  });
});
