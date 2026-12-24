/**
 * Home's user-data sync: another device's saves send their position to Continue Watching, which
 * reloads only when an item starts or finishes, or after a gap.
 */
const mockApply = jest.fn();
const mockReload = jest.fn();
const mockOpen = jest.fn();
const mockClose = jest.fn();
const mockHandlers = new Map<string, (data: unknown) => void>();
let mockSocketOpened: (() => void) | null = null;

jest.mock("@/services/jellyfin/cacheKeys", () => ({
  applyRemoteUserData: (...args: unknown[]) => mockApply(...args),
  invalidateRemotePlayback: (...args: unknown[]) => mockReload(...args),
}));
jest.mock("@/services/jellyfin/session", () => ({ getCachedConfig: () => ({ server: "s", apiKey: "k", userId: "ab12", deviceId: "d" }) }));
jest.mock("@/services/jellyfin/socket", () => ({
  openServerSocket: (holder: string) => mockOpen(holder),
  closeServerSocket: (holder: string) => mockClose(holder),
  subscribeServerMessage: (type: string, cb: (data: unknown) => void) => {
    mockHandlers.set(type, cb);
    return () => mockHandlers.delete(type);
  },
  subscribeServerSocketOpen: (cb: () => void) => {
    mockSocketOpened = cb;
    return () => {
      mockSocketOpened = null;
    };
  },
}));

import { setPlaybackHold } from "@/services/playbackHold";
import { clearPlayedCache, markPlayed, playedOverride } from "@/services/playedCache";
import { startUserDataSync } from "../jellyfin/userDataSync";

const HOUR_S = 3600;
const folder = { ItemId: "library", PlaybackPositionTicks: 0, Played: false };
const announce = (ticks: number, played = false, UserId = "ab12") =>
  mockHandlers.get("UserDataChanged")?.({ UserId, UserDataList: [{ ItemId: "film", PlaybackPositionTicks: ticks, Played: played }, folder] });

describe("user data sync", () => {
  let stop: () => void;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    stop = startUserDataSync();
    mockSocketOpened?.();
  });
  afterEach(() => {
    stop();
    setPlaybackHold("audio", false);
    jest.useRealTimers();
  });

  it("holds the socket for its lifetime under its own name", () => {
    expect(mockOpen).toHaveBeenCalledWith("userdata");
    expect(mockHandlers.has("UserDataChanged")).toBe(true);
    stop();
    expect(mockClose).toHaveBeenCalledWith("userdata");
    expect(mockHandlers.has("UserDataChanged")).toBe(false);
    expect(mockSocketOpened).toBeNull();
  });

  it("reloads for a two-hour movie's start and finish, not for its saves", () => {
    announce(0);
    jest.advanceTimersByTime(8000);
    announce(1);
    jest.advanceTimersByTime(1000);
    expect(mockReload).toHaveBeenCalledTimes(2);
    for (let s = 0; s < 2 * HOUR_S; s += 8) {
      announce(100 + s);
      jest.advanceTimersByTime(8000);
    }
    expect(mockReload).toHaveBeenCalledTimes(2);
    announce(0, true);
    jest.advanceTimersByTime(1000);
    expect(mockReload).toHaveBeenCalledTimes(3);
  });

  it("sends every save's position on", () => {
    announce(5);
    announce(6);
    expect(mockApply.mock.calls.filter(([, id]) => id === "film")).toEqual([
      ["ab12", "film", { PlaybackPositionTicks: 5, Played: false }],
      ["ab12", "film", { PlaybackPositionTicks: 6, Played: false }],
    ]);
  });

  it("reloads again when an item comes back after a long silence", () => {
    announce(5);
    jest.advanceTimersByTime(60_000);
    announce(6);
    jest.advanceTimersByTime(1000);
    expect(mockReload).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(301_000);
    announce(7);
    jest.advanceTimersByTime(1000);
    expect(mockReload).toHaveBeenCalledTimes(2);
  });

  it("reloads once a minute at most from a server whose every message differs", () => {
    for (let s = 0; s < HOUR_S; s++) {
      announce(s % 2, s % 2 === 0);
      jest.advanceTimersByTime(1000);
    }
    expect(mockReload.mock.calls.length).toBeGreaterThan(50);
    expect(mockReload.mock.calls.length).toBeLessThanOrEqual(63);
  });

  it("catches up when the socket reopens, not on its first open", () => {
    jest.advanceTimersByTime(60_000);
    expect(mockReload).not.toHaveBeenCalled();
    mockSocketOpened?.();
    jest.advanceTimersByTime(0);
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("holds a change back while this device plays and reloads after", () => {
    setPlaybackHold("audio", true);
    announce(5);
    jest.advanceTimersByTime(120_000);
    expect(mockReload).not.toHaveBeenCalled();
    setPlaybackHold("audio", false);
    jest.advanceTimersByTime(0);
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("replaces this device's older watched mark with what another device did", () => {
    const episode = { Id: "film", SeasonId: "season" };
    const sibling = { Id: "other", SeasonId: "season" };
    markPlayed("season", true);
    mockHandlers.get("UserDataChanged")?.({
      UserId: "ab12",
      UserDataList: [
        { ItemId: "film", PlaybackPositionTicks: 0, Played: false },
        { ItemId: "season", PlaybackPositionTicks: 0, Played: false, UnplayedItemCount: 1 },
      ],
    });
    expect(playedOverride(episode)).toBe(false);
    expect(playedOverride(sibling)).toBe(true);
    clearPlayedCache();
  });

  it("ignores another user's changes", () => {
    announce(5, false, "someone-else");
    jest.advanceTimersByTime(60_000);
    expect(mockApply).not.toHaveBeenCalled();
    expect(mockReload).not.toHaveBeenCalled();
  });

  it("ignores an empty or malformed message", () => {
    for (const data of [null, {}, { UserId: "ab12", UserDataList: "x" }, { UserId: "ab12", UserDataList: [null, {}] }]) mockHandlers.get("UserDataChanged")?.(data);
    jest.advanceTimersByTime(60_000);
    expect(mockApply).not.toHaveBeenCalled();
    expect(mockReload).not.toHaveBeenCalled();
  });
});
