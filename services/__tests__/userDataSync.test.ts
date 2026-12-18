/**
 * Home's user-data sync: UserDataChanged from the server evicts the named items' cached reads
 * and reloads Continue Watching, except while this device plays (its own writes already did).
 */
const mockInvalidate = jest.fn();
const mockHeld = { value: false };
const mockHandlers = new Map<string, (data: unknown) => void>();
const mockOpen = jest.fn();
const mockClose = jest.fn();

jest.mock("@/services/jellyfin/cacheKeys", () => ({ invalidateResumeAndItem: (...args: unknown[]) => mockInvalidate(...args) }));
jest.mock("@/services/jellyfin/session", () => ({ getCachedConfig: () => ({ server: "s", apiKey: "k", userId: "u1", deviceId: "d" }) }));
jest.mock("@/services/playbackHold", () => ({ isPlaybackHeld: () => mockHeld.value }));
jest.mock("@/services/jellyfin/socket", () => ({
  openServerSocket: (holder: string) => mockOpen(holder),
  closeServerSocket: (holder: string) => mockClose(holder),
  subscribeServerMessage: (type: string, cb: (data: unknown) => void) => {
    mockHandlers.set(type, cb);
    return () => mockHandlers.delete(type);
  },
}));

import { applyUserDataChanged, startUserDataSync } from "../jellyfin/userDataSync";

describe("user data sync", () => {
  beforeEach(() => {
    mockInvalidate.mockClear();
    mockOpen.mockClear();
    mockClose.mockClear();
    mockHandlers.clear();
    mockHeld.value = false;
  });

  it("holds the socket for its lifetime under its own name", () => {
    const stop = startUserDataSync();
    expect(mockOpen).toHaveBeenCalledWith("userdata");
    expect(mockHandlers.has("UserDataChanged")).toBe(true);
    stop();
    expect(mockClose).toHaveBeenCalledWith("userdata");
    expect(mockHandlers.has("UserDataChanged")).toBe(false);
  });

  it("evicts every named item with the ticks the server sent", () => {
    startUserDataSync();
    mockHandlers.get("UserDataChanged")?.({ UserId: "u1", UserDataList: [{ ItemId: "a", PlaybackPositionTicks: 600 }, { ItemId: "b", PlaybackPositionTicks: 0 }, {}] });
    expect(mockInvalidate.mock.calls).toEqual([
      ["u1", "a", 600],
      ["u1", "b", 0],
    ]);
  });

  it("skips the echo of this device's own playback", () => {
    mockHeld.value = true;
    applyUserDataChanged({ UserDataList: [{ ItemId: "a", PlaybackPositionTicks: 600 }] });
    expect(mockInvalidate).not.toHaveBeenCalled();
  });

  it("ignores an empty or malformed message", () => {
    applyUserDataChanged(null);
    applyUserDataChanged({ UserDataList: [] });
    expect(mockInvalidate).not.toHaveBeenCalled();
  });
});
