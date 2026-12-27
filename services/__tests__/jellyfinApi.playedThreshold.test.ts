import { fetchPlayedThreshold, refreshConfig } from "../jellyfinApi";
import { clearRequestCache } from "../requestCache";

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/services/libraryManager", () => ({ libraryManager: { clearCache: jest.fn() } }));

describe("fetchPlayedThreshold", () => {
  const mockSecureStore = require("expo-secure-store");
  const answer = (body: unknown) => (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });

  beforeEach(async () => {
    global.fetch = jest.fn();
    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const config: Record<string, string> = {
        jellyfin_server_url: "http://192.168.1.100:8096",
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
      };
      return Promise.resolve(config[key] || null);
    });
    await refreshConfig();
    clearRequestCache();
    (global.fetch as jest.Mock).mockClear();
  });

  afterEach(() => clearRequestCache());

  it("reads the server's MaxResumePct as a fraction, once for repeated calls", async () => {
    answer({ MaxResumePct: 85 });
    expect(await fetchPlayedThreshold()).toBe(0.85);
    expect(await fetchPlayedThreshold()).toBe(0.85);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe("http://192.168.1.100:8096/System/Configuration");
  });

  it("answers null when the server refuses, and asks again next time", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 403 });
    expect(await fetchPlayedThreshold()).toBeNull();
    answer({ MaxResumePct: 90 });
    expect(await fetchPlayedThreshold()).toBe(0.9);
  });

  it.each([undefined, 0, 101, "90"])("answers null for an unusable value (%p)", async (MaxResumePct) => {
    answer({ MaxResumePct });
    expect(await fetchPlayedThreshold()).toBeNull();
  });
});
