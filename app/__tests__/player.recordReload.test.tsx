/** The transport bar record CTA: a write that lands keeps its flip even when the re-read fails, and a Stop on that stand-in reads first. */
import VideoPlayerScreen from "@/app/player";
import type { PlayerTvConfig } from "@/contexts/PlayerSessionContext";
import {
  cancelTimer,
  createTimer,
  fetchChannelRing,
  fetchChannelWindow,
  fetchLiveTvManagement,
  fetchMediaSegments,
  fetchNextEpisodeAutoPlay,
  fetchTimerDefaults,
  fetchTimers,
} from "@/services/jellyfinApi";
import { Alert } from "react-native";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("react-native", () => {
  const rn = jest.requireActual("react-native");
  Object.defineProperty(rn.Platform, "isTV", { configurable: true, value: true });
  return rn;
});
let mockParams: Record<string, string> = { videoId: "one", videoName: "First" };
const mockRouter = { replace: jest.fn(), setParams: jest.fn() };
const mockNavigation = { dispatch: jest.fn(), getState: () => ({ key: "root" }) };
jest.mock("expo-router", () => ({ useLocalSearchParams: () => mockParams, useRouter: () => mockRouter, useNavigation: () => mockNavigation }));
jest.mock("expo-linking", () => ({ addEventListener: jest.fn(() => ({ remove: jest.fn() })) }));
jest.mock("@/components/dismiss-pan", () => ({ DismissPan: () => null }));
jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null }));
jest.mock("@/components/player-loading-overlay", () => ({ PlayerLoadingOverlay: () => null }));
jest.mock("@/components/up-next-interstitial", () => ({ UpNextInterstitial: () => null }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/services/playbackProbe", () => ({ probeEmit: jest.fn() }));
jest.mock("@/services/itemArtwork", () => ({ posterUri: () => undefined, wantsPosterFrame: () => false }));
jest.mock("@/services/liveRing", () => ({ recenterLiveRing: jest.fn(), releaseLiveRing: jest.fn() }));
// PlaybackInfo confirms a non-HTTP tuner for these recordings.
jest.mock("@/services/jellyfin/providerOrigins", () => ({ ...jest.requireActual("@/services/jellyfin/providerOrigins"), recordingProvider: jest.fn(async () => null) }));
jest.mock("@/services/localRemux", () => ({ requestPosterFrame: jest.fn(), cancelPosterFrame: jest.fn() }));
jest.mock("@/services/syncPlayManager", () => ({ isJoined: () => false, requestNextItem: jest.fn() }));
jest.mock("@/services/libraryManager", () => ({ libraryManager: { getState: () => ({ videos: [] }) } }));
jest.mock("@/services/toast", () => ({ showToast: jest.fn() }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn() } }));
jest.mock("@/services/jellyfinApi", () => ({
  fetchMediaSegments: jest.fn(),
  fetchNextEpisodeAutoPlay: jest.fn(),
  fetchChannelRing: jest.fn(async () => []),
  fetchChannelWindow: jest.fn(async () => []),
  fetchVideoDetails: jest.fn(async () => null),
  setVideoFavorite: jest.fn(async () => {}),
  fetchLiveTvManagement: jest.fn(async () => false),
  fetchTimers: jest.fn(async () => []),
  fetchTimerDefaults: jest.fn(async () => ({})),
  createTimer: jest.fn(async () => {}),
  cancelTimer: jest.fn(async () => {}),
  fetchInProgressRecording: jest.fn(async () => null),
}));
const mockLoaders = { hideGlobalLoader: jest.fn(), showGlobalLoader: jest.fn() };
jest.mock("@/contexts/LoadingContext", () => ({ useLoadingActions: () => mockLoaders }));
const mockQueue = {
  queue: [] as { Id: string; Name: string }[],
  currentIndex: -1,
  hasNext: false,
  nextVideo: null,
  advanceToNext: jest.fn(),
  jumpTo: jest.fn(),
  clear: jest.fn(),
};
jest.mock("@/contexts/PlayQueueContext", () => ({ usePlayQueue: () => mockQueue }));
const mockSession = {
  requestSession: jest.fn(),
  switchLiveChannel: jest.fn(),
  releaseRoute: jest.fn(),
  stopSession: jest.fn(),
  signalRoutePresented: jest.fn(),
  setTvConfig: jest.fn(),
  setHandlers: jest.fn(),
  pause: jest.fn(),
  retry: jest.fn(),
  playbackState: { type: "PLAYING" },
  showLoadingOverlay: false,
  hasStream: true,
  sessionVideoId: "one",
  hostMode: "video",
};
jest.mock("@/contexts/PlayerSessionContext", () => ({ usePlayerSession: () => mockSession }));
const mockStatus = { running: [] as unknown[], active: [] as unknown[] };
const mockStatusListeners = new Set<() => void>();
jest.mock("@/services/recordingStatus", () => ({
  ...jest.requireActual("@/services/recordingStatus"),
  getRecordingStatus: () => mockStatus,
  subscribeRecordingStatus: (listener: () => void) => {
    mockStatusListeners.add(listener);
    return () => mockStatusListeners.delete(listener);
  },
}));
const publishStatus = (active: unknown[]) => {
  mockStatus.active = active;
  for (const listener of mockStatusListeners) listener();
};

const lastConfig = (): PlayerTvConfig => mockSession.setTvConfig.mock.calls.at(-1)![0];
const lastHandlers = () => mockSession.setHandlers.mock.calls.filter((c) => c[0]).at(-1)![0];
const recordButton = () => lastConfig().transportBarButtons?.find((b: { id: string }) => b.id === "record");

describe("transport bar record after a failed re-read", () => {
  let renderer: TestRenderer.ReactTestRenderer;
  beforeEach(() => {
    jest.clearAllMocks();
    // The record confirmation answers Record.
    jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons) => buttons?.find((button) => button.style !== "cancel")?.onPress?.());
    mockParams = { videoId: "ch1", videoName: "News", live: "1" };
    mockSession.sessionVideoId = "ch1";
    jest.mocked(fetchNextEpisodeAutoPlay).mockResolvedValue(true);
    jest.mocked(fetchMediaSegments).mockResolvedValue({ intro: null, outro: null, recaps: [], previews: [], commercials: [] });
    jest.mocked(fetchChannelRing).mockResolvedValue([{ Id: "ch1", Name: "News" }] as never);
    jest.mocked(fetchChannelWindow).mockResolvedValue([{ Id: "ch1", Name: "News" }] as never);
    jest.mocked(fetchLiveTvManagement).mockResolvedValue(true);
    jest.mocked(fetchTimers).mockResolvedValue([]);
  });
  afterEach(async () => {
    await act(async () => renderer?.unmount());
  });
  const press = async () => act(async () => lastHandlers().onTransportBarButtonSelected({ id: "record" }));

  it("offers no Record on a channel the server has not ingested, and a press writes no timer", async () => {
    jest.mocked(fetchChannelWindow).mockResolvedValue([{ Id: "ch1", Name: "News", playlistPending: true }] as never);
    await act(async () => {
      renderer = TestRenderer.create(<VideoPlayerScreen />);
    });
    expect(recordButton()).toBeUndefined();
    await press();
    expect(createTimer).not.toHaveBeenCalled();
  });

  it("keeps Stop when the timer was created but the re-read failed, and never cancels a timer without an id", async () => {
    await act(async () => {
      renderer = TestRenderer.create(<VideoPlayerScreen />);
    });
    expect(recordButton()).toMatchObject({ title: "liveTv.record" });
    jest.mocked(fetchTimers).mockRejectedValueOnce(new Error("offline"));
    await press();
    expect(createTimer).toHaveBeenCalledTimes(1);
    expect(recordButton()).toMatchObject({ title: "liveTv.stopRecording" });
    expect(jest.mocked(Alert.alert).mock.calls.map(([title]) => title)).toEqual(["liveTv.recordConfirm"]);
    // Stop on the stand-in reads the real timer first; the next press cancels it by its id.
    const now = Date.now();
    jest
      .mocked(fetchTimers)
      .mockResolvedValue([{ Id: "t1", ChannelId: "ch1", Status: "InProgress", StartDate: new Date(now - 60_000).toISOString(), EndDate: new Date(now + 3_600_000).toISOString() }] as never);
    await press();
    expect(cancelTimer).not.toHaveBeenCalled();
    await press();
    expect(cancelTimer).toHaveBeenCalledWith("t1", undefined, true);
  });

  it("follows a timer stopped or made again elsewhere, so Stop always cancels the timer recording now", async () => {
    const now = Date.now();
    const timer = (id: string) => ({ Id: id, ChannelId: "ch1", Status: "InProgress", StartDate: new Date(now - 60_000).toISOString(), EndDate: new Date(now + 3_600_000).toISOString() });
    jest.mocked(fetchTimers).mockResolvedValue([timer("t1")] as never);
    await act(async () => {
      renderer = TestRenderer.create(<VideoPlayerScreen />);
    });
    expect(recordButton()).toMatchObject({ title: "liveTv.stopRecording" });
    await act(async () => publishStatus([]));
    expect(recordButton()).toMatchObject({ title: "liveTv.record" });
    await act(async () => publishStatus([timer("t2")]));
    expect(recordButton()).toMatchObject({ title: "liveTv.stopRecording" });
    jest.mocked(fetchTimers).mockResolvedValue([]);
    await press();
    expect(cancelTimer).toHaveBeenCalledWith("t2", undefined, true);
  });
});

describe("transport bar record across a programme boundary", () => {
  let renderer: TestRenderer.ReactTestRenderer;
  const airing = (id: string, startMs: number, endMs: number) => ({ Id: id, StartDate: new Date(startMs).toISOString(), EndDate: new Date(endMs).toISOString() });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockParams = { videoId: "ch1", videoName: "News", live: "1" };
    mockSession.sessionVideoId = "ch1";
    jest.mocked(fetchNextEpisodeAutoPlay).mockResolvedValue(true);
    jest.mocked(fetchMediaSegments).mockResolvedValue({ intro: null, outro: null, recaps: [], previews: [], commercials: [] });
    jest.mocked(fetchLiveTvManagement).mockResolvedValue(true);
    jest.mocked(fetchTimers).mockResolvedValue([]);
  });
  afterEach(async () => {
    await act(async () => renderer?.unmount());
    jest.useRealTimers();
  });

  it("records the programme on air now, not the one airing when the player opened", async () => {
    const now = Date.now();
    jest.mocked(fetchChannelRing).mockResolvedValue([{ Id: "ch1", Name: "News" }] as never);
    jest.mocked(fetchChannelWindow).mockResolvedValue([{ Id: "ch1", Name: "News", CurrentProgram: airing("p1", now - 60_000, now + 60_000) }] as never);
    await act(async () => {
      renderer = TestRenderer.create(<VideoPlayerScreen />);
    });
    const reads = jest.mocked(fetchChannelWindow).mock.calls.length;
    jest.mocked(fetchChannelWindow).mockResolvedValue([{ Id: "ch1", Name: "News", CurrentProgram: airing("p2", now + 60_000, now + 1_800_000) }] as never);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(70_000);
    });
    // The airing ended: the window is read again, never the whole lineup.
    expect(fetchChannelWindow).toHaveBeenCalledTimes(reads + 1);
    expect(fetchChannelRing).toHaveBeenCalledTimes(1);
    await act(async () => lastHandlers().onTransportBarButtonSelected({ id: "record" }));
    expect(fetchTimerDefaults).toHaveBeenCalledWith("p2");
  });
});
