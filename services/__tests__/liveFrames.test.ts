/**
 * The live frame sampler: one grab at a time, a burst per open looped at a fixed dwell, frames streamed to the
 * card as the grab writes them, a refresh that backs off while a live edge stands still, the oldest first, a
 * a direct origin, separate frame input or existing player session,
 * backoff on failure, and standing down for the screen, the app and playback.
 */
const mockLiveFrame = jest.fn();
const mockEmitterListeners = new Map<string, Set<(event: unknown) => void>>();
const mockOnDisk = jest.fn();
const mockCancel = jest.fn();
const mockResolveOrigin = jest.fn();
const mockOpenChannel = jest.fn();
const mockCloseLiveStream = jest.fn();
const mockOpenRecentlyFailed = jest.fn((_id: string) => false);
let appStateListener: ((state: string) => void) | null = null;

jest.mock("react-native", () => {
  const AppState = {
    currentState: "active",
    // RN updates currentState before any listener hears the change.
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListener = (state) => {
        AppState.currentState = state;
        listener(state);
      };
      return { remove: jest.fn() };
    },
  };
  class NativeEventEmitter {
    addListener(event: string, listener: (body: unknown) => void) {
      let set = mockEmitterListeners.get(event);
      if (!set) {
        set = new Set();
        mockEmitterListeners.set(event, set);
      }
      set.add(listener);
      return { remove: () => set!.delete(listener) };
    }
  }
  return {
    Platform: { OS: "ios", isTV: true, select: (spec: { ios?: unknown; default?: unknown }) => spec.ios ?? spec.default },
    AppState,
    NativeComponentRegistry: { get: (name: string) => name },
    NativeEventEmitter,
    NativeModules: {
      LocalRemuxer: {
        liveFrame: (config: unknown) => mockLiveFrame(config),
        liveFramesOnDisk: (ids: string[]) => mockOnDisk(ids),
        cancelLiveFrame: (id: string) => mockCancel(id),
        startRemux: jest.fn(),
        setOriginRecording: (_key: string, active: boolean) => Promise.resolve(active),
      },
    },
  };
});
const mockShowLivePreview = jest.fn();
jest.mock("@keiver/tomo-live/src/livePreview", () => ({ showLivePreview: (id: string | null) => mockShowLivePreview(id), stopLivePreview: jest.fn() }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/services/localRemux", () => ({ isLocalRemuxAvailable: () => true, nativeEmits: (event: string) => event === "onLiveFrame" }));
jest.mock("@keiver/tomo-engine", () => ({ ...jest.requireActual("@keiver/tomo-engine"), isLocalRemuxAvailable: () => true, nativeEmits: (event: string) => event === "onLiveFrame" }));
jest.mock("@keiver/tomo-live/src/playlistChannels", () => ({
  ...jest.requireActual("@keiver/tomo-live/src/playlistChannels"),
  playlistChannelById: (id: string) => (id.startsWith("mh") ? { id, originKey: "held.example" } : null),
}));
// Built inside the factory: the module under test subscribes at import, before this file's own constants exist.
jest.mock("@/services/liveTvPreferences", () => {
  const preferences = { filter: "all" as string, connectionLimits: {} };
  const listeners = new Set<() => void>();
  return {
    getLiveTvPreferences: () => preferences,
    subscribeLiveTvPreferences: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    mockPreferences: preferences,
    mockPreferenceListeners: listeners,
  };
});
const { mockPreferences, mockPreferenceListeners } = jest.requireMock("@/services/liveTvPreferences") as {
  mockPreferences: { filter: string };
  mockPreferenceListeners: Set<() => void>;
};
const pickGroup = (filter: string) => {
  mockPreferences.filter = filter;
  for (const listener of mockPreferenceListeners) listener();
};
jest.mock("@/services/jellyfinApi", () => ({
  resolveChannelOrigin: (id: string) => mockResolveOrigin(id),
  openChannel: (id: string, item: unknown, options: unknown) => mockOpenChannel(id, item, options),
  closeLiveStream: (id: string) => mockCloseLiveStream(id),
  openRecentlyFailed: (id: string) => mockOpenRecentlyFailed(id),
}));
jest.mock("@keiver/tomo-live/src/openFailures", () => ({ noteOpenFailed: jest.fn(), openRecentlyFailed: (id: string) => mockOpenRecentlyFailed(id) }));

import {
  clearLiveFrames,
  LIVE_FRAME_BURST_COUNT,
  LIVE_FRAME_COLD_COUNT,
  LIVE_FRAME_DEADLINE_S,
  LIVE_FRAME_CLIP_S,
  LIVE_FRAME_EXPIRY_MS,
  LIVE_FRAME_REFRESH_CAP_MS,
  LIVE_FRAME_REFRESH_MS,
  LIVE_FRAME_RETRY_MS,
  LIVE_FRAME_SPACING_MS,
  liveClipFor,
  liveFrameDueAt,
  liveFrameFor,
  liveFrameReel,
  LIVE_FRAME_TUNER_UNKNOWN_RETRY_MS,
  refreshLiveFrameWhilePlaying,
  setLiveFrameFocus,
  clearLiveFrameFocus,
  LIVE_FRAME_FOCUS_DWELL_MS,
  LIVE_FRAME_FOCUS_REFRESH_MS,
  setLiveFramesActive,
  setLiveFrameViewable,
  subscribeLiveFrame,
} from "@/services/liveFrames";
import { healthFor } from "@/services/channelHealth";
import { setOriginRecording } from "@keiver/tomo-engine";
import { MULTIVIEW_PLAYBACK_OWNER, setPlaybackHold } from "@/services/playbackHold";
import { noteTunerChannel, requiresSession, setMultiviewFrameHold, stopLivePreview } from "@keiver/tomo-live";
import { AppState } from "react-native";

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};
const advance = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await flush();
};
const grabs = () => mockLiveFrame.mock.calls.map(([config]) => (config as { channelId: string }).channelId);
const emitLiveFrame = (body: { channelId: string; uri: string; index: number }) => {
  for (const listener of mockEmitterListeners.get("onLiveFrame") ?? []) listener(body);
};
/** A burst of `count` files under one stamp, the shape the engine answers with. */
const burst = (channelId: string, stamp: number, count = LIVE_FRAME_BURST_COUNT) => Array.from({ length: count }, (_, i) => `file:///pool/${channelId}/live-${stamp}-${i}.jpg`);
/** The newest frame of a full burst, the one a card rests on. */
const LAST_FRAME = LIVE_FRAME_BURST_COUNT - 1;
/** The clip every grab writes beside its burst. */
const clipOf = (channelId: string, stamp: number) => `file:///pool/${channelId}/live-${stamp}-clip.mp4`;
/** The pool's answer for a channel: its newest burst with its clip, and when its validity counts from. */
const onDisk = (channelId: string, at: number, count = LIVE_FRAME_BURST_COUNT) => ({ uris: burst(channelId, at, count), clip: clipOf(channelId, at), at });
/** The engine's answer to a grab: the burst and its clip. */
const frames = ({ channelId }: { channelId: string }) => ({ uris: burst(channelId, Date.now()), clip: clipOf(channelId, Date.now()), pts: 1, cancelled: false, originServed: true });

describe("live frames", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    mockLiveFrame.mockReset().mockImplementation(async ({ channelId }: { channelId: string }) => ({ ...frames({ channelId }), pts: Date.now() }));
    mockOnDisk.mockReset().mockResolvedValue({});
    mockCancel.mockReset().mockResolvedValue(undefined);
    mockResolveOrigin
      .mockReset()
      .mockImplementation(async (id: string) => (id.startsWith("m") ? { url: `https://origin/${id}.m3u8`, headers: { "User-Agent": "Tuner" } } : { url: `https://origin/${id}.ts` }));
    mockOpenChannel.mockReset().mockImplementation(async (id: string) => ({ Id: id, LiveStreamId: `ls-${id}`, liveStreamUrl: `https://jf/LiveTv/LiveStreamFiles/${id}/stream.ts` }));
    mockCloseLiveStream.mockReset().mockResolvedValue(undefined);
    mockOpenRecentlyFailed.mockReset().mockReturnValue(false);
    setPlaybackHold("video", false);
    clearLiveFrames();
    setLiveFrameViewable("guide", []);
    setLiveFramesActive("guide", false);
  });

  afterEach(async () => {
    setLiveFrameFocus(null);
    setLiveFramesActive("guide", false);
    setLiveFramesActive("wall", false);
    // A grab still resolving lets go of its slot before the next test starts.
    await flush();
    await flush();
    jest.useRealTimers();
  });

  it("grabs the viewable channels one at a time, a manifest one at its origin with its headers", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    // The first grab for a bare card takes the short cold profile and its clip; one open either way.
    expect(mockLiveFrame.mock.calls[0][0]).toMatchObject({
      channelId: "m1",
      inputUrl: "https://origin/m1.m3u8",
      httpHeaders: { "User-Agent": "Tuner" },
      count: LIVE_FRAME_COLD_COUNT,
      deadline: LIVE_FRAME_DEADLINE_S,
      clipSpan: LIVE_FRAME_CLIP_S,
    });
    expect(liveFrameFor("m1")).toEqual({ uri: `file:///pool/m1/live-1000000-${LAST_FRAME}.jpg`, cacheKey: `live-m1-1000000-${LAST_FRAME}` });
    expect(mockOnDisk).toHaveBeenCalledWith(["m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("holds the newest frame at rest and moves only when a grab brings a newer one", async () => {
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(listener).toHaveBeenCalledTimes(1);
    const resting = liveFrameFor("m1");
    expect(resting?.uri).toBe(`file:///pool/m1/live-1000000-${LAST_FRAME}.jpg`);
    await advance(LIVE_FRAME_REFRESH_MS - 1);
    expect(liveFrameFor("m1")).toBe(resting);
    expect(listener).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(liveFrameFor("m1")?.uri).toBe(`file:///pool/m1/live-${1_000_000 + LIVE_FRAME_REFRESH_MS}-${LAST_FRAME}.jpg`);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("asks the first grab for a preview clip and hands the file to the card with its picture", async () => {
    mockLiveFrame.mockImplementation(async ({ channelId, clipSpan }: { channelId: string; clipSpan: number }) => ({
      uris: burst(channelId, Date.now()),
      clip: clipSpan > 0 ? `file:///pool/${channelId}/live-${Date.now()}-clip.mp4` : null,
      pts: Date.now(),
      cancelled: false,
    }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(mockLiveFrame.mock.calls[0][0]).toMatchObject({ clipSpan: LIVE_FRAME_CLIP_S });
    const clip = liveClipFor("m1");
    expect(clip).toEqual({ uri: "file:///pool/m1/live-1000000-clip.mp4", cacheKey: "live-m1-1000000-clip" });
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(mockLiveFrame.mock.calls[1][0]).toMatchObject({ clipSpan: LIVE_FRAME_CLIP_S, shownUri: "file:///pool/m1/live-1000000-0.jpg" });
    expect(liveClipFor("m1")).not.toBe(clip);
  });

  it("grabs the focused row first, then its siblings in view nearest first, no dwell needed", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameFocus("m4");
    setLiveFrameViewable("guide", ["m1", "m2", "m3", "m4", "m5"]);
    await advance(0);
    for (let i = 0; i < 5; i += 1) await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m4", "m3", "m5", "m2", "m1"]);
    setLiveFrameFocus(null);
  });

  it("reads a row only partly on screen once every whole row has its clip, never beside a whole row still reading", async () => {
    const answers = new Map<string, (result: unknown) => void>();
    mockLiveFrame.mockImplementation(({ channelId }: { channelId: string }) => new Promise((resolve) => answers.set(channelId, resolve)));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"], ["m2", "m3"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1"]);
    answers.get("m1")?.(frames({ channelId: "m1" }));
    await flush();
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m3"]);
    for (const answer of answers.values()) answer({ uris: [], cancelled: true });
    await flush();
  });

  it("refreshes a whole row's card due its refresh before a row partly on screen still missing its picture", async () => {
    mockOnDisk.mockResolvedValue({ m1: { ...onDisk("m1", 1_000_000 - LIVE_FRAME_REFRESH_MS - 1, 2), clip: "file:///pool/m1/c.mp4" } });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"], ["m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
  });

  it("a hardware tuner card whose picture is due a refresh holds no row partly on screen back", async () => {
    mockResolveOrigin.mockImplementation(async (id: string) => (id.startsWith("hd") ? "tuner" : { url: `https://origin/${id}.m3u8` }));
    mockOnDisk.mockResolvedValue({ hd1: { ...onDisk("hd1", 1_000_000 - LIVE_FRAME_REFRESH_MS - 1, 2), clip: "file:///pool/hd1/c.mp4" } });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["hd1"], ["m2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m2"]);
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("a whole row waiting out its failures holds no row partly on screen back", async () => {
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => {
      if (channelId === "m1") throw new Error("refused");
      return frames({ channelId });
    });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"], ["m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    // The first failure waits nothing, so the whole row fights once more before the partly shown row reads.
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1", "m2"]);
  });

  it("reads a picture still missing its clip again at once, and again when the grab brought none, behind a card with nothing", async () => {
    mockOnDisk.mockResolvedValue({ m1: { ...onDisk("m1", 1_000_000 - 2_000, 2), clip: undefined } });
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => (channelId === "m1" ? { ...frames({ channelId }), clip: null } : frames({ channelId })));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    // m2 has no picture at all, so it goes before m1's missing clip.
    expect(grabs()).toEqual(["m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m2", "m1"]);
    expect(mockLiveFrame.mock.calls[1][0]).toMatchObject({ clipSpan: LIVE_FRAME_CLIP_S, shownPts: undefined, shownUri: undefined });
    // No clip came: the card is still due, and asks for the clip again rather than an unchanged check.
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m2", "m1", "m1"]);
    expect(mockLiveFrame.mock.calls[2][0]).toMatchObject({ shownPts: undefined, shownUri: undefined });
  });

  it("a picture whose grab brings no clip tries again behind the refresh due before it, and twice clipless waits the ladder", async () => {
    mockOnDisk.mockResolvedValue({
      m1: { ...onDisk("m1", 1_000_000 - 2_000, 2), clip: undefined },
      m2: { ...onDisk("m2", 1_000_000 - LIVE_FRAME_REFRESH_MS - 1, 2), clip: "file:///pool/m2/c.mp4" },
    });
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => (channelId === "m1" ? { ...frames({ channelId }), clip: null } : frames({ channelId })));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    // m1's clipless grab is its first failure: m2's refresh came due before it, so m2 reads, then m1 tries again.
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1"]);
    // Clipless twice: m1 waits the ladder, and m2's next refresh comes first again.
    await advance(LIVE_FRAME_REFRESH_MS - LIVE_FRAME_SPACING_MS - 1);
    expect(grabs()).toEqual(["m1", "m2", "m1"]);
    await advance(1);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m1"]);
  });

  it("a card that failed once waits behind a card whose refresh came due before its retry", async () => {
    mockOnDisk.mockResolvedValue({ m2: { ...onDisk("m2", 1_000_000 - LIVE_FRAME_REFRESH_MS + 60_000, 2), clip: "file:///pool/m2/c.mp4" } });
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => (channelId === "m1" ? { uris: [], cancelled: false, reason: "frame" } : frames({ channelId })));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    // m1 failed once and is due at its try; m2 is due 60 s later: m1 first, then its second failure puts it on the ladder.
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    setPlaybackHold("video", true);
    await advance(LIVE_FRAME_RETRY_MS + 5_000);
    // Both are due while playback held the link; m2's refresh came due before m1's rung, so it reads first.
    setPlaybackHold("video", false);
    await advance(0);
    expect(grabs()).toEqual(["m1", "m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1", "m2", "m1"]);
  });

  it("cancels wall reads and keeps multiview on disk previews even during a quick return", async () => {
    let finish!: () => void;
    mockLiveFrame.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    setLiveFramesActive("wall", true);
    setLiveFrameViewable("wall", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    setMultiviewFrameHold(true);
    expect(mockCancel).toHaveBeenCalledWith("m1");
    expect(stopLivePreview).toHaveBeenCalled();
    finish();
    await flush();
    setPlaybackHold(MULTIVIEW_PLAYBACK_OWNER, true);
    mockOnDisk.mockResolvedValue({ m3: onDisk("m3", Date.now()) });
    setLiveFramesActive("multiview", true);
    setLiveFrameViewable("multiview", ["m3", "m4"]);
    await advance(0);
    expect(liveFrameFor("m3")).toBeDefined();
    setPlaybackHold(MULTIVIEW_PLAYBACK_OWNER, false);
    setLiveFramesActive("wall", true);
    await advance(60_000);
    expect(grabs()).toEqual(["m1"]);
    setMultiviewFrameHold(false);
    await advance(1_200);
    setMultiviewFrameHold(true);
    await advance(10_000);
    expect(grabs()).toEqual(["m1"]);
    setMultiviewFrameHold(false);
    await advance(2_000);
    expect(grabs()).toHaveLength(2);
  });

  it("prevents a pending origin lookup from starting a grab after multiview takes priority", async () => {
    let finish!: () => void;
    mockResolveOrigin.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ url: "https://origin/m1.ts" }))));
    setLiveFramesActive("wall", true);
    setLiveFrameViewable("wall", ["m1"]);
    await advance(0);
    setMultiviewFrameHold(true);
    finish();
    await advance(10_000);
    expect(grabs()).toEqual([]);
    setMultiviewFrameHold(false);
    await advance(2_000);
  });

  it("a grab that brings the clip clears the failures its clipless grabs counted", async () => {
    mockOnDisk.mockResolvedValue({ m1: { ...onDisk("m1", 1_000_000 - 2_000, 2), clip: undefined } });
    let withClip = false;
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => (withClip ? frames({ channelId }) : { ...frames({ channelId }), clip: null }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    withClip = true;
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    expect(liveClipFor("m1")).toBeDefined();
    expect(liveFrameDueAt("m1")).toBe(1_000_000 + LIVE_FRAME_SPACING_MS + LIVE_FRAME_REFRESH_MS);
  });

  it("stops a refresh for a focused card still missing its picture, never another card's first grab", async () => {
    const answers = new Map<string, (result: unknown) => void>();
    mockOnDisk.mockResolvedValue({
      m1: { ...onDisk("m1", 1_000_000 - LIVE_FRAME_REFRESH_MS - 1, 2), clip: "file:///pool/m1/c.mp4" },
      m2: { ...onDisk("m2", 1_000_000 - LIVE_FRAME_REFRESH_MS - 1, 2), clip: "file:///pool/m2/c.mp4" },
    });
    mockLiveFrame.mockImplementation(({ channelId }: { channelId: string }) => new Promise((resolve) => answers.set(channelId, resolve)));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
    await advance(0);
    expect(grabs()).toEqual(["m3"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m3", "m1"]);
    answers.get("m3")?.(frames({ channelId: "m3" }));
    await flush();
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m3", "m1", "m2"]);
    setLiveFrameViewable("guide", ["m1", "m2", "m3", "m4"]);
    expect(mockCancel).not.toHaveBeenCalled();
    setLiveFrameFocus("m4");
    expect(mockCancel.mock.calls).toEqual([["m1"]]);
    setLiveFrameFocus(null);
    for (const answer of answers.values()) answer({ uris: [], cancelled: true });
    await flush();
  });

  it("follows focus as it moves, and falls back to view order once it clears", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameFocus("m5");
    setLiveFrameViewable("guide", ["m1", "m2", "m3", "m4", "m5"]);
    await advance(0);
    expect(grabs()).toEqual(["m5"]);
    setLiveFrameFocus("m1");
    await advance(0);
    expect(grabs()).toEqual(["m5", "m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m5", "m1", "m2"]);
    setLiveFrameFocus(null);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m5", "m1", "m2", "m3", "m4"]);
  });

  it("keeps view order while focus sits on a channel out of view", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameFocus("m9");
    setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
    await advance(0);
    for (let i = 0; i < 3; i += 1) await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m3"]);
    setLiveFrameFocus(null);
  });

  it("orders the wall's cards by its focused card too", async () => {
    setLiveFramesActive("wall", true);
    setLiveFrameFocus("m3");
    setLiveFrameViewable("wall", ["m1", "m2", "m3", "m4"]);
    await advance(0);
    for (let i = 0; i < 4; i += 1) await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m3", "m2", "m4", "m1"]);
    setLiveFrameFocus(null);
  });

  it("starts a focused card missing its picture at once, without waiting out the dwell or a refresh", async () => {
    mockOnDisk.mockResolvedValue({
      m1: { ...onDisk("m1", 1_000_000 - 1_000, 2), clip: "file:///pool/m1/c.mp4" },
      m2: { ...onDisk("m2", 1_000_000 - 1_000, 2), clip: "file:///pool/m2/c.mp4" },
    });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual([]);
    setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
    setLiveFrameFocus("m3");
    await advance(0);
    expect(grabs()).toEqual(["m3"]);
    setLiveFrameFocus(null);
  });

  it("takes a card that never failed before one retrying past its backoff", async () => {
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) =>
      channelId === "m1" && grabs().filter((id) => id === "m1").length === 1 ? { uris: [], cancelled: false, reason: "frame" } : frames({ channelId }),
    );
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    expect(liveFrameFor("m1")).toBeUndefined();
    // Both become eligible in the same pass: m1 past its backoff, m2 never tried.
    setLiveFramesActive("guide", false);
    await advance(LIVE_FRAME_RETRY_MS);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    setLiveFramesActive("guide", true);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1"]);
  });

  it("never grabs a card missing its picture before its backoff passes, focused or not", async () => {
    mockLiveFrame.mockImplementation(async () => ({ uris: [], cancelled: false, reason: "frame" }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    // The first failure costs no wait; the second starts the ladder, and focus does not cut it.
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    setLiveFrameFocus("m1");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    await advance(LIVE_FRAME_RETRY_MS - LIVE_FRAME_FOCUS_DWELL_MS - 1);
    expect(grabs()).toEqual(["m1", "m1"]);
    await advance(1);
    expect(grabs()).toEqual(["m1", "m1", "m1"]);
    setLiveFrameFocus(null);
  });

  it("asks a cancelled first grab again on the next slot", async () => {
    let first = true;
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => {
      if (first) {
        first = false;
        return { uris: [], cancelled: true };
      }
      return frames({ channelId });
    });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    expect(liveFrameFor("m1")).toBeDefined();
  });

  it("lets a refresh answer unchanged only once the card has its clip", async () => {
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => ({ uris: burst(channelId, Date.now(), 2), pts: 7, cancelled: false }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveClipFor("m1")).toBeUndefined();
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => ({ ...frames({ channelId }), pts: 7 }));
    await advance(LIVE_FRAME_SPACING_MS);
    expect(mockLiveFrame.mock.calls[1][0]).toMatchObject({ shownPts: undefined, shownUri: undefined });
    expect(liveClipFor("m1")).toBeDefined();
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(mockLiveFrame.mock.calls.at(-1)?.[0]).toMatchObject({ shownPts: 7, shownUri: `file:///pool/m1/live-${1_000_000 + LIVE_FRAME_SPACING_MS}-0.jpg` });
  });

  describe("preempting a refresh for the focused card", () => {
    const answers = new Map<string, (result: unknown) => void>();
    const withClip = (id: string) => ({ ...onDisk(id, 1_000_000 - LIVE_FRAME_REFRESH_MS - 1, 2), clip: `file:///pool/${id}/c.mp4` });
    const settle = async () => {
      setLiveFrameFocus(null);
      for (const answer of answers.values()) answer({ uris: [], cancelled: true });
      answers.clear();
      await flush();
    };
    beforeEach(() => {
      mockLiveFrame.mockImplementation(({ channelId }: { channelId: string }) => new Promise((resolve) => answers.set(channelId, resolve)));
    });

    it("leaves every grab alone while a slot is free", async () => {
      mockOnDisk.mockResolvedValue({ m1: withClip("m1") });
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      expect(grabs()).toEqual(["m2"]);
      setLiveFrameFocus("m2");
      expect(mockCancel).not.toHaveBeenCalled();
      await settle();
    });

    it("leaves two first grabs alone", async () => {
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2"]);
      setLiveFrameFocus("m3");
      expect(mockCancel).not.toHaveBeenCalled();
      await settle();
    });

    it("leaves refreshes alone for a focused card that has its picture and clip", async () => {
      mockOnDisk.mockResolvedValue({ m1: withClip("m1"), m2: withClip("m2"), m3: { ...onDisk("m3", 1_000_000 - 1_000, 2), clip: "file:///pool/m3/c.mp4" } });
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2"]);
      setLiveFrameFocus("m3");
      expect(mockCancel).not.toHaveBeenCalled();
      await settle();
    });

    it("leaves refreshes alone for a focused card out of view", async () => {
      mockOnDisk.mockResolvedValue({ m1: withClip("m1"), m2: withClip("m2") });
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2"]);
      setLiveFrameFocus("m9");
      expect(mockCancel).not.toHaveBeenCalled();
      await settle();
    });

    it("stops one refresh, then grabs the focused card in the slot it frees", async () => {
      mockOnDisk.mockResolvedValue({ m1: withClip("m1"), m2: withClip("m2") });
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2"]);
      setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
      setLiveFrameFocus("m3");
      expect(mockCancel.mock.calls).toEqual([["m1"]]);
      answers.get("m1")?.({ uris: [], cancelled: true });
      await flush();
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m3"]);
      await settle();
    });
  });

  it("carries the clip a burst had on disk, and lets it go with the burst", async () => {
    mockOnDisk.mockResolvedValue({ m1: { ...onDisk("m1", 1_000_000 - 2_000, 2), clip: "file:///pool/m1/live-998000-clip.mp4" } });
    mockLiveFrame.mockRejectedValue(new Error("dead origin"));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveClipFor("m1")?.uri).toBe("file:///pool/m1/live-998000-clip.mp4");
    await advance(LIVE_FRAME_EXPIRY_MS);
    expect(liveClipFor("m1")).toBeUndefined();
  });

  it("keeps a card's picture while a grab streams, and shows the grab once it lands whole", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    const resting = liveFrameFor("m1");
    let answer: (() => void) | undefined;
    mockLiveFrame.mockImplementation(
      ({ channelId }: { channelId: string }) =>
        new Promise((resolve) => (answer = () => resolve({ uris: burst(channelId, Date.now(), 2), clip: clipOf(channelId, Date.now()), pts: 9, cancelled: false }))),
    );
    await advance(LIVE_FRAME_REFRESH_MS);
    emitLiveFrame({ channelId: "m1", uri: `file:///pool/m1/live-${Date.now()}-0.jpg`, index: 0 });
    expect(liveFrameFor("m1")).toBe(resting);
    answer?.();
    await flush();
    expect(liveFrameFor("m1")?.uri).toBe(`file:///pool/m1/live-${1_000_000 + LIVE_FRAME_REFRESH_MS}-1.jpg`);
  });

  it("shows each frame the grab streams before its burst resolves", async () => {
    let answer: (() => void) | undefined;
    mockLiveFrame.mockImplementation(
      ({ channelId }: { channelId: string }) =>
        new Promise((resolve) => (answer = () => resolve({ uris: burst(channelId, 1_000_000, 2), clip: clipOf(channelId, 1_000_000), pts: 5, cancelled: false }))),
    );
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    expect(listener).not.toHaveBeenCalled();

    emitLiveFrame({ channelId: "m1", uri: "file:///pool/m1/live-1000000-0.jpg", index: 0 });
    expect(liveFrameFor("m1")).toEqual({ uri: "file:///pool/m1/live-1000000-0.jpg", cacheKey: "live-m1-1000000-0" });
    expect(listener).toHaveBeenCalledTimes(1);
    emitLiveFrame({ channelId: "m1", uri: "file:///pool/m1/live-1000000-1.jpg", index: 1 });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(liveFrameFor("m1")?.uri).toBe("file:///pool/m1/live-1000000-1.jpg");
    // A frame for a channel no grab is reading is dropped.
    emitLiveFrame({ channelId: "m9", uri: "file:///pool/m9/live-1000000-0.jpg", index: 0 });
    expect(liveFrameFor("m9")).toBeUndefined();

    answer?.();
    await flush();
    expect(liveFrameFor("m1")).toEqual({ uri: "file:///pool/m1/live-1000000-1.jpg", cacheKey: "live-m1-1000000-1" });
  });

  it("replaces the burst on every streamed frame, so a snapshot reader repaints", async () => {
    let answer: (() => void) | undefined;
    mockLiveFrame.mockImplementation(() => new Promise((resolve) => (answer = () => resolve({ uris: [], cancelled: true }))));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    emitLiveFrame({ channelId: "m1", uri: "file:///pool/m1/live-1000000-0.jpg", index: 0 });
    const first = liveFrameReel("m1");
    emitLiveFrame({ channelId: "m1", uri: "file:///pool/m1/live-1000000-1.jpg", index: 1 });
    const second = liveFrameReel("m1");
    expect(second).not.toBe(first);
    expect(second?.frames.map((frame) => frame.cacheKey)).toEqual(["live-m1-1000000-0", "live-m1-1000000-1"]);
    answer?.();
    await flush();
  });

  it("promotes a row focused past the dwell to the front, on its short floor, never past backoff", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);

    // Fresh bursts everywhere: nothing is due, but a dwell on m2 asks for it after its short floor.
    await advance(LIVE_FRAME_FOCUS_REFRESH_MS);
    setLiveFrameFocus("m2");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    await advance(1);
    expect(grabs()).toEqual(["m1", "m2", "m2"]);

    // Leaving the row retires the promotion: the short floor asks for nothing more.
    clearLiveFrameFocus("m2");
    await advance(LIVE_FRAME_FOCUS_REFRESH_MS);
    expect(grabs()).toEqual(["m1", "m2", "m2"]);

    // A glance shorter than the dwell promotes nothing.
    setLiveFrameFocus("m1");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS / 2);
    clearLiveFrameFocus("m1");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    expect(grabs()).toEqual(["m1", "m2", "m2"]);
  });

  it("asks a channel again at the refresh floor, doubles the wait while its live edge stands still, and drops back once it moves", async () => {
    let pts = 1;
    let still = false;
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) =>
      still ? { uris: [], unchanged: true, cancelled: false } : { uris: burst(channelId, Date.now(), 1), clip: clipOf(channelId, Date.now()), pts, cancelled: false },
    );
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    expect(listener).toHaveBeenCalledTimes(1);

    still = true;
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(grabs()).toHaveLength(2);
    expect(mockLiveFrame.mock.calls[1][0]).toMatchObject({ shownPts: 1 });
    // The verify re-dates the burst and moves its due: subscribers hear it, on the same burst object.
    expect(listener).toHaveBeenCalledTimes(2);
    const shown = liveFrameFor("m1");
    // Each unchanged answer doubles the wait: 4 min, then the 5 min cap.
    for (const waitMs of [240_000, LIVE_FRAME_REFRESH_CAP_MS, LIVE_FRAME_REFRESH_CAP_MS, LIVE_FRAME_REFRESH_CAP_MS]) {
      const before = grabs().length;
      await advance(waitMs - 1);
      expect(grabs()).toHaveLength(before);
      await advance(1);
      expect(grabs()).toHaveLength(before + 1);
    }
    expect(liveFrameFor("m1")).toBe(shown);

    still = false;
    pts = 2;
    await advance(LIVE_FRAME_REFRESH_CAP_MS);
    expect(listener).toHaveBeenCalledTimes(7);
    const moved = grabs().length;
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(grabs()).toHaveLength(moved + 1);
    expect(mockLiveFrame.mock.calls[moved][0]).toMatchObject({ shownPts: 2 });
  });

  describe("liveFrameDueAt", () => {
    it("counts the shown burst's refresh from its grab; nothing before any picture", async () => {
      expect(liveFrameDueAt("m1")).toBeUndefined();
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1"]);
      await advance(0);
      expect(liveFrameDueAt("m1")).toBe(1_000_000 + LIVE_FRAME_REFRESH_MS);
    });

    it("stretches with the doubled wait while the live edge stands still", async () => {
      let still = false;
      mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => (still ? { uris: [], unchanged: true, cancelled: false } : frames({ channelId })));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1"]);
      await advance(0);
      still = true;
      await advance(LIVE_FRAME_REFRESH_MS);
      expect(liveFrameDueAt("m1")).toBe(1_000_000 + LIVE_FRAME_REFRESH_MS + 240_000);
    });

    it("shortens to the focus floor on promotion and stretches back on leave, telling subscribers both times", async () => {
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2"]);
      const grabbedAt = 1_000_000 + LIVE_FRAME_SPACING_MS;
      const listener = jest.fn();
      subscribeLiveFrame("m2", listener);
      setLiveFrameFocus("m2");
      await advance(LIVE_FRAME_FOCUS_DWELL_MS);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(liveFrameDueAt("m2")).toBe(grabbedAt + LIVE_FRAME_FOCUS_REFRESH_MS);
      setLiveFrameFocus(null);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(liveFrameDueAt("m2")).toBe(grabbedAt + LIVE_FRAME_REFRESH_MS);
    });
  });

  it("asks again soon for a playing channel not yet known to be a tuner, so its card gets its picture within seconds", async () => {
    setPlaybackHold("video", true);
    const stop = refreshLiveFrameWhilePlaying("hd7", "http://127.0.0.1:5000/tok/master.m3u8");
    await advance(0);
    expect(grabs()).toEqual([]);
    noteTunerChannel("hd7");
    await advance(LIVE_FRAME_TUNER_UNKNOWN_RETRY_MS);
    expect(grabs()).toEqual(["hd7"]);
    stop();
  });

  it("skips session-only cards without blocking direct cards or starting focus previews", async () => {
    mockResolveOrigin.mockImplementation(async (id) => (id === "relay" ? "session" : { url: "https://origin/news.ts" }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["relay"], ["news"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    setLiveFrameFocus("relay");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    expect(grabs()).toEqual(["news"]);
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("fills an idle wall from explicit frame inputs without warming or opening the channels", async () => {
    const ids = Array.from({ length: 8 }, (_, n) => `buffered-${n}`);
    mockResolveOrigin.mockImplementation(async (id) => {
      if (id === "private") return "session";
      if (id === "hardware") return "tuner";
      return { frame: { url: `https://server/frames/${id}`, headers: { Authorization: "test" }, originKey: "buffer" } };
    });
    setLiveFrameViewable("wall", [...ids, "private", "hardware"]);
    setLiveFramesActive("wall", true);
    setLiveFrameFocus(ids[0]);
    await advance(0);
    for (let i = 0; i < 10; ++i) await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(ids);
    for (const [i, id] of ids.entries()) {
      expect(mockLiveFrame.mock.calls[i][0]).toMatchObject({ inputUrl: `https://server/frames/${id}`, httpHeaders: { Authorization: "test" }, originKey: "buffer", viaProxy: true });
      expect(liveFrameFor(id)).toBeDefined();
      expect(liveClipFor(id)).toBeDefined();
      expect(requiresSession(id)).toBe(true);
    }
    await advance(LIVE_FRAME_FOCUS_REFRESH_MS);
    expect(grabs()).toEqual([...ids, ids[0]]);
    expect(mockShowLivePreview).not.toHaveBeenCalledWith(ids[0]);
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("does not judge a channel down from a frame service failure", async () => {
    mockResolveOrigin.mockResolvedValue({ frame: { url: "https://server/frames/one" } });
    mockLiveFrame.mockResolvedValue({ reason: "open", failure: "HTTP 404" });
    setLiveFrameViewable("wall", ["one"]);
    setLiveFramesActive("wall", true);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["one", "one"]);
    expect(healthFor("one")).toBe("unknown");
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("respects a recording hold discovered while resolving a frame input for the first time", async () => {
    mockResolveOrigin.mockResolvedValue({ frame: { url: "https://server/frames/one", originKey: "buffer" } });
    await setOriginRecording("buffer", true);
    try {
      setLiveFrameViewable("wall", ["one"]);
      setLiveFramesActive("wall", true);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(mockResolveOrigin).toHaveBeenCalledTimes(1);
      expect(grabs()).toEqual([]);
    } finally {
      await setOriginRecording("buffer", false);
    }
    await advance(0);
    expect(grabs()).toEqual(["one"]);
  });

  it("retries a cold local playlist once without opening a stream", async () => {
    setPlaybackHold("video", true);
    mockLiveFrame.mockResolvedValue({ reason: "empty" });
    const session = "http://127.0.0.1:51000/slow/master.m3u8";
    const stop = refreshLiveFrameWhilePlaying("slow", session, true);
    await advance(0);
    await advance(LIVE_FRAME_TUNER_UNKNOWN_RETRY_MS);
    await advance(LIVE_FRAME_TUNER_UNKNOWN_RETRY_MS);
    expect(mockLiveFrame.mock.calls.map(([config]) => config.inputUrl)).toEqual([session, session]);
    expect(mockResolveOrigin).not.toHaveBeenCalled();
    expect(mockOpenChannel).not.toHaveBeenCalled();
    stop();
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(grabs()).toHaveLength(2);
  });

  it("samples a relay from local playback even before the wall sees it, never through the provider", async () => {
    setPlaybackHold("video", true);
    const session = "http://127.0.0.1:51000/tok/master.m3u8";
    const stop = refreshLiveFrameWhilePlaying("relay", session, true);
    await advance(0);
    expect(mockLiveFrame.mock.calls[0][0].inputUrl).toBe(session);
    expect(liveFrameFor("relay")).toBeDefined();
    setMultiviewFrameHold(true);
    await advance(LIVE_FRAME_REFRESH_MS);
    stop();
    setMultiviewFrameHold(false);
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(grabs()).toEqual(["relay"]);
    expect(mockResolveOrigin).not.toHaveBeenCalled();
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("takes a playing hardware tuner channel's picture off the player's session while playback holds the link, never off the tuner", async () => {
    mockResolveOrigin.mockImplementation(async (id: string) => (id.startsWith("hd") ? "tuner" : null));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["hd1"]);
    await advance(0);
    setLiveFramesActive("guide", false);
    setPlaybackHold("video", true);
    const session = "http://127.0.0.1:5000/tok/master.m3u8";
    const stop = refreshLiveFrameWhilePlaying("hd1", session);
    await advance(0);
    expect(mockLiveFrame.mock.calls.map(([config]) => config)).toEqual([expect.objectContaining({ channelId: "hd1", inputUrl: session, count: LIVE_FRAME_COLD_COUNT })]);
    expect(liveFrameFor("hd1")).toBeDefined();
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(grabs()).toEqual(["hd1", "hd1"]);
    stop();
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(grabs()).toEqual(["hd1", "hd1"]);
    // A channel the sampler can read itself is left to the sampler.
    const other = refreshLiveFrameWhilePlaying("m9", session);
    await advance(0);
    expect(grabs()).toEqual(["hd1", "hd1"]);
    other();
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it.each([null, "untuned"])("skips %s without opening a stream or blocking the next card", async (origin) => {
    mockResolveOrigin.mockResolvedValueOnce(origin);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1", "m1"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(mockOpenChannel).not.toHaveBeenCalled();
    expect(mockCloseLiveStream).not.toHaveBeenCalled();
    expect(grabs()).toEqual(["m1"]);
    expect(healthFor("t1")).toBe("unknown");
  });

  it("never opens a channel only a hardware tuner carries, in view or focused past the dwell, and reads its origin once", async () => {
    mockResolveOrigin.mockImplementation(async (id: string) => (id.startsWith("hd") ? "tuner" : id.startsWith("m") ? { url: `https://origin/${id}.m3u8` } : null));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["hd1", "m1", "hd2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    setLiveFrameFocus("hd1");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS + LIVE_FRAME_REFRESH_MS);
    expect(mockOpenChannel).not.toHaveBeenCalled();
    expect(grabs().filter((id) => id.startsWith("hd"))).toEqual([]);
    expect(grabs()).toContain("m1");
    expect(mockResolveOrigin.mock.calls.filter(([id]) => id === "hd1")).toHaveLength(1);
    expect(mockShowLivePreview).not.toHaveBeenCalledWith("hd1");
  });

  it("never opens a server stream after an origin read throws", async () => {
    mockLiveFrame.mockRejectedValueOnce(new Error("engine gone"));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1"]);
    await advance(0);
    expect(grabs()).toEqual(["t1"]);
    expect(mockOpenChannel).not.toHaveBeenCalled();
  });

  it("backs off a channel that gives no frame: no wait after the first failure, the long ladder from the second", async () => {
    mockLiveFrame.mockResolvedValue({ uris: [], cancelled: false, reason: "frame" });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    expect(mockLiveFrame.mock.calls[0][0]).toMatchObject({ deadline: LIVE_FRAME_DEADLINE_S, count: LIVE_FRAME_COLD_COUNT });
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    expect(mockLiveFrame.mock.calls[1][0]).toMatchObject({ deadline: LIVE_FRAME_DEADLINE_S, count: LIVE_FRAME_COLD_COUNT });
    // From the second failure on, the long wait, doubling.
    await advance(LIVE_FRAME_RETRY_MS - 1);
    expect(grabs()).toEqual(["m1", "m1"]);
    await advance(1);
    expect(grabs()).toEqual(["m1", "m1", "m1"]);
    await advance(LIVE_FRAME_RETRY_MS * 2 - 1);
    expect(grabs()).toEqual(["m1", "m1", "m1"]);
    await advance(1);
    expect(grabs()).toEqual(["m1", "m1", "m1", "m1"]);
    expect(liveFrameFor("m1")).toBeUndefined();
  });

  it("an open our own watchdog cut and one the provider answered 404 both try once more at once, then wait the ladder", async () => {
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => ({
      uris: [],
      cancelled: false,
      reason: "open",
      failure: channelId === "m1" ? "open: Immediate exit requested" : "open: Server returned 404 Not Found",
    }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
    await advance(LIVE_FRAME_RETRY_MS - LIVE_FRAME_SPACING_MS * 2 - 1);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS * 2 + 1);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m1", "m2"]);
  });

  describe("the focused card past its dwell", () => {
    const answers = new Map<string, (result: unknown) => void>();
    const stale = (id: string) => ({ ...onDisk(id, 1_000_000 - LIVE_FRAME_FOCUS_REFRESH_MS - 1, 2), clip: `file:///pool/${id}/c.mp4` });

    it("reads first and nothing else reads until its burst is fresh; the others follow, and it reads again at its floor", async () => {
      mockOnDisk.mockResolvedValue({ m2: stale("m2") });
      mockLiveFrame.mockImplementation(({ channelId }: { channelId: string }) => new Promise((resolve) => answers.set(channelId, resolve)));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
      setLiveFrameFocus("m2");
      await advance(0);
      // Before the dwell a card missing its picture goes first, nearest the focus.
      expect(grabs()).toEqual(["m1"]);
      await advance(LIVE_FRAME_FOCUS_DWELL_MS);
      // The dwell: m2 is stale, so m1's read is stopped and m2 reads; m3 waits.
      expect(mockCancel.mock.calls).toEqual([["m1"]]);
      answers.get("m1")?.({ uris: [], cancelled: true });
      await flush();
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2"]);
      await advance(LIVE_FRAME_SPACING_MS * 3);
      expect(grabs()).toEqual(["m1", "m2"]);
      answers.get("m2")?.(frames({ channelId: "m2" }));
      await flush();
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m3"]);
      answers.get("m1")?.(frames({ channelId: "m1" }));
      answers.get("m3")?.(frames({ channelId: "m3" }));
      await flush();
      // At the focus floor m2 is stale again and reads before any refresh.
      await advance(LIVE_FRAME_FOCUS_REFRESH_MS);
      expect(grabs().at(-1)).toBe("m2");
      setLiveFrameFocus(null);
      for (const answer of answers.values()) answer({ uris: [], cancelled: true });
      answers.clear();
      await flush();
    });

    it("lets the others read while it waits out its own failure", async () => {
      mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => (channelId === "m2" ? { uris: [], cancelled: false, reason: "frame" } : frames({ channelId })));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
      setLiveFrameFocus("m2");
      await advance(0);
      expect(grabs()).toEqual(["m2"]);
      // The first failure costs no wait: the focused card tries once more; the second puts it on the ladder.
      await advance(LIVE_FRAME_FOCUS_DWELL_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m2", "m2", "m1", "m3"]);
      await advance(LIVE_FRAME_RETRY_MS);
      expect(grabs()).toEqual(["m2", "m2", "m1", "m3", "m2"]);
      setLiveFrameFocus(null);
    });

    it("holds back only the cards on its provider while it reads; another provider's card reads in the second slot", async () => {
      const answers = new Map<string, (result: unknown) => void>();
      mockResolveOrigin.mockImplementation(async (id: string) =>
        id.startsWith("m") ? { url: `https://origin/${id}.m3u8`, originKey: "origin" } : id.startsWith("o") ? { url: `https://other/${id}.m3u8`, originKey: "other" } : null,
      );
      mockOnDisk.mockResolvedValue({ m2: stale("m2") });
      mockLiveFrame.mockImplementation(({ channelId }: { channelId: string }) => new Promise((resolve) => answers.set(channelId, resolve)));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2", "o1"]);
      // m1 and o1 read once, so their providers are known.
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "o1"]);
      answers.get("m1")?.(frames({ channelId: "m1" }));
      answers.get("o1")?.({ uris: [], cancelled: false, reason: "frame" });
      await flush();
      setLiveFrameFocus("m2");
      await advance(LIVE_FRAME_FOCUS_DWELL_MS);
      expect(grabs()).toEqual(["m1", "o1", "m2"]);
      // While m2 reads, o1 (other provider, due again) reads beside it; m1 would wait, had it needed anything.
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "o1", "m2", "o1"]);
      setLiveFrameFocus(null);
      for (const answer of answers.values()) answer({ uris: [], cancelled: true });
      answers.clear();
      await flush();
    });
  });

  it("a grab with no connection spare on the provider for its whole budget goes to the back of the line, and the next card on it asks at once", async () => {
    mockLiveFrame.mockResolvedValue({ uris: [], cancelled: true, reason: "busy" });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
    mockLiveFrame.mockImplementation(async (config: { channelId: string }) => frames(config));
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
    expect(liveFrameFor("m2")).toBeDefined();
  });

  describe("a provider turning a grab away", () => {
    const refused = { uris: [], cancelled: false, reason: "refused", failure: "open: Server returned 429 Too Many Requests" };
    const byProvider = async (id: string) =>
      id.startsWith("m") ? { url: `https://origin/${id}.m3u8`, originKey: "origin" } : id.startsWith("o") ? { url: `https://other/${id}.m3u8`, originKey: "other" } : null;

    it("parks no card on a timer: a refused card goes behind the others, another provider's card reads meanwhile, and a grab the provider admits brings the refused ones back at once", async () => {
      mockResolveOrigin.mockImplementation(byProvider);
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => (config.channelId.startsWith("m") ? refused : frames(config)));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2", "o1"]);
      await advance(0);
      expect(grabs()).toEqual(["m1"]);
      expect(healthFor("m1")).toBe("unknown");
      // Each card fights for itself: m2 asks at once, o1 reads its own provider, then the refused ones try again.
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "o1"]);
      expect(liveFrameFor("o1")).toBeDefined();
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "o1", "m1", "m2"]);
      // Refused twice: both wait the ladder, while o1 refreshes on its own floor.
      await advance(LIVE_FRAME_RETRY_MS - LIVE_FRAME_SPACING_MS * 2);
      expect(grabs()).toEqual(["m1", "m2", "o1", "m1", "m2", "o1"]);
      expect(liveFrameDueAt("m1")).toBeUndefined();
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => frames(config));
      await advance(LIVE_FRAME_SPACING_MS - 1);
      expect(grabs()).toEqual(["m1", "m2", "o1", "m1", "m2", "o1"]);
      await advance(1);
      expect(grabs()).toEqual(["m1", "m2", "o1", "m1", "m2", "o1", "m1"]);
      // m1 was admitted: m2 is due now, its ladder forgotten.
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "o1", "m1", "m2", "o1", "m1", "m2"]);
      expect(liveFrameFor("m2")).toBeDefined();
      expect(healthFor("m1")).toBe("up");
    });

    it("keeps a refused card's count: brought back by a sibling and refused again, it waits the next rung", async () => {
      mockResolveOrigin.mockImplementation(byProvider);
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => (config.channelId === "m1" ? refused : frames(config)));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      // m1 refused, m2 admitted (m1 due now), m1 refused again: the ladder's first rung.
      expect(grabs()).toEqual(["m1", "m2", "m1"]);
      await advance(LIVE_FRAME_REFRESH_MS - LIVE_FRAME_SPACING_MS - 1);
      expect(grabs()).toEqual(["m1", "m2", "m1"]);
      // m2's refresh is admitted and brings m1 back; refused a third time, it waits the second rung.
      await advance(1);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m1"]);
      await advance(LIVE_FRAME_RETRY_MS - LIVE_FRAME_SPACING_MS - 1);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m1"]);
      // m2's next refresh brings it back once more, before its own rung would have.
      await advance(1);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m1", "m2", "m1"]);
      expect(healthFor("m1")).toBe("unknown");
    });

    it.each([
      { label: "fallback frames", unchanged: false, originServed: false },
      { label: "fallback verification", unchanged: true, originServed: false },
      { label: "a legacy result without source evidence", unchanged: false, originServed: undefined },
    ])("$label preserves sibling backoff until the origin itself serves a grab", async ({ unchanged, originServed }) => {
      mockResolveOrigin.mockImplementation(async (id: string) => ({ url: `https://origin/${id}.m3u8`, originKey: "origin", fallbackUrl: `https://server/${id}.ts` }));
      let siblingGrabs = 0;
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => {
        if (config.channelId === "m1") return refused;
        siblingGrabs += 1;
        return unchanged && siblingGrabs > 1 ? { unchanged: true, cancelled: false, originServed } : { ...frames(config), originServed };
      });
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m1"]);

      // Refresh the sibling on the focus floor while m1 is still on its two-minute backoff.
      await advance(LIVE_FRAME_FOCUS_REFRESH_MS);
      setLiveFrameFocus("m2");
      await advance(LIVE_FRAME_FOCUS_DWELL_MS);
      await advance(1);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
      expect(liveFrameFor("m2")).toBeDefined();

      // Direct success still releases the refused sibling immediately, before its timer expires.
      clearLiveFrameFocus("m2");
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => (config.channelId === "m1" ? refused : frames(config)));
      await advance(LIVE_FRAME_FOCUS_REFRESH_MS);
      setLiveFrameFocus("m2");
      await advance(LIVE_FRAME_FOCUS_DWELL_MS);
      await advance(1);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2", "m2", "m1"]);
    });

    it("an open the provider admitted and never served brings no refused card back", async () => {
      mockResolveOrigin.mockImplementation(byProvider);
      const unserved = { uris: [], cancelled: false, reason: "open", failure: "open: End of file", ended: true };
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => (config.channelId === "m1" ? refused : unserved));
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1", "m2"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      await advance(LIVE_FRAME_SPACING_MS);
      // m1 refused, m2 unserved, m1 refused again (its first failure costs no wait), m2 unserved again.
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
      // m2's unserved opens proved no room: m1 stays on its ladder.
      await advance(LIVE_FRAME_RETRY_MS - LIVE_FRAME_SPACING_MS * 2);
      expect(grabs()).toEqual(["m1", "m2", "m1", "m2"]);
      expect(healthFor("m2")).toBe("down");
    });

    it("a refused raw stream leaves the next channel eligible", async () => {
      mockLiveFrame.mockResolvedValue(refused);
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["t1", "t2"]);
      await advance(0);
      expect(grabs()).toEqual(["t1"]);
      expect(mockOpenChannel).not.toHaveBeenCalled();
      expect(mockCloseLiveStream).not.toHaveBeenCalled();
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["t1", "t2"]);
      expect(mockOpenChannel).not.toHaveBeenCalled();
    });

    it("a group pick clears every refusal", async () => {
      mockLiveFrame.mockResolvedValue(refused);
      setLiveFramesActive("guide", true);
      setLiveFrameViewable("guide", ["m1"]);
      await advance(0);
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m1"]);
      expect(liveFrameDueAt("m1")).toBeUndefined();
      mockLiveFrame.mockImplementation(async (config: { channelId: string }) => frames(config));
      pickGroup("favorites");
      await advance(LIVE_FRAME_SPACING_MS);
      expect(grabs()).toEqual(["m1", "m1", "m1"]);
      expect(liveFrameFor("m1")).toBeDefined();
      pickGroup("all");
    });
  });

  it("stands down while playback holds the link, the app is in the background or the guide is off screen", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1", "m1"]);
    await advance(0);
    expect(grabs()).toEqual(["t1"]);

    setPlaybackHold("video", true);
    await advance(LIVE_FRAME_SPACING_MS * 3);
    expect(grabs()).toEqual(["t1"]);
    setPlaybackHold("video", false);
    await advance(0);
    expect(grabs()).toEqual(["t1", "m1"]);

    appStateListener?.("background");
    await advance(LIVE_FRAME_REFRESH_MS * 2);
    expect(grabs()).toHaveLength(2);
    appStateListener?.("active");
    await advance(0);
    expect(grabs()).toHaveLength(3);

    setLiveFramesActive("guide", false);
    await advance(LIVE_FRAME_REFRESH_MS * 2);
    expect(grabs()).toHaveLength(3);
  });

  it("leaves out a card whose provider a recording holds, and grabs it once the recording ends", async () => {
    await setOriginRecording("held.example", true);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["mh1", "m1"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS * 3);
    expect(grabs()).toEqual(["m1"]);
    await setOriginRecording("held.example", false);
    await advance(0);
    expect(grabs()).toEqual(["m1", "mh1"]);
  });

  it("grabs once the app turned active before any surface wired its listener", async () => {
    (AppState as { currentState: string }).currentState = "inactive";
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual([]);
    (AppState as { currentState: string }).currentState = "active";
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
  });

  it("stops the grab reading when the guide leaves", async () => {
    let answer: (() => void) | undefined;
    mockLiveFrame.mockImplementation(() => new Promise((resolve) => (answer = () => resolve({ uris: [], cancelled: true }))));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1"]);
    await advance(0);
    expect(grabs()).toEqual(["t1"]);
    expect(mockCloseLiveStream).not.toHaveBeenCalled();

    setLiveFramesActive("guide", false);
    expect(mockCancel.mock.calls).toEqual([["t1"]]);
    answer?.();
    await flush();
    expect(mockCloseLiveStream).not.toHaveBeenCalled();
  });

  it("samples the surface that took over, whichever order the two report in, and plays the guide's set back on return", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);

    // The wall pushes: it reports active before the guide reports away.
    setLiveFramesActive("wall", true);
    setLiveFrameViewable("wall", ["m2"]);
    setLiveFramesActive("guide", false);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);
    // The guide's set changes under the wall and waits for its return.
    setLiveFrameViewable("guide", ["m3"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);

    // The wall pops: the guide reports active before the wall reports away.
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("wall", []);
    setLiveFramesActive("wall", false);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m3"]);
  });

  it("shows the newest burst on disk before any grab and counts the refresh from its time", async () => {
    mockOnDisk.mockResolvedValue({ m1: { ...onDisk("m1", 1_000_000 - 2_000, 2), clip: "file:///pool/m1/live-998000-clip.mp4" } });
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(liveFrameFor("m1")).toEqual({ uri: "file:///pool/m1/live-998000-1.jpg", cacheKey: "live-m1-998000-1" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(grabs()).toEqual(["m2"]);
    await advance(LIVE_FRAME_REFRESH_MS - 2_000 - 1);
    expect(grabs()).toEqual(["m2"]);
    await advance(1);
    expect(grabs()).toEqual(["m2", "m1"]);
    expect(mockLiveFrame.mock.calls[1][0].shownPts).toBeUndefined();
    expect(mockOnDisk).toHaveBeenCalledTimes(1);
  });

  it("stops the grab reading the moment playback takes the link, and asks again only once it lets go", async () => {
    let answer: (() => void) | undefined;
    mockLiveFrame.mockImplementation(() => new Promise((resolve) => (answer = () => resolve({ uris: [], cancelled: true }))));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);

    setPlaybackHold("video", true);
    expect(mockCancel.mock.calls).toEqual([["m1"]]);
    answer?.();
    await flush();
    await advance(LIVE_FRAME_REFRESH_CAP_MS);
    expect(grabs()).toEqual(["m1"]);
    setPlaybackHold("video", false);
    // The cancelled grab delivered nothing, so its channel is asked again first.
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => frames({ channelId }));
    await advance(0);
    expect(grabs()).toEqual(["m1", "m1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1", "m2"]);
  });

  it("starts no read for a grab whose origin lookup finishes after playback took the link", async () => {
    let opened: (() => void) | undefined;
    mockResolveOrigin.mockImplementationOnce((id: string) => new Promise((resolve) => (opened = () => resolve({ url: `https://origin/${id}.ts` }))));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1"]);
    await advance(0);
    expect(mockResolveOrigin).toHaveBeenCalledWith("t1");

    setPlaybackHold("video", true);
    expect(mockCancel.mock.calls).toEqual([["t1"]]);
    opened?.();
    await flush();
    expect(grabs()).toEqual([]);
    expect(mockCloseLiveStream).not.toHaveBeenCalled();
    setPlaybackHold("video", false);
  });

  it("starts no read for a grab whose origin lookup finishes after the guide left", async () => {
    let opened: (() => void) | undefined;
    mockResolveOrigin.mockImplementationOnce((id: string) => new Promise((resolve) => (opened = () => resolve({ url: `https://origin/${id}.ts` }))));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1"]);
    await advance(0);
    expect(mockResolveOrigin).toHaveBeenCalledWith("t1");

    setLiveFramesActive("guide", false);
    expect(mockCancel.mock.calls).toEqual([["t1"]]);
    opened?.();
    await flush();
    expect(grabs()).toEqual([]);
    expect(mockCloseLiveStream).not.toHaveBeenCalled();
  });

  it("starts no read for a grab whose card scrolled away while its origin lookup ran, and asks it again when it returns", async () => {
    let opened: (() => void) | undefined;
    mockResolveOrigin.mockImplementationOnce((id: string) => new Promise((resolve) => (opened = () => resolve({ url: `https://origin/${id}.ts` }))));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["t1"]);
    await advance(0);

    setLiveFrameViewable("guide", ["m2"]);
    expect(mockCancel.mock.calls).toEqual([["t1"]]);
    opened?.();
    await flush();
    expect(grabs()).toEqual([]);
    expect(mockCloseLiveStream).not.toHaveBeenCalled();

    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m2"]);
    setLiveFrameViewable("guide", ["t1"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m2", "t1"]);
  });

  it("stops every grab on a group pick, the one still opening included", async () => {
    let opened: (() => void) | undefined;
    mockResolveOrigin
      .mockResolvedValueOnce({ url: "https://origin/m1.m3u8" })
      .mockImplementationOnce((id: string) => new Promise((resolve) => (opened = () => resolve({ url: `https://origin/${id}.ts` }))));
    let answer: ((result: unknown) => void) | undefined;
    mockLiveFrame.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "t2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1"]);
    expect(mockResolveOrigin).toHaveBeenCalledWith("t2");

    pickGroup("favorites");
    expect(mockCancel.mock.calls).toEqual([["m1"], ["t2"]]);
    opened?.();
    await flush();
    expect(grabs()).toEqual(["m1"]);
    expect(mockCloseLiveStream).not.toHaveBeenCalled();
    pickGroup("favorites");
    expect(mockCancel).toHaveBeenCalledTimes(2);
    answer?.({ uris: [], cancelled: true });
    await flush();
    pickGroup("all");
  });

  it("promotes the card focused past its dwell to a live preview while it samples, and drops it when focus moves", async () => {
    mockShowLivePreview.mockClear();
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    setLiveFrameFocus("m1");
    expect(mockShowLivePreview).toHaveBeenLastCalledWith(null);
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    expect(mockShowLivePreview).toHaveBeenLastCalledWith("m1");
    setLiveFrameFocus("m2");
    expect(mockShowLivePreview).toHaveBeenLastCalledWith(null);
  });

  it("upgrades a cold grab to the full burst on the refresh, one open per cycle", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(mockLiveFrame.mock.calls[0][0]).toMatchObject({ count: LIVE_FRAME_COLD_COUNT });
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(mockLiveFrame.mock.calls[1][0]).toMatchObject({ count: LIVE_FRAME_BURST_COUNT });
  });

  it("cancels the grab whose card scrolled away and asks it again as soon as it returns", async () => {
    let answer: ((result: unknown) => void) | undefined;
    mockLiveFrame.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);

    setLiveFrameViewable("guide", ["m2", "m3"]);
    expect(mockCancel.mock.calls).toEqual([["m1"]]);
    answer?.({ uris: [], cancelled: true });
    await flush();
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2"]);

    answer?.(frames({ channelId: "m2" }));
    await flush();
    // Nothing landed for m1, so scrolling back does not sit out a refresh interval.
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => frames({ channelId }));
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m1"]);
  });

  it("walks every refused card once, each on its own backoff, and judges origins down by their words", async () => {
    mockLiveFrame.mockImplementation(async () => ({ uris: [], cancelled: false, reason: "open", failure: "Server returned 404 Not Found" }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2", "m3", "m4"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    // Refusals in a row never rest the sampler: every card in view is probed, then each tries once more at once.
    expect(grabs()).toEqual(["m1", "m2", "m3", "m4"]);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m3", "m4", "m1"]);
    // The retry is each channel's second definitive refusal: down, and on the ladder, nothing resting the others.
    expect(healthFor("m1")).toBe("down");
    for (let i = 0; i < 3; i += 1) await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m2", "m3", "m4", "m1", "m2", "m3", "m4"]);
    await advance(LIVE_FRAME_SPACING_MS * 10);
    expect(grabs()).toHaveLength(8);
    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => frames({ channelId }));
    await advance(LIVE_FRAME_RETRY_MS * 2);
    for (let i = 0; i < 12; i += 1) await advance(LIVE_FRAME_SPACING_MS);
    expect(liveFrameFor("m4")).toBeDefined();
    expect(healthFor("m4")).toBe("up");
  });

  it("a channel its origin judged down reads after every other card in view, is never put first by focus, and is not previewed", async () => {
    const unserved = { uris: [], cancelled: false, reason: "open", failure: "open: End of file", ended: true };
    mockLiveFrame.mockImplementation(async (config: { channelId: string }) => (config.channelId === "m1" ? unserved : frames(config)));
    mockShowLivePreview.mockClear();
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    // m1's first failure costs no wait but puts it behind m2; the origin ends both its opens: down.
    expect(grabs()).toEqual(["m1", "m2", "m1"]);
    expect(healthFor("m1")).toBe("down");
    // Focus on the down card promotes nothing and warms no preview.
    setLiveFrameFocus("m1");
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    expect(mockShowLivePreview).not.toHaveBeenCalledWith("m1");
    setLiveFrameFocus(null);
    // A new card in view reads before the down one, which is on its ladder and then comes last: m2's refresh came due before its rung.
    setLiveFrameViewable("guide", ["m1", "m2", "m3"]);
    await advance(0);
    expect(grabs()).toEqual(["m1", "m2", "m1", "m3"]);
    await advance(LIVE_FRAME_RETRY_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs().slice(0, 6)).toEqual(["m1", "m2", "m1", "m3", "m2", "m1"]);
  });

  it("a down whole row holds no row partly on screen back", async () => {
    const unserved = { uris: [], cancelled: false, reason: "open", failure: "open: End of file", ended: true };
    mockLiveFrame.mockImplementation(async (config: { channelId: string }) => (config.channelId === "m1" ? unserved : frames(config)));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"], ["m2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    expect(healthFor("m1")).toBe("down");
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1", "m2"]);
  });

  it("warms the focused card's preview once its grab has served, not beside the grab", async () => {
    const answers = new Map<string, (result: unknown) => void>();
    mockLiveFrame.mockImplementation(({ channelId }: { channelId: string }) => new Promise((resolve) => answers.set(channelId, resolve)));
    mockShowLivePreview.mockClear();
    setLiveFramesActive("guide", true);
    setLiveFrameFocus("m1");
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(grabs()).toEqual(["m1"]);
    await advance(LIVE_FRAME_FOCUS_DWELL_MS);
    expect(mockShowLivePreview).not.toHaveBeenCalledWith("m1");
    answers.get("m1")?.(frames({ channelId: "m1" }));
    await flush();
    expect(mockShowLivePreview).toHaveBeenLastCalledWith("m1");
    setLiveFrameFocus(null);
  });

  it("judges an origin that opens with no streams down after its retry", async () => {
    mockLiveFrame.mockImplementation(async () => ({ uris: [], cancelled: false, reason: "empty" }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(healthFor("m1")).toBe("unknown");
    await advance(LIVE_FRAME_RETRY_MS + LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1"]);
    expect(healthFor("m1")).toBe("down");
  });

  it("a group pick clears failure backoffs, so the wall it brings probes every card fresh", async () => {
    mockLiveFrame.mockImplementation(async () => ({ uris: [], cancelled: false, reason: "open" }));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    await advance(LIVE_FRAME_SPACING_MS);
    // Two failures: the ladder holds the card.
    expect(grabs()).toEqual(["m1", "m1"]);

    mockLiveFrame.mockImplementation(async ({ channelId }: { channelId: string }) => frames({ channelId }));
    pickGroup("favorites");
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs()).toEqual(["m1", "m1", "m1"]);
    expect(liveFrameFor("m1")).toBeDefined();
    pickGroup("all");
  });

  it("drops stale pictures when a channel becomes untuned without opening it or declaring playback broken", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveFrameFor("m1")).toBeDefined();
    mockResolveOrigin.mockResolvedValue("untuned");
    await advance(LIVE_FRAME_REFRESH_MS + LIVE_FRAME_SPACING_MS);
    expect(mockResolveOrigin).toHaveBeenCalledTimes(2);
    expect(mockOpenChannel).not.toHaveBeenCalled();
    expect(liveFrameFor("m1")).toBeUndefined();
    expect(healthFor("m1")).not.toBe("down");
  });

  it("leaves a stale burst on disk off screen and asks that channel at once", async () => {
    mockOnDisk.mockResolvedValue({ m1: onDisk("m1", 1_000_000 - LIVE_FRAME_EXPIRY_MS - 60_000, 2) });
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    // The day-old pictures never show; the first grab replaces nothing but a placeholder.
    expect(grabs()).toEqual(["m1"]);
    expect(liveFrameFor("m1")?.uri).toBe(`file:///pool/m1/live-1000000-${LAST_FRAME}.jpg`);
  });

  it("expires a burst whose channel keeps failing, so the card lets its old picture go", async () => {
    mockOnDisk.mockResolvedValue({ m1: onDisk("m1", 1_000_000 - 2_000, 2) });
    mockLiveFrame.mockRejectedValue(new Error("dead origin"));
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveFrameFor("m1")).toBeDefined();
    await advance(LIVE_FRAME_EXPIRY_MS);
    expect(liveFrameFor("m1")).toBeUndefined();
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("expires a single-frame burst too, though it has nothing to walk", async () => {
    mockOnDisk.mockResolvedValue({ m1: onDisk("m1", 1_000_000 - 2_000, 1) });
    mockLiveFrame.mockRejectedValue(new Error("dead origin"));
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveFrameFor("m1")).toBeDefined();
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    await advance(LIVE_FRAME_EXPIRY_MS);
    expect(liveFrameFor("m1")).toBeUndefined();
    expect(listener).toHaveBeenCalled();
  });

  it("keeps a burst alive past the expiry while the engine answers unchanged", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveFrameFor("m1")).toBeDefined();
    mockLiveFrame.mockImplementation(async () => ({ unchanged: true, missing: false }));
    // Stepped so each unchanged grab lands before the next stretch of ticks ages the burst.
    for (let stepped = 0; stepped < LIVE_FRAME_EXPIRY_MS + LIVE_FRAME_REFRESH_MS; stepped += LIVE_FRAME_REFRESH_CAP_MS) {
      await advance(LIVE_FRAME_REFRESH_CAP_MS);
    }
    expect(liveFrameFor("m1")).toBeDefined();
    expect(liveFrameReel("m1")?.frames).toHaveLength(LIVE_FRAME_BURST_COUNT);
  });

  it("shows the reel while its frames are valid and lets them go the moment they expire", async () => {
    mockOnDisk.mockResolvedValue({ m1: onDisk("m1", 1_000_000 - 2_000, 3) });
    mockLiveFrame.mockRejectedValue(new Error("dead origin"));
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveFrameReel("m1")?.frames).toHaveLength(3);
    await advance(LIVE_FRAME_EXPIRY_MS - 2_000 - 1_000);
    expect(liveFrameReel("m1")?.frames).toHaveLength(3);
    const told = listener.mock.calls.length;
    await advance(2_000);
    expect(liveFrameReel("m1")).toBeUndefined();
    expect(liveFrameFor("m1")).toBeUndefined();
    expect(listener.mock.calls.length).toBeGreaterThan(told);
  });

  it("lets an off-screen channel's frames go at their expiry too, and asks for a full burst when it returns", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    await advance(LIVE_FRAME_SPACING_MS);
    expect(liveFrameReel("m1")).toBeDefined();
    setLiveFrameViewable("guide", ["m2"]);
    await advance(LIVE_FRAME_EXPIRY_MS + 1_000);
    expect(liveFrameReel("m1")).toBeUndefined();
    const before = grabs().length;
    setLiveFrameViewable("guide", ["m1", "m2"]);
    await advance(0);
    expect(grabs().slice(before)).toContain("m1");
    const call = mockLiveFrame.mock.calls.find(([config], index) => index >= before && (config as { channelId: string }).channelId === "m1");
    expect(call?.[0]).toMatchObject({ shownPts: undefined, count: LIVE_FRAME_COLD_COUNT });
  });

  it("drops a burst whose files the engine no longer holds and asks the channel again", async () => {
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(liveFrameReel("m1")).toBeDefined();
    const listener = jest.fn();
    subscribeLiveFrame("m1", listener);
    mockLiveFrame.mockResolvedValueOnce({ unchanged: true, missing: true });
    await advance(LIVE_FRAME_REFRESH_MS);
    expect(liveFrameReel("m1")).toBeUndefined();
    expect(liveFrameFor("m1")).toBeUndefined();
    expect(listener).toHaveBeenCalled();
    const before = grabs().length;
    await advance(LIVE_FRAME_SPACING_MS);
    expect(grabs().length).toBeGreaterThan(before);
    expect(liveFrameReel("m1")).toBeDefined();
  });

  it("tells a channel's subscribers about its frame and drops every frame on a clear", async () => {
    const listener = jest.fn();
    const unsubscribe = subscribeLiveFrame("m1", listener);
    setLiveFramesActive("guide", true);
    setLiveFrameViewable("guide", ["m1"]);
    await advance(0);
    expect(listener).toHaveBeenCalledTimes(1);
    clearLiveFrames();
    expect(liveFrameFor("m1")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
