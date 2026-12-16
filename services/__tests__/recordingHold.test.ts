/** recordingHold: the engine learns which providers a recording reads, a minute's warning comes first, and a new recording counts once its file holds video. */
import type { JellyfinTimer } from "@/types/jellyfin";

jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/services/toast", () => ({ showToast: jest.fn() }));
jest.mock("@/services/jellyfinApi", () => ({
  cancelTimer: jest.fn(async () => undefined),
  createTimer: jest.fn(async () => undefined),
  deleteItem: jest.fn(async () => undefined),
  deleteRecording: jest.fn(async () => undefined),
  fetchInProgressRecording: jest.fn(async () => null),
  fetchTimerDefaults: jest.fn(async (programId?: string) => ({ ProgramId: programId, PrePaddingSeconds: 0 })),
  fetchTimers: jest.fn(async () => []),
  readRecordingStart: jest.fn(async () => new Uint8Array(0)),
}));
const mockStatus: { running: JellyfinTimer[]; active: JellyfinTimer[] } = { running: [], active: [] };
jest.mock("@/services/recordingStatus", () => {
  const actual = jest.requireActual("@/services/recordingStatus");
  return {
    recordingWindow: actual.recordingWindow,
    getRecordingStatus: () => mockStatus,
    subscribeRecordingStatus: jest.fn(() => () => {}),
    refreshRecordingStatus: jest.fn(async () => undefined),
  };
});
jest.mock("@/services/jellyfin/session", () => ({ getCachedConfig: jest.fn(() => ({ server: "", apiKey: "", userId: "", deviceId: "" })) }));
jest.mock("@/services/refusedRecordings", () => ({ hideRefusedRecording: jest.fn() }));
// Mirrors the engine: a successful call updates the held set and returns it; a simulated failure resolves without
// touching the set (the real setOriginRecording swallows engine errors and resolves, never rejecting).
const mockHeld = new Set<string>();
jest.mock("@keiver/tomo-engine", () => ({
  learnOriginConnectionBudget: jest.fn(async () => true),
  setOriginRecording: jest.fn(async (originKey: string, active: boolean) => {
    if (active) mockHeld.add(originKey);
    else mockHeld.delete(originKey);
    return active;
  }),
  originConnections: jest.fn(async () => ({ budget: 1, active: 0, held: false })),
  originConnectionLimit: jest.fn(() => 1),
  originHeld: jest.fn((originKey: string) => mockHeld.has(originKey)),
}));
jest.mock("@keiver/tomo-live", () => ({
  playlistChannelById: (id: string) =>
    ({
      "ch-a": { originKey: "a.example", streamUrl: "http://a.example/live/u/p/1", headers: {} },
      "ch-a2": { originKey: "a.example", streamUrl: "http://a.example/live/u/p/2", headers: {} },
      "ch-b": { originKey: "b.example", streamUrl: "http://b.example/live/u/p/3", headers: {} },
    })[id] ?? null,
  subscribePlaylistChannels: jest.fn(() => () => {}),
  providerStreamsInUse: jest.fn(async () => null),
}));

import { cancelTimer, createTimer, deleteItem, deleteRecording, fetchInProgressRecording, fetchTimers, readRecordingStart } from "@/services/jellyfinApi";
import {
  ADMIT_WAIT_MS,
  AnotherRecordingError,
  adjacentPlayableChannelId,
  admitOnOneConnection,
  admitUntilPlaying,
  cancelRecording,
  checkNewRecording,
  heldRecording,
  isAdmitting,
  nextHoldEdge,
  recordingChecking,
  recordingOrigins,
  recordingWhenReady,
  recordingToReplace,
  reserveForRecording,
  resetRecordingHoldsForTests,
  stopRecording,
  stopRecordingAndPlay,
  stopRecordingCheck,
  syncRecordingHolds,
} from "@/services/recordingHold";
import { refreshRecordingStatus } from "@/services/recordingStatus";
import { hideRefusedRecording } from "@/services/refusedRecordings";
import { showToast } from "@/services/toast";
import { learnOriginConnectionBudget, originConnectionLimit, originConnections, setOriginRecording } from "@keiver/tomo-engine";
import { providerStreamsInUse } from "@keiver/tomo-live";

const NOW = Date.parse("2026-10-22T20:00:00Z");
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const timer = (id: string, channelId: string, startOffset: number, endOffset: number, status = "New", programId?: string): JellyfinTimer =>
  ({ Id: id, ChannelId: channelId, ChannelName: `Channel ${channelId}`, Name: id, StartDate: at(startOffset), EndDate: at(endOffset), Status: status, ProgramId: programId }) as JellyfinTimer;
const VIDEO = new Uint8Array([0x47, 0x40, 0x00]);
const REFUSAL = new TextEncoder().encode('{"error": "Stream limit exceeded"}');
const EMPTY = new Uint8Array(0);

/** A single server timer can stay empty for several reads before video arrives. */
function serveRecording(live: JellyfinTimer, reads: Uint8Array[]): void {
  const cancelled = new Set<string>();
  (fetchTimers as jest.Mock).mockImplementation(async () => {
    return [{ ...live, Status: cancelled.has(live.Id) ? "Cancelled" : "InProgress" }];
  });
  (fetchInProgressRecording as jest.Mock).mockImplementation(async (timerId: string) => (cancelled.has(timerId) ? null : { Id: `rec-${timerId}`, ChannelId: "ch-a" }));
  (cancelTimer as jest.Mock).mockImplementation(async (timerId: string) => {
    cancelled.add(timerId);
  });
  (readRecordingStart as jest.Mock).mockReset();
  for (const read of reads) (readRecordingStart as jest.Mock).mockResolvedValueOnce(read);
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.clearAllMocks();
  jest
    .mocked(originConnections)
    .mockReset()
    .mockImplementation(async (key) => ({ budget: 1, active: 0, held: mockHeld.has(key) }));
  (originConnectionLimit as jest.Mock).mockReset().mockReturnValue(1);
  (fetchInProgressRecording as jest.Mock).mockReset().mockResolvedValue(null);
  (fetchTimers as jest.Mock).mockReset().mockResolvedValue([]);
  (providerStreamsInUse as jest.Mock).mockReset().mockResolvedValue(null);
  (cancelTimer as jest.Mock).mockReset().mockResolvedValue(undefined);
  (createTimer as jest.Mock).mockReset().mockResolvedValue(undefined);
  mockHeld.clear();
  resetRecordingHoldsForTests();
  mockStatus.running = [];
  mockStatus.active = [];
});
afterEach(() => {
  resetRecordingHoldsForTests();
  jest.useRealTimers();
});

describe("recordingOrigins", () => {
  it("holds a recording's provider while it runs or inside its padded span, never before it starts", () => {
    expect(recordingOrigins([timer("t", "ch-a", 0, 60_000, "InProgress")], NOW)).toEqual(new Set(["a.example"]));
    expect(recordingOrigins([timer("t", "ch-a", -1_000, 60_000)], NOW)).toEqual(new Set(["a.example"]));
    expect(recordingOrigins([timer("t", "ch-a", 1_000, 60_000)], NOW)).toEqual(new Set());
    expect(recordingOrigins([timer("t", "ch-x", 0, 60_000, "InProgress")], NOW)).toEqual(new Set());
    expect(recordingOrigins([timer("t", "ch-a", 0, 60_000, "Cancelled")], NOW)).toEqual(new Set());
  });
});

describe("nextHoldEdge", () => {
  it("is the nearest of the warning, the start and the end", () => {
    expect(nextHoldEdge([timer("t", "ch-a", 120_000, 300_000)], NOW)).toBe(NOW + 60_000);
    expect(nextHoldEdge([timer("t", "ch-a", 30_000, 300_000)], NOW)).toBe(NOW + 30_000);
    expect(nextHoldEdge([], NOW)).toBeNull();
  });
});

describe("syncRecordingHolds", () => {
  it("tells the engine once when a recording starts and once when it ends", async () => {
    const running = timer("t", "ch-a", -1_000, 60_000, "InProgress");
    mockStatus.running = [running];
    mockStatus.active = [running];
    syncRecordingHolds(NOW);
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenCalledTimes(1);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", true);
    mockStatus.running = [];
    mockStatus.active = [];
    syncRecordingHolds(NOW + 1_000);
    expect(setOriginRecording).toHaveBeenLastCalledWith("a.example", false);
  });

  it("retries the clear on the next sync when the engine does not apply it, holding the provider meanwhile", async () => {
    const running = timer("t", "ch-a", -1_000, 60_000, "InProgress");
    mockStatus.running = [running];
    mockStatus.active = [running];
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", true);
    mockStatus.running = [];
    mockStatus.active = [];
    // The engine resolves but leaves the origin held (the real failure mode): the clear did not take.
    (setOriginRecording as jest.Mock).mockImplementationOnce(async () => true);
    syncRecordingHolds(NOW + 1_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenLastCalledWith("a.example", false);
    (setOriginRecording as jest.Mock).mockClear();
    syncRecordingHolds(NOW + 2_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", false);
    expect(mockHeld.has("a.example")).toBe(false);
  });

  it("retries the hold on the next sync when the engine does not apply it", async () => {
    const running = timer("t", "ch-a", -1_000, 60_000, "InProgress");
    mockStatus.running = [running];
    mockStatus.active = [running];
    // The engine resolves but does not hold the origin: the hold did not take.
    (setOriginRecording as jest.Mock).mockImplementationOnce(async () => false);
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockHeld.has("a.example")).toBe(false);
    (setOriginRecording as jest.Mock).mockClear();
    syncRecordingHolds(NOW + 1_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", true);
    expect(mockHeld.has("a.example")).toBe(true);
  });

  it("warns once a minute ahead of a recording on a one-connection provider, and not on another", async () => {
    mockStatus.active = [timer("soon", "ch-a", 50_000, 300_000)];
    syncRecordingHolds(NOW);
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ title: "player.limitedConnections", message: "liveTv.recordingSoon" });
    (originConnectionLimit as jest.Mock).mockReturnValue(null);
    (originConnections as jest.Mock).mockResolvedValue({ budget: 2, active: 0, held: false });
    mockStatus.active = [timer("other", "ch-b", 50_000, 300_000)];
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "prog-1"])("keeps the scheduled timer through empty startup reads (%s)", async (programId) => {
    const starting = timer("t", "ch-a", -500, 60_000, "New", programId);
    mockStatus.active = [starting];
    (originConnections as jest.Mock).mockResolvedValueOnce({ budget: 1, active: 1, held: false });
    serveRecording(starting, [EMPTY, EMPTY, VIDEO]);
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(readRecordingStart).toHaveBeenCalledTimes(3);
    expect(cancelTimer).not.toHaveBeenCalled();
    expect(createTimer).not.toHaveBeenCalled();
    expect(recordingChecking("ch-a")).toBe(false);
  });

  it("leaves a scheduled recording alone when this device was not reading its provider", async () => {
    mockStatus.active = [timer("t", "ch-a", -500, 60_000)];
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(fetchInProgressRecording).not.toHaveBeenCalled();
  });
});

describe("checkNewRecording", () => {
  it("waits for the original recording without cancelling, deleting or replacing it", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), [EMPTY, EMPTY, VIDEO]);
    const checked = checkNewRecording("ch-a");
    await jest.advanceTimersByTimeAsync(2_000);
    await checked;
    expect(readRecordingStart).toHaveBeenCalledTimes(3);
    expect(cancelTimer).not.toHaveBeenCalled();
    expect(deleteItem).not.toHaveBeenCalled();
    expect(createTimer).not.toHaveBeenCalled();
  });

  it("leaves a stalled writer alone after the startup check times out", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), []);
    (readRecordingStart as jest.Mock).mockResolvedValue(EMPTY);
    const checked = checkNewRecording("ch-a");
    await jest.advanceTimersByTimeAsync(30_000);
    await checked;
    expect(recordingChecking("ch-a")).toBe(false);
    expect(cancelTimer).not.toHaveBeenCalled();
    expect(createTimer).not.toHaveBeenCalled();
  });

  it("keeps the provider held while the recording is checked", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), []);
    (fetchInProgressRecording as jest.Mock).mockResolvedValue(null);
    void checkNewRecording("ch-a");
    await jest.advanceTimersByTimeAsync(0);
    expect(recordingChecking("ch-a")).toBe(true);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", true);
    syncRecordingHolds(NOW);
    expect(setOriginRecording).not.toHaveBeenCalledWith("a.example", false);
  });

  it("honors a stop on another device after the first empty read", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), [EMPTY]);
    const checked = checkNewRecording("ch-a");
    await jest.advanceTimersByTimeAsync(500);
    expect(recordingChecking("ch-a")).toBe(true);
    expect(readRecordingStart).toHaveBeenCalledTimes(1);
    (fetchTimers as jest.Mock).mockResolvedValue([]);
    await jest.advanceTimersByTimeAsync(500);
    expect(cancelTimer).not.toHaveBeenCalled();
    await checked;
    expect(recordingChecking("ch-a")).toBe(false);
    expect(createTimer).not.toHaveBeenCalled();
    expect(setOriginRecording).toHaveBeenLastCalledWith("a.example", false);
  });

  it("ends without making the recording again once it is stopped on purpose", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), [EMPTY, REFUSAL]);
    (fetchInProgressRecording as jest.Mock).mockResolvedValue(null);
    const checked = checkNewRecording("ch-a");
    await jest.advanceTimersByTimeAsync(500);
    stopRecordingCheck("ch-a2");
    await jest.advanceTimersByTimeAsync(1000);
    await checked;
    expect(recordingChecking("ch-a")).toBe(false);
    expect(createTimer).not.toHaveBeenCalled();
  });
});

describe("the recording being checked", () => {
  it("is the held recording while the shared reading has no timer for it, and plays once its check found video", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), [VIDEO]);
    (readRecordingStart as jest.Mock).mockReset();
    let readVideo: (bytes: Uint8Array) => void = () => {};
    (readRecordingStart as jest.Mock).mockImplementation(() => new Promise<Uint8Array>((resolve) => (readVideo = resolve)));
    const checked = checkNewRecording("ch-a");
    await jest.advanceTimersByTimeAsync(0);
    expect(heldRecording("ch-a2")?.Id).toBe("t1");
    let ready: { Id: string } | null | undefined;
    void recordingWhenReady("ch-a").then((item) => (ready = item));
    await jest.advanceTimersByTimeAsync(0);
    expect(ready).toBeUndefined();
    mockStatus.active = [timer("t1", "ch-a", 0, 60_000, "InProgress")];
    readVideo(VIDEO);
    await checked;
    await jest.advanceTimersByTimeAsync(0);
    expect(ready).toMatchObject({ Id: "rec-t1" });
  });
});

describe("heldRecording", () => {
  it("is the timer recording on any channel of the same provider now, never a later one", () => {
    mockStatus.active = [timer("later", "ch-a", 3_600_000, 7_200_000), timer("now", "ch-a2", -1_000, 60_000, "InProgress")];
    expect(heldRecording("ch-a")?.Id).toBe("now");
    expect(heldRecording("ch-b")).toBeNull();
  });

  it("is read again from the status and check a hook passes, so a cached result follows them", () => {
    const empty = { running: [], active: [] };
    expect(heldRecording("ch-a", empty, 0)).toBeNull();
    expect(heldRecording("ch-a", { running: [], active: [timer("now", "ch-a", -1_000, 60_000, "InProgress")] }, 1)?.Id).toBe("now");
  });
});

describe("adjacentPlayableChannelId", () => {
  const ring = [{ Id: "ch-b" }, { Id: "ch-a" }, { Id: "ch-a2" }, { Id: "ch-c" }];
  const heldA = (id: string) => id === "ch-a" || id === "ch-a2";

  it("passes over channels whose provider a recording holds", () => {
    expect(adjacentPlayableChannelId(ring, "ch-b", 1, heldA)).toBe("ch-c");
    expect(adjacentPlayableChannelId(ring, "ch-c", -1, heldA)).toBe("ch-b");
  });

  it("is null when every other channel is held", () => {
    expect(adjacentPlayableChannelId([{ Id: "ch-b" }, { Id: "ch-a" }], "ch-b", 1, heldA)).toBeNull();
  });
});

describe("waiting for the provider to free its stream", () => {
  it("starts a recording only once the provider counts a stream free, so the recorder never opens into its refusal", async () => {
    (providerStreamsInUse as jest.Mock).mockResolvedValueOnce({ active: 1, max: 1 }).mockResolvedValueOnce({ active: 1, max: 1 }).mockResolvedValue({ active: 0, max: 1 });
    let done = false;
    void reserveForRecording("ch-a").then(() => (done = true));
    await jest.advanceTimersByTimeAsync(250);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(500);
    expect(done).toBe(true);
    expect(providerStreamsInUse).toHaveBeenCalledWith("http://a.example/live/u/p/1", {});
  });

  it("never starts while the provider counts every stream, and keeps holding the provider past two minutes", async () => {
    (providerStreamsInUse as jest.Mock).mockResolvedValue({ active: 1, max: 1 });
    let reservation: Awaited<ReturnType<typeof reserveForRecording>> | undefined;
    void reserveForRecording("ch-a").then((result) => (reservation = result));
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(reservation).toBeUndefined();
    expect(setOriginRecording).not.toHaveBeenCalledWith("a.example", false);
    (providerStreamsInUse as jest.Mock).mockResolvedValue({ active: 0, max: 1 });
    await jest.advanceTimersByTimeAsync(500);
    expect(reservation?.free).toBe(true);
  });

  it("keeps waiting through a failed account read once the provider has answered", async () => {
    (originConnectionLimit as jest.Mock).mockReturnValue(null);
    jest.mocked(originConnections).mockImplementation(async (key) => ({ budget: null, active: 0, held: mockHeld.has(key) }));
    (providerStreamsInUse as jest.Mock).mockResolvedValueOnce({ active: 1, max: 1 }).mockResolvedValueOnce(null).mockResolvedValueOnce({ active: 1, max: 1 }).mockResolvedValue({ active: 0, max: 1 });
    let reservation: Awaited<ReturnType<typeof reserveForRecording>> | undefined;
    void reserveForRecording("ch-a").then((result) => (reservation = result));
    await jest.advanceTimersByTimeAsync(400);
    expect(reservation).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(reservation?.free).toBe(true);
  });

  it("keeps waiting through a failed account read at a set limit of 1 once the provider has answered in the same wait", async () => {
    (providerStreamsInUse as jest.Mock).mockResolvedValueOnce({ active: 1, max: 1 }).mockResolvedValueOnce(null).mockResolvedValueOnce({ active: 1, max: 1 }).mockResolvedValue({ active: 0, max: 1 });
    let reservation: Awaited<ReturnType<typeof reserveForRecording>> | undefined;
    void reserveForRecording("ch-a").then((result) => (reservation = result));
    await jest.advanceTimersByTimeAsync(600);
    expect(reservation).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(reservation?.free).toBe(true);
  });

  it("starts at once when the account read fails and the provider has never answered", async () => {
    expect((await reserveForRecording("ch-a"))?.free).toBe(true);
    expect(providerStreamsInUse).toHaveBeenCalledTimes(1);
  });

  it("gives up without a timer when the viewer cancels or the span ends, and lets the provider go", async () => {
    (providerStreamsInUse as jest.Mock).mockResolvedValue({ active: 1, max: 1 });
    const cancel = new AbortController();
    const cancelled = reserveForRecording("ch-a", { signal: cancel.signal });
    await jest.advanceTimersByTimeAsync(1_000);
    cancel.abort();
    await jest.advanceTimersByTimeAsync(500);
    expect((await cancelled)?.free).toBe(false);
    expect(setOriginRecording).toHaveBeenLastCalledWith("a.example", false);
    const ended = reserveForRecording("ch-a", { endMs: Date.now() + 2_000 });
    await jest.advanceTimersByTimeAsync(3_000);
    expect((await ended)?.free).toBe(false);
  });
});

describe("a provider's own limit", () => {
  beforeEach(() => {
    (originConnectionLimit as jest.Mock).mockReturnValue(null);
    jest.mocked(originConnections).mockImplementation(async (key) => ({ budget: null, active: 0, held: mockHeld.has(key) }));
  });

  it("is read from its account once, and a limit of 1 is handed to the engine as learned", async () => {
    (providerStreamsInUse as jest.Mock).mockResolvedValue({ active: 0, max: 1 });
    expect((await reserveForRecording("ch-a"))?.free).toBe(true);
    expect((await reserveForRecording("ch-a2"))?.free).toBe(true);
    expect(learnOriginConnectionBudget).toHaveBeenCalledWith("a.example", 1);
    expect(providerStreamsInUse).toHaveBeenCalledTimes(3);
  });

  it("leaves a provider allowing more than one, or without an account, alone", async () => {
    (providerStreamsInUse as jest.Mock).mockResolvedValue({ active: 0, max: 2 });
    expect(await reserveForRecording("ch-a")).toBeNull();
    (providerStreamsInUse as jest.Mock).mockResolvedValue(null);
    expect(await reserveForRecording("ch-b")).toBeNull();
    expect(learnOriginConnectionBudget).not.toHaveBeenCalled();
    expect(setOriginRecording).not.toHaveBeenCalled();
  });
});

describe("a refused recording", () => {
  it("hides a stopped refusal when the account cannot delete files", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), [REFUSAL]);
    (deleteItem as jest.Mock).mockRejectedValueOnce(new Error("Failed to delete item: 401"));
    await cancelRecording("t1");
    await jest.advanceTimersByTimeAsync(500);
    expect(hideRefusedRecording).toHaveBeenCalledWith("rec-t1");
    expect(deleteRecording).toHaveBeenCalledWith("rec-t1");
  });

  it("is cleared once the viewer stops it, and a stopped recording that holds video is kept", async () => {
    serveRecording(timer("t1", "ch-a", 0, 60_000, "InProgress"), [REFUSAL]);
    await cancelRecording("t1");
    await jest.advanceTimersByTimeAsync(500);
    expect(cancelTimer).toHaveBeenCalledWith("t1", "rec-t1");
    expect(deleteItem).toHaveBeenCalledWith("rec-t1");
    (deleteItem as jest.Mock).mockClear();
    serveRecording(timer("t2", "ch-a", 0, 60_000, "InProgress"), [VIDEO]);
    await cancelRecording("t2");
    await jest.advanceTimersByTimeAsync(500);
    expect(deleteItem).not.toHaveBeenCalled();
  });
});

describe("a scheduled recording on a one-connection provider this device reads", () => {
  it("is let go at its warning a minute ahead, then checked for the stream once it starts", async () => {
    const soon = timer("t", "ch-a", 50_000, 300_000);
    mockStatus.active = [soon];
    (originConnections as jest.Mock).mockResolvedValue({ budget: 1, active: 1, held: false });
    syncRecordingHolds(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", true);
    serveRecording({ ...soon, Status: "InProgress" }, [VIDEO]);
    (originConnections as jest.Mock).mockResolvedValue({ budget: 1, active: 0, held: true });
    await jest.advanceTimersByTimeAsync(51_000);
    expect(readRecordingStart).toHaveBeenCalledWith("rec-t");
  });
});

describe("reserveForRecording", () => {
  it.each(["hold", "count"])("requires the engine to confirm the %s before allowing the timer write and permits a retry", async (failure) => {
    if (failure === "hold") jest.mocked(setOriginRecording).mockResolvedValueOnce(false);
    else jest.mocked(originConnections).mockResolvedValueOnce(null);
    await expect(reserveForRecording("ch-a")).rejects.toThrow("Could not confirm the recording hold");
    expect(providerStreamsInUse).not.toHaveBeenCalled();
    expect(mockHeld.has("a.example")).toBe(false);
    const retry = await reserveForRecording("ch-a");
    expect(retry?.free).toBe(true);
    retry?.release();
  });

  it("refuses at once when another recording holds the provider, and when one starts during the wait", async () => {
    const other = timer("other", "ch-a2", -1_000, 3_600_000, "InProgress");
    Object.assign(mockStatus, { running: [other], active: [other] });
    await expect(reserveForRecording("ch-a")).rejects.toBeInstanceOf(AnotherRecordingError);
    expect(setOriginRecording).not.toHaveBeenCalled();
    Object.assign(mockStatus, { running: [], active: [] });
    jest.mocked(providerStreamsInUse).mockResolvedValue({ active: 1, max: 1 });
    const refused = expect(reserveForRecording("ch-a")).rejects.toBeInstanceOf(AnotherRecordingError);
    await jest.advanceTimersByTimeAsync(500);
    Object.assign(mockStatus, { running: [other], active: [other] });
    await jest.advanceTimersByTimeAsync(250);
    await refused;
    Object.assign(mockStatus, { running: [], active: [] });
    jest.mocked(providerStreamsInUse).mockReset().mockResolvedValue(null);
  });

  it("takes the provider at once after the recording on it is stopped, while the engine is still clearing the old hold", async () => {
    const old = timer("old", "ch-a2", -1_000, 3_600_000, "InProgress");
    Object.assign(mockStatus, { running: [old], active: [old] });
    syncRecordingHolds();
    await jest.advanceTimersByTimeAsync(0);
    expect((await recordingToReplace("ch-a"))?.Id).toBe("old");
    jest.mocked(setOriginRecording).mockImplementationOnce(async (key) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      mockHeld.delete(key);
      return false;
    });
    jest.mocked(refreshRecordingStatus).mockImplementationOnce(async () => void Object.assign(mockStatus, { running: [], active: [] }));
    const reserved = stopRecording(old, "ch-a").then(() => reserveForRecording("ch-a"));
    await jest.advanceTimersByTimeAsync(100);
    const slot = await reserved;
    expect(cancelTimer).toHaveBeenCalledWith("old", undefined, true);
    expect(slot?.free).toBe(true);
    slot?.release();
  });

  it("marks the provider recording and resolves once this device's reads close, with no further wait", async () => {
    (originConnections as jest.Mock).mockResolvedValueOnce({ budget: 1, active: 1, held: true }).mockResolvedValueOnce({ budget: 1, active: 1, held: true });
    let done = false;
    const reserved = reserveForRecording("ch-a").then((reservation) => {
      done = true;
      return reservation;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(setOriginRecording).toHaveBeenCalledWith("a.example", true);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(500);
    expect(done).toBe(true);
    (await reserved)?.release();
    expect(setOriginRecording).toHaveBeenLastCalledWith("a.example", false);
  });

  it("does nothing for a provider with more than one connection", async () => {
    (originConnectionLimit as jest.Mock).mockReturnValue(2);
    (originConnections as jest.Mock).mockResolvedValue({ budget: 2, active: 1, held: false });
    expect(await reserveForRecording("ch-a")).toBeNull();
    expect(setOriginRecording).not.toHaveBeenCalled();
  });
});

describe("admitOnOneConnection", () => {
  it("opens a channel again on every refusal only when its provider is at one connection", async () => {
    await admitOnOneConnection("ch-a");
    expect(isAdmitting("ch-a")).toBe(true);
    resetRecordingHoldsForTests();
    (originConnectionLimit as jest.Mock).mockReturnValue(null);
    (originConnections as jest.Mock).mockResolvedValue({ budget: 2, active: 0, held: false });
    await admitOnOneConnection("ch-b");
    expect(isAdmitting("ch-b")).toBe(false);
  });

  it("stops opening a refused channel again 20 s after its first admit, however often its open admits it again", async () => {
    const start = 1_000_000;
    admitUntilPlaying("ch-a", start);
    admitUntilPlaying("ch-a", start + 15_000);
    expect(isAdmitting("ch-a", start + ADMIT_WAIT_MS - 1)).toBe(true);
    expect(isAdmitting("ch-a", start + ADMIT_WAIT_MS)).toBe(false);
    admitUntilPlaying(null);
    admitUntilPlaying("ch-a", start + ADMIT_WAIT_MS);
    expect(isAdmitting("ch-a", start + ADMIT_WAIT_MS + 1)).toBe(true);
  });

  it("answers a provider a recording holds from the same read and admits nothing", async () => {
    (originConnections as jest.Mock).mockClear().mockResolvedValue({ budget: 1, active: 1, held: true });
    expect(await admitOnOneConnection("ch-a")).toBe(true);
    expect(isAdmitting("ch-a")).toBe(false);
    expect(originConnections).toHaveBeenCalledTimes(1);
  });
});

describe("stopRecordingAndPlay", () => {
  it("cancels the timer, resolves once the provider is free, and opens the channel again on every refusal until it plays", async () => {
    (originConnections as jest.Mock).mockResolvedValueOnce({ budget: 1, active: 0, held: true }).mockResolvedValue({ budget: 1, active: 0, held: false });
    let done = false;
    const stopping = stopRecordingAndPlay(timer("t", "ch-a", -1_000, 60_000, "InProgress"), "ch-a2").then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(cancelTimer).toHaveBeenCalledWith("t", undefined, true);
    await jest.advanceTimersByTimeAsync(300);
    await stopping;
    expect(done).toBe(true);
    expect(isAdmitting("ch-a2")).toBe(true);
  });
});
