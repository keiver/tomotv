/** liveTiles - multiview's live sessions: who opens, in what order, at what priority, and what drops back to a clip. */

const mockFailures = new Map<string, (failure: { token: string; message: string }) => void>();
const mockOpening = new Set<string>();
const mockStages = new Map<string, (event: { stage: string }) => void>();
const mockSegments = new Map<string, () => void>();
const mockStopped: string[] = [];
const mockPriorities: [string, string][] = [];
const mockProgress = jest.fn();
const mockConnections = jest.fn();
const mockLimits = new Map<string, number>();
const mockHolds: boolean[] = [];
const mockBudgetListeners = new Set<() => void>();
let mockAppListeners: Record<string, (state?: string) => void> = {};

jest.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: (event: string, listener: (state?: string) => void) => (mockAppListeners[event] = listener) },
  Platform: { OS: "ios", isTV: true, select: (spec: { ios?: unknown; default?: unknown }) => spec.ios ?? spec.default },
  NativeModules: {},
  NativeEventEmitter: class {
    addListener() {
      return { remove: () => {} };
    }
  },
}));
jest.mock("@keiver/tomo-engine", () => ({
  ...jest.requireActual("@keiver/tomo-engine"),
  engineLog: () => ({ info: jest.fn(), debug: jest.fn(), warn: jest.fn() }),
  originHeld: () => false,
  engineProgress: (token: string) => mockProgress(token),
  nativeEmits: (event: string) => event === "onEngineStage" || event === "onEngineFailed",
  subscribeEngineStage: (token: string, listener: (event: { stage: string }) => void) => {
    mockStages.set(token, listener);
    if (!mockOpening.has(token)) listener({ stage: "first_segment" });
    return () => mockStages.delete(token);
  },
  subscribeEngineThroughput: (token: string, listener: () => void) => {
    mockSegments.set(token, listener);
    return () => mockSegments.delete(token);
  },
  originConnections: (key: string) => mockConnections(key),
  localRemuxToken: (url: string) => /^http:\/\/127\.0\.0\.1\/([^/]+)\//.exec(url)?.[1] ?? null,
  stopLocalRemux: async (token: string) => {
    mockStopped.push(token);
  },
  setLiveWindow: async () => {},
  setLiveSessionPriority: async (token: string, priority: string) => {
    mockPriorities.push([token, priority]);
  },
  originConnectionLimit: (key: string | undefined) => (key ? (mockLimits.get(key) ?? null) : null),
  subscribeOriginConnectionBudget: (listener: () => void) => {
    mockBudgetListeners.add(listener);
    return () => mockBudgetListeners.delete(listener);
  },
  subscribeEngineFailure: (token: string, listener: (failure: { token: string; message: string }) => void) => {
    mockFailures.set(token, listener);
    return () => mockFailures.delete(token);
  },
}));
jest.mock("../src/liveFrames", () => ({
  setMultiviewFrameHold: (held: boolean) => mockHolds.push(held),
}));
// "pl-" channels come from a playlist, whose provider is known without opening them.
jest.mock("../src/playlistChannels", () => ({
  ...jest.requireActual("../src/playlistChannels"),
  playlistChannelById: (id: string) => (id.startsWith("pl-") ? { id, originKey: "one.example" } : null),
}));

import { LiveProviderFullError } from "@keiver/tomo-engine";
import { configureLive, liveChannels } from "../src/config";
import { clearTunerChannels, noteTunerChannel } from "../src/channelOrigin";
import {
  LIVE_TILE_HANDOFF_GRACE_MS,
  LIVE_TILE_MAIN_RETRY_MS,
  LIVE_TILE_OPEN_SPACING_MS,
  liveTileFailed,
  liveTileOff,
  liveTileOpening,
  liveTileUnavailable,
  liveTileUrl,
  noteLiveTileFailed,
  noteLiveTilePlaying,
  retainLiveTile,
  setLiveTiles,
  takeLiveTile,
} from "../src/liveTiles";
import { MULTIVIEW_PLAYBACK_OWNER, setPlaybackHold } from "../src/playbackHold";

type Item = { Id: string; LiveStreamId?: string; origin?: string };
const resolvedWithout: string[] = [];
const openedOnServer: string[] = [];
const closed: string[] = [];
const started: [string, string | undefined][] = [];
let startFailure: ((id: string) => Error | null) | null = null;
let serverOnly = new Set<string>();

configureLive<Item>({
  channels: {
    // Resolved as the player resolves: read at its origin, else opened on the server ("srv" channels).
    resolve: async (id, { allowOpen }) => {
      if (id === "restricted" && !allowOpen?.("one.example")) throw new Error("not admitted");
      openedOnServer.push(id);
      return id.startsWith("srv") ? { Id: id, LiveStreamId: `ls-${id}` } : { Id: id, origin: id.startsWith("one") ? "one.example" : "many.example" };
    },
    resolveWithoutOpen: async (id) => {
      resolvedWithout.push(id);
      return serverOnly.has(id) ? null : { Id: id, origin: id.startsWith("one") ? "one.example" : "many.example" };
    },
    resolveOrigin: async () => null,
    open: async (id) => ({ Id: id }),
    close: async (item) => {
      closed.push(item.LiveStreamId ?? item.Id);
    },
    holdsOpen: (item) => !!item.LiveStreamId,
    streamUrl: () => "https://origin/stream",
    name: (item) => item.Id,
    canPlayOnDevice: async () => true,
    originKey: (item) => item.origin,
    startSession: async (item, options) => {
      started.push([item.Id, options.livePriority]);
      const failure = startFailure?.(item.Id);
      if (failure) throw failure;
      return `http://127.0.0.1/t-${item.Id}/master.m3u8`;
    },
    subscribeListChange: () => () => {},
  },
});

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};
const advance = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await flush();
};
/** Lets every queued open run, one spacing at a time. */
const openAll = async (opens: number) => {
  await flush();
  for (let i = 0; i < opens; i += 1) await advance(LIVE_TILE_OPEN_SPACING_MS);
};

beforeEach(() => {
  jest.useFakeTimers();
  for (const list of [resolvedWithout, openedOnServer, closed, started, mockStopped, mockPriorities, mockHolds]) list.length = 0;
  mockFailures.clear();
  mockOpening.clear();
  mockStages.clear();
  mockSegments.clear();
  mockProgress.mockReset().mockResolvedValue(null);
  mockLimits.clear();
  mockConnections.mockReset().mockResolvedValue(null);
  startFailure = null;
  serverOnly = new Set();
  clearTunerChannels();
  setPlaybackHold("video", false);
});

afterEach(async () => {
  setLiveTiles([]);
  await flush();
  jest.useRealTimers();
});

describe("liveTiles", () => {
  it("opens the main first at playback priority as the player would, then each satellite at ring priority, which leaves no connection of the provider's limit unused, without a server open, a second apart", async () => {
    setLiveTiles(["a", "b", "c"]);
    await flush();
    expect(started).toEqual([["a", "playback"]]);
    expect(openedOnServer).toEqual(["a"]);
    await advance(LIVE_TILE_OPEN_SPACING_MS);
    expect(started).toEqual([
      ["a", "playback"],
      ["b", "ring"],
    ]);
    await openAll(2);
    expect(started.map(([id]) => id)).toEqual(["a", "b", "c"]);
    expect(resolvedWithout).toEqual(["b", "c"]);
    expect(liveTileUrl("c")).toBe("http://127.0.0.1/t-c/master.m3u8");
  });

  it("never opens a hardware tuner satellite, and keeps a satellite the server must open out of the grid", async () => {
    noteTunerChannel("hd1");
    serverOnly = new Set(["srv"]);
    setLiveTiles(["a", "hd1", "srv", "b"]);
    await openAll(4);
    expect(resolvedWithout).not.toContain("hd1");
    expect(openedOnServer).toEqual(["a"]);
    expect(liveTileUnavailable("hd1")).toBe(true);
    expect(liveTileUnavailable("srv")).toBe(true);
    expect(liveTileUrl("b")).not.toBeNull();
    // Still unavailable once the grid is rebuilt without them.
    setLiveTiles(["a", "b", "d"]);
    expect(liveTileUnavailable("srv")).toBe(true);
  });

  it("opens a spot the viewer filled the way the player opens a channel, a hardware tuner included, and never one Tomo filled", async () => {
    noteTunerChannel("hd1");
    noteTunerChannel("hd2");
    setLiveTiles(["a", "hd1", "hd2"], { chosen: ["hd1"] });
    await openAll(3);
    expect(openedOnServer).toEqual(["a", "hd1"]);
    expect(liveTileUrl("hd1")).not.toBeNull();
    expect(liveTileUrl("hd2")).toBeNull();
    setLiveTiles(["a", "hd1", "hd2"], { chosen: [] });
    await flush();
    expect(liveTileUrl("hd1")).toBeNull();
  });

  it("closes the main's server open when its tile ends", async () => {
    setLiveTiles(["srv-a", "b"]);
    await openAll(2);
    expect(openedOnServer).toEqual(["srv-a"]);
    setLiveTiles([]);
    await flush();
    expect(closed).toEqual(["ls-srv-a"]);
    expect(mockStopped).toEqual(expect.arrayContaining(["t-srv-a", "t-b"]));
  });

  it.each(["a", "b"])("resumes refused tile %s only after an external read frees capacity", async (channel) => {
    mockConnections.mockResolvedValue({ active: 2, budget: 2, held: false });
    startFailure = (id) => (id === channel ? new Error("no connection left on the provider") : null);
    setLiveTiles(["a", "b"]);
    await openAll(3);
    startFailure = null;
    await advance(5_000);
    expect(mockConnections).toHaveBeenCalledWith("many.example");
    expect(liveTileUrl(channel)).toBeNull();
    mockConnections.mockResolvedValue({ active: 1, budget: 2, held: false });
    await advance(5_000);
    await openAll(1);
    expect(liveTileUrl(channel)).not.toBeNull();
    expect(started.filter(([id]) => id === channel)).toHaveLength(2);
  });

  it("retries a refused relay after cleanup when the provider has no known limit", async () => {
    const resolve = jest.spyOn(liveChannels(), "resolve").mockImplementationOnce(async (_, { allowOpen }) => {
      allowOpen?.("many.example");
      throw new LiveProviderFullError("Channel no longer admitted for playback");
    });
    try {
      setLiveTiles(["a"]);
      await openAll(1);
      await advance(5_000);
      mockConnections.mockResolvedValue({ active: 1, budget: null, held: true });
      await advance(5_000);
      expect(resolve).toHaveBeenCalledTimes(1);
      mockConnections.mockResolvedValue({ active: 1, budget: null, held: false });
      await advance(5_000);
      await openAll(1);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(liveTileUrl("a")).not.toBeNull();
    } finally {
      resolve.mockRestore();
    }
  });

  it("stops checking a full provider when multiview closes", async () => {
    startFailure = () => new Error("no connection left on the provider");
    setLiveTiles(["a"]);
    await openAll(1);
    setLiveTiles([]);
    await advance(10_000);
    expect(mockConnections).not.toHaveBeenCalled();
    expect(started).toHaveLength(1);
  });

  it("leaves a satellite refused for the provider's budget on its clip until a tile session closes, then tries it again", async () => {
    startFailure = (id) => (id === "c" ? new Error("no connection left on the provider") : null);
    setLiveTiles(["a", "b", "c"]);
    await openAll(4);
    expect(liveTileUrl("c")).toBeNull();
    expect(started.filter(([id]) => id === "c")).toHaveLength(1);
    startFailure = null;
    mockFailures.get("t-b")!({ token: "t-b", message: "input ended" });
    await openAll(2);
    expect(liveTileUrl("c")).not.toBeNull();
  });

  it("reports a channel as opening until its session is live, and as off once it failed or its provider refused it", async () => {
    startFailure = (id) => (id === "c" ? new Error("no connection left on the provider") : null);
    setLiveTiles(["a", "b", "c"]);
    expect(["a", "b", "c"].map(liveTileOpening)).toEqual([true, true, true]);
    expect(["a", "b", "c", "z"].map(liveTileOff)).toEqual([false, false, false, false]);
    await openAll(3);
    expect(["a", "b", "c"].map(liveTileOpening)).toEqual([false, false, false]);
    expect(["a", "b", "c"].map(liveTileOff)).toEqual([false, false, true]);
    mockFailures.get("t-b")!({ token: "t-b", message: "input ended" });
    await flush();
    expect(liveTileOff("b")).toBe(true);
  });

  it("stops a tile session that failed, so it never counts against the engine's sessions", async () => {
    setLiveTiles(["a", "b"]);
    await openAll(2);
    mockFailures.get("t-b")!({ token: "t-b", message: "input ended" });
    await flush();
    expect(mockStopped).toContain("t-b");
  });

  it("keeps two satellites that lost their connection to the provider's budget on their clips, never reopening each other", async () => {
    const yielded = "live input yielded its connection to a higher-priority read";
    setLiveTiles(["a", "b", "c"]);
    await openAll(3);
    mockFailures.get("t-b")!({ token: "t-b", message: yielded });
    await flush();
    mockFailures.get("t-c")!({ token: "t-c", message: yielded });
    await openAll(5);
    expect(started.filter(([id]) => id === "b")).toHaveLength(1);
    expect(started.filter(([id]) => id === "c")).toHaveLength(1);
    expect(liveTileUrl("a")).not.toBeNull();
  });

  it("tries a main that failed to open again after 5, 15 and 45 seconds, reports it failed meanwhile, and stops after the third", async () => {
    startFailure = (id) => (id === "a" ? new Error("Failed to open channel: 500") : null);
    setLiveTiles(["a", "b"]);
    await openAll(2);
    const opens = () => started.filter(([id]) => id === "a").length;
    expect(opens()).toBe(1);
    expect(liveTileFailed("a")).toBe(true);
    for (const [i, delay] of LIVE_TILE_MAIN_RETRY_MS.entries()) {
      await advance(delay);
      await openAll(1);
      expect(opens()).toBe(i + 2);
    }
    await advance(120_000);
    await openAll(2);
    expect(opens()).toBe(4);
    expect(liveTileFailed("a")).toBe(true);
  });

  it("reserves the only connection during retries and releases it after the last failure", async () => {
    mockLimits.set("one.example", 1);
    startFailure = (id) => (id === "one-a" ? new Error("open failed") : null);
    setLiveTiles(["one-a", "one-b"]);
    await openAll(1);
    for (const delay of LIVE_TILE_MAIN_RETRY_MS) {
      expect(liveTileUrl("one-b")).toBeNull();
      await advance(delay);
      await openAll(1);
    }
    expect(liveTileFailed("one-a")).toBe(true);
    expect(liveTileUrl("one-b")).not.toBeNull();
  });

  it("bounds retries when the engine returns a URL but the first picture never arrives", async () => {
    setLiveTiles(["a"]);
    await openAll(1);
    const fail = () => mockFailures.get("t-a")!({ token: "t-a", message: "open_input failed" });
    for (const delay of LIVE_TILE_MAIN_RETRY_MS) {
      fail();
      noteLiveTilePlaying("a", "old-session");
      await advance(delay - 1);
      expect(liveTileUrl("a")).toBeNull();
      await advance(1);
      expect(liveTileUrl("a")).not.toBeNull();
      await advance(LIVE_TILE_OPEN_SPACING_MS);
    }
    fail();
    await advance(120_000);
    expect(started).toHaveLength(4);
    expect(liveTileFailed("a")).toBe(true);
  });

  it("resets retries only when the current main actually plays", async () => {
    setLiveTiles(["a"]);
    await openAll(1);
    noteLiveTileFailed("a");
    await advance(LIVE_TILE_MAIN_RETRY_MS[0]);
    noteLiveTilePlaying("a", liveTileUrl("a")!);
    await advance(LIVE_TILE_OPEN_SPACING_MS);
    noteLiveTileFailed("a");
    await advance(LIVE_TILE_MAIN_RETRY_MS[0]);
    expect(started).toHaveLength(3);
  });

  it("brings a failed main back on a retry that opens, and clears its failed report", async () => {
    startFailure = (id) => (id === "a" ? new Error("Failed to open channel: 500") : null);
    setLiveTiles(["a", "b"]);
    await openAll(2);
    startFailure = null;
    await advance(LIVE_TILE_MAIN_RETRY_MS[0]);
    await openAll(1);
    expect(liveTileUrl("a")).not.toBeNull();
    expect(liveTileFailed("a")).toBe(false);
  });

  it("ends a tile whose player failed: a satellite drops to its clip, and the main stops being live until its first retry", async () => {
    setLiveTiles(["a", "b", "c"]);
    await openAll(3);
    noteLiveTileFailed("c");
    await openAll(1);
    expect(mockStopped).toContain("t-c");
    expect(liveTileUrl("c")).toBeNull();
    noteLiveTileFailed("a");
    await openAll(2);
    expect(mockStopped).toContain("t-a");
    expect(liveTileUrl("a")).toBeNull();
    expect(started.filter(([id]) => id === "a" || id === "c")).toHaveLength(2);
    expect(liveTileUrl("b")).not.toBeNull();
  });

  it("keeps a slow tile's original session until its first completed segment without delaying the other tiles", async () => {
    mockOpening.add("t-c");
    setLiveTiles(["a", "b", "c", "d"]);
    await openAll(4);
    await advance(60_000);
    expect(liveTileUrl("c")).toBeNull();
    expect(liveTileOpening("c")).toBe(true);
    expect(liveTileOff("c")).toBe(false);
    expect(liveTileUrl("d")).not.toBeNull();
    mockStages.get("t-c")!({ stage: "renditions_built" });
    expect(liveTileUrl("c")).toBeNull();
    mockStages.get("t-c")!({ stage: "first_keyframe" });
    expect(liveTileUrl("c")).toBeNull();
    mockStages.get("t-c")!({ stage: "first_segment" });
    expect(liveTileUrl("c")).toBe("http://127.0.0.1/t-c/master.m3u8");
    expect(liveTileOpening("c")).toBe(false);
    expect(mockStopped).toEqual([]);
    expect(started.map(([id]) => id)).toEqual(["a", "b", "c", "d"]);
    expect(mockStages.has("t-c")).toBe(false);
    expect(mockSegments.has("t-c")).toBe(false);
    mockFailures.get("t-c")!({ token: "t-c", message: "live input lost" });
    expect(mockStopped).toEqual(["t-c"]);
    expect(liveTileFailed("c")).toBe(true);
  });

  it("checks for buffered media when an older engine reports throughput before the write", async () => {
    mockOpening.add("t-a");
    setLiveTiles(["a"]);
    await openAll(1);
    mockProgress.mockResolvedValueOnce({ alive: true, bufferedSeconds: 0 });
    mockSegments.get("t-a")!();
    await flush();
    expect(liveTileUrl("a")).toBeNull();
    mockProgress.mockResolvedValueOnce({ alive: true, bufferedSeconds: 2 });
    mockSegments.get("t-a")!();
    await flush();
    expect(liveTileUrl("a")).toBe("http://127.0.0.1/t-a/master.m3u8");
    expect(mockSegments.size).toBe(0);
  });

  it("accepts a completed segment after an in-place input recovery and ignores late events after exit", async () => {
    mockOpening.add("t-a");
    mockOpening.add("t-b");
    setLiveTiles(["a", "b"]);
    await openAll(2);
    mockStages.get("t-a")!({ stage: "first_segment" });
    expect(liveTileUrl("a")).not.toBeNull();
    const late = mockStages.get("t-b")!;
    setLiveTiles([]);
    expect(mockStages.size).toBe(0);
    expect(mockSegments.size).toBe(0);
    late({ stage: "first_segment" });
    expect(liveTileUrl("b")).toBeNull();
  });

  it("hands off an opening tile without telling the player it is ready", async () => {
    mockOpening.add("t-a");
    setLiveTiles(["a"]);
    await openAll(1);
    expect(takeLiveTile("a")).toMatchObject({ token: "t-a", ready: false });
    expect(mockStages.size).toBe(0);
    expect(mockSegments.size).toBe(0);
    expect(mockStopped).toEqual([]);
  });

  it("continues a secondary retry after a temporary start error", async () => {
    mockOpening.add("t-b");
    setLiveTiles(["a", "b"]);
    await openAll(2);
    mockFailures.get("t-b")!({ token: "t-b", message: "open_input failed" });
    startFailure = () => new Error("temporary network failure");
    await advance(LIVE_TILE_MAIN_RETRY_MS[0]);
    await openAll(1);
    startFailure = null;
    mockOpening.clear();
    await advance(LIVE_TILE_MAIN_RETRY_MS[1]);
    await openAll(1);
    expect(liveTileUrl("b")).not.toBeNull();
    expect(started.map(([id]) => id)).toEqual(["a", "b", "b", "b"]);
  });

  it("retries a failed player without reopening the other three or exceeding the provider limit", async () => {
    mockLimits.set("many.example", 4);
    setLiveTiles(["a", "b", "c", "d"]);
    await openAll(4);
    expect(mockHolds).toEqual([true]);
    noteLiveTileFailed("c");
    await advance(LIVE_TILE_MAIN_RETRY_MS[0]);
    await openAll(1);
    expect(started.map(([id]) => id)).toEqual(["a", "b", "c", "d", "c"]);
    expect(mockStopped).toEqual(["t-c"]);
    noteLiveTilePlaying("c", liveTileUrl("c")!);
    noteLiveTileFailed("c");
    mockLimits.set("many.example", 3);
    mockBudgetListeners.forEach((listener) => listener());
    await advance(LIVE_TILE_MAIN_RETRY_MS[0]);
    await openAll(2);
    expect(started).toHaveLength(5);
    setLiveTiles([]);
    expect(mockHolds).toEqual([true, false]);
  });

  it("bounds secondary startup retries and cancels pending work on exit", async () => {
    setLiveTiles(["a", "b"]);
    await openAll(2);
    for (const delay of LIVE_TILE_MAIN_RETRY_MS) {
      noteLiveTileFailed("b");
      await advance(delay);
      await openAll(1);
      expect(liveTileUrl("b")).not.toBeNull();
    }
    noteLiveTileFailed("b");
    await advance(120_000);
    expect(liveTileUrl("b")).toBeNull();
    setLiveTiles([]);
    setLiveTiles(["a", "b"]);
    await openAll(2);
    noteLiveTileFailed("b");
    setLiveTiles([]);
    await advance(120_000);
    expect(started.filter(([id]) => id === "b")).toHaveLength(5);
  });

  it("resumes a quick reentry when the old main resolves after the new grid mounts", async () => {
    let finish!: () => void;
    const resolve = jest.spyOn(liveChannels(), "resolve").mockImplementationOnce(() => new Promise((done) => (finish = () => done({ Id: "a" }))));
    try {
      setLiveTiles(["a"]);
      await flush();
      setLiveTiles([]);
      setLiveTiles(["a", "b"]);
      await openAll(2);
      expect(started).toEqual([]);
      finish();
      await openAll(3);
      expect(started).toEqual([
        ["a", "playback"],
        ["b", "ring"],
      ]);
    } finally {
      resolve.mockRestore();
    }
  });

  it("waits for foreground before retrying a secondary player", async () => {
    setLiveTiles(["a", "b"]);
    await openAll(2);
    noteLiveTileFailed("b");
    mockAppListeners.change("background");
    await advance(10_000);
    const backgroundOpens = started.length;
    mockAppListeners.change("active");
    await openAll(2);
    expect(backgroundOpens).toBe(2);
    expect(liveTileUrl("b")).not.toBeNull();
  });

  it("drops every satellite on a memory warning and keeps the main", async () => {
    setLiveTiles(["a", "b", "c"]);
    await openAll(3);
    mockAppListeners.memoryWarning?.();
    await flush();
    expect(liveTileUrl("a")).not.toBeNull();
    expect(liveTileUrl("b")).toBeNull();
    expect(liveTileUrl("c")).toBeNull();
  });

  it("promotes a live satellite by swapping priorities, without reopening either", async () => {
    setLiveTiles(["a", "b"]);
    await openAll(2);
    const opens = started.length;
    mockPriorities.length = 0;
    setLiveTiles(["b", "a"]);
    await openAll(1);
    expect(started).toHaveLength(opens);
    expect(mockPriorities).toEqual(
      expect.arrayContaining([
        ["t-b", "playback"],
        ["t-a", "ring"],
      ]),
    );
  });

  it("hands the main's session to the player, which hands it back when it leaves", async () => {
    setLiveTiles(["a", "b"]);
    await openAll(2);
    const taken = takeLiveTile<Item>("a");
    expect(taken).toEqual({ channelId: "a", details: { Id: "a", origin: "many.example" }, url: "http://127.0.0.1/t-a/master.m3u8", token: "t-a", ready: true });
    expect(liveTileUrl("a")).toBeNull();
    expect(mockStopped).not.toContain("t-a");
    expect(retainLiveTile(taken!)).toBe(true);
    expect(liveTileUrl("a")).toBe("http://127.0.0.1/t-a/master.m3u8");
    expect(retainLiveTile({ channelId: "zz", details: {}, url: "u", token: "t" })).toBe(false);
  });

  it("stops the satellites when playback takes the link, keeps the main for the player's handoff, and ends it if the player never takes it", async () => {
    setLiveTiles(["a", "b"]);
    await openAll(2);
    setPlaybackHold("video", true);
    await flush();
    expect(mockStopped).toContain("t-b");
    expect(liveTileUrl("a")).not.toBeNull();
    await advance(LIVE_TILE_HANDOFF_GRACE_MS);
    expect(mockStopped).toContain("t-a");
  });

  describe("with the main in the player", () => {
    it("opens only the satellites, never the main", async () => {
      setLiveTiles(["a", "b", "c"], { mainInPlayer: true });
      await openAll(3);
      expect(started.map(([id]) => id)).toEqual(["b", "c"]);
      expect(liveTileUrl("a")).toBeNull();
    });

    it("keeps a main tile for the player to take, and ends it after the handoff grace if the player never does", async () => {
      setLiveTiles(["a", "b"]);
      await openAll(2);
      setLiveTiles(["a", "b"], { mainInPlayer: true });
      await flush();
      expect(liveTileUrl("a")).not.toBeNull();
      await advance(LIVE_TILE_HANDOFF_GRACE_MS);
      expect(mockStopped).toContain("t-a");
      expect(liveTileUrl("b")).not.toBeNull();
    });

    it("keeps the satellites live while Multiview's player holds the link, and stops them when other playback takes it", async () => {
      setLiveTiles(["a", "b", "c"], { mainInPlayer: true });
      setPlaybackHold(MULTIVIEW_PLAYBACK_OWNER, true);
      await openAll(3);
      expect(started.map(([id]) => id)).toEqual(["b", "c"]);
      setPlaybackHold("video", true);
      await flush();
      expect(mockStopped).toEqual(expect.arrayContaining(["t-b", "t-c"]));
      setPlaybackHold("video", false);
      await openAll(3);
      expect(liveTileUrl("b")).not.toBeNull();
      setPlaybackHold(MULTIVIEW_PLAYBACK_OWNER, false);
    });

    it("waits for the player to hand back the channel it played when the sound moves, never opening it a second time", async () => {
      setLiveTiles(["a", "b"], { mainInPlayer: true });
      await openAll(2);
      setLiveTiles(["b", "a"], { mainInPlayer: true });
      await openAll(2);
      expect(started.map(([id]) => id)).toEqual(["b"]);
      expect(retainLiveTile({ channelId: "a", details: { Id: "a" }, url: "http://127.0.0.1/t-player/master.m3u8", token: "t-player" })).toBe(true);
      expect(liveTileUrl("a")).toBe("http://127.0.0.1/t-player/master.m3u8");
      await openAll(2);
      expect(started.map(([id]) => id)).toEqual(["b"]);
    });

    it("opens the channel the player played as a tile once the handoff grace passes without it", async () => {
      setLiveTiles(["a", "b"], { mainInPlayer: true });
      await openAll(2);
      setLiveTiles(["b", "a"], { mainInPlayer: true });
      await openAll(1);
      expect(started.map(([id]) => id)).toEqual(["b"]);
      await advance(LIVE_TILE_HANDOFF_GRACE_MS);
      await openAll(1);
      expect(started.map(([id]) => id)).toEqual(["b", "a"]);
    });

    it("holds the sampler off a one-connection provider while the player plays the main there", async () => {
      mockLimits.set("one.example", 1);
      setLiveTiles(["pl-a", "pl-b"], { mainInPlayer: true });
      await openAll(2);
      expect(started).toEqual([]);
      expect(mockHolds).toEqual([true]);
      setLiveTiles([]);
      expect(mockHolds.at(-1)).toBe(false);
    });
  });

  it("blocks a chosen tuner before its server open when its newly discovered provider is reserved", async () => {
    mockLimits.set("one.example", 1);
    setLiveTiles(["one-a", "restricted"], { chosen: ["restricted"] });
    await openAll(3);
    expect(openedOnServer).toEqual(["one-a"]);
    expect(liveTileOff("restricted")).toBe(true);
  });

  it("allocates each provider separately and moves the reserved slot with the sound", async () => {
    mockLimits.set("one.example", 1);
    mockLimits.set("many.example", 2);
    setLiveTiles(["a", "one-b", "one-c", "d", "e"]);
    await openAll(6);
    expect(started.map(([id]) => id)).toEqual(["a", "one-b", "d"]);
    setLiveTiles(["one-c", "a", "one-b", "d", "e"]);
    await openAll(3);
    expect(liveTileUrl("one-b")).toBeNull();
    expect(liveTileUrl("one-c")).not.toBeNull();
    expect(liveTileUrl("d")).not.toBeNull();
  });

  it("admits four feeds, leaves the fifth closed and retries it when capacity increases", async () => {
    mockLimits.set("many.example", 4);
    setLiveTiles(["a", "b", "c", "d", "e"]);
    await openAll(6);
    expect(started.map(([id]) => id)).toEqual(["a", "b", "c", "d"]);
    expect(liveTileOff("e")).toBe(true);
    mockLimits.set("many.example", 5);
    mockBudgetListeners.forEach((listener) => listener());
    await openAll(1);
    expect(liveTileUrl("e")).not.toBeNull();
  });

  it("plays only the main on a one-connection provider, holding the sampler off that provider, and never stops it", async () => {
    mockLimits.set("one.example", 1);
    setLiveTiles(["one-a", "one-b", "one-c"]);
    await openAll(3);
    expect(started.map(([id]) => id)).toEqual(["one-a"]);
    expect(mockHolds).toEqual([true]);
    await advance(60_000);
    expect(liveTileUrl("one-a")).not.toBeNull();
    expect(mockStopped).toEqual([]);
  });

  it("keeps frame grabs suspended across connection limit changes", async () => {
    mockLimits.set("one.example", 1);
    setLiveTiles(["one-a", "one-b", "one-c"]);
    await openAll(3);
    expect(started.map(([id]) => id)).toEqual(["one-a"]);
    mockLimits.delete("one.example");
    mockBudgetListeners.forEach((listener) => listener());
    await openAll(3);
    expect(mockHolds).toEqual([true]);
    expect(started.map(([id]) => id)).toEqual(["one-a", "one-b", "one-c"]);
    expect(liveTileUrl("one-a")).not.toBeNull();
    mockLimits.set("one.example", 1);
    mockBudgetListeners.forEach((listener) => listener());
    await flush();
    expect(mockHolds).toEqual([true]);
    expect(liveTileUrl("one-b")).toBeNull();
    expect(liveTileUrl("one-a")).not.toBeNull();
  });
});
