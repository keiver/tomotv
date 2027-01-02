/** Whether the server tone maps: which switch counts per hardware type, and no answer when it cannot be read. */
import { fetchWithTimeout } from "@/services/jellyfin/http";
import { getConfig } from "@/services/jellyfin/session";
import { readServerToneMapping, toneMappingEnabled } from "@/services/jellyfin/toneMapping";

jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/services/jellyfin/http", () => ({ fetchWithTimeout: jest.fn() }));
jest.mock("@/services/jellyfin/session", () => ({ getConfig: jest.fn(), getAuthHeader: () => 'MediaBrowser Token="k"' }));

const mockFetch = fetchWithTimeout as jest.Mock;
const mockConfig = getConfig as jest.Mock;

describe("toneMappingEnabled", () => {
  it.each([
    ["none", {}, true],
    ["videotoolbox", {}, false],
    ["videotoolbox", { EnableVideoToolboxTonemapping: true }, true],
    ["videotoolbox", { EnableTonemapping: true }, true],
    ["videotoolbox", { EnableVppTonemapping: true }, false],
    ["qsv", { EnableVppTonemapping: true }, true],
    ["vaapi", { EnableVppTonemapping: true }, null],
    ["vaapi", {}, false],
    ["nvenc", { EnableTonemapping: true }, true],
    ["nvenc", { EnableVppTonemapping: true, EnableVideoToolboxTonemapping: true }, false],
    ["v4l2m2m", {}, null],
  ])("reads %s with %j as %s", (hardware, switches, expected) => {
    expect(toneMappingEnabled({ HardwareAccelerationType: hardware, ...switches })).toBe(expected);
  });

  it("has no answer without a hardware type", () => {
    expect(toneMappingEnabled({})).toBeNull();
  });
});

describe("readServerToneMapping", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.mockResolvedValue({ server: "http://a:8096", apiKey: "k", deviceId: "d" });
  });

  it("reads the encoding options", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ HardwareAccelerationType: "videotoolbox", EnableVideoToolboxTonemapping: true }) });
    expect(await readServerToneMapping()).toBe(true);
    expect(mockFetch.mock.calls[0][0]).toBe("http://a:8096/System/Configuration/encoding");
  });

  it("has no answer when refused, offline or signed out", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });
    expect(await readServerToneMapping()).toBeNull();
    mockFetch.mockRejectedValueOnce(new Error("offline"));
    expect(await readServerToneMapping()).toBeNull();
    mockConfig.mockResolvedValue({ server: "", apiKey: "" });
    expect(await readServerToneMapping()).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
