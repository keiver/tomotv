/**
 * Live TV client: the channel list, opening a channel as raw direct play on the address the
 * app signed into (never the server's own bind address), and releasing the tuner.
 */
import {
  closeLeftoverOpens,
  closeLiveStream,
  fetchCategoryChannelIds,
  fetchChannelOrder,
  fetchChannels,
  fetchChannelsByIds,
  fetchListedChannels,
  fetchVideoDetails,
  openChannel,
  refreshConfig,
  resolveChannel,
  resolveChannelOrigin,
  resolveChannelAccess,
  resolveChannelWithoutOpen,
  subscribeRecordingsChange,
} from "../jellyfinApi";
import { dashProtection, drmKeyFormat, liveStreamUrlFor } from "../jellyfin/liveTv";
import { getConfig } from "../jellyfin/session";
import { outsideServerNetwork, resetLiveNetwork } from "../jellyfin/liveNetwork";
import { recordClose, recordedOpens, recordOpen } from "../jellyfin/liveOpens";
import { logger } from "@/utils/logger";
import { invalidateByPrefix } from "@/services/requestCache";
import { startLocalRemux } from "../localRemux";
import { clearLiveFrames, liveFrameFor, setLiveFramesActive, setLiveFrameViewable } from "../liveFrames";
import { LivePlayback, resetOriginReach } from "@keiver/tomo-live";
import { probeOriginReach, reserveRelay, closeRelay, liveFrame, startSession } from "@keiver/tomo-engine";
import { NativeModules } from "react-native";
import * as liveSources from "../liveSources";
import * as recordingStatus from "../recordingStatus";
import { channelOrigin, recordsOnOneConnection, reserveForRecording, syncRecordingHolds, watchRecordingHolds, watchRecordingsWhilePlaying } from "../recordingHold";
import { writeAfterReserve } from "@/hooks/useRecordActions";
import { resetProviderOrigins, subscribeProviderResolved } from "../jellyfin/providerOrigins";
import { setConnectionLimit } from "../liveTvPreferences";
import type { JellyfinTimer, JellyfinVideoItem } from "@/types/jellyfin";

jest.mock("@keiver/tomo-engine", () => ({
  ...jest.requireActual("@keiver/tomo-engine"),
  isLocalRemuxAvailable: () => true,
  canProbeOrigin: () => true,
  liveFrame: jest.fn(),
  probeOriginReach: jest.fn(),
  reserveRelay: jest.fn(),
  closeRelay: jest.fn(),
  startSession: jest.fn().mockResolvedValue("http://127.0.0.1/t/master.m3u8"),
}));

jest.mock("../jellyfin/liveOpens", () => {
  const opens = new Map<string, { server: string; deviceId: string }>();
  return {
    recordOpen: jest.fn((id: string, open: { server: string; deviceId: string }) => opens.set(id, open)),
    recordClose: jest.fn((id: string) => opens.delete(id)),
    recordedOpens: jest.fn(() => Object.fromEntries(opens)),
    __reset: () => opens.clear(),
  };
});
const resetLiveOpens = (jest.requireMock("../jellyfin/liveOpens") as { __reset: () => void }).__reset;

const mockAccounts: { serverUrl: string; serverId: string; userId: string; deviceId: string }[] = [];
jest.mock("../jellyfin/accountIndex", () => ({ getSavedAccounts: jest.fn(async () => mockAccounts) }));

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/services/libraryManager", () => ({
  libraryManager: {
    clearCache: jest.fn(),
  },
}));

// No active guide sources by default: the airing fill stays inert unless a test arms it.
jest.mock("@/services/externalGuide", () => ({
  activeGuideUrls: jest.fn(() => []),
  fetchExternalAiringPrograms: jest.fn(async () => []),
}));

const SERVER = "http://192.168.1.100:8096";

let mockPath: (available: boolean) => void;
jest.mock("@/services/localNetworkIdentity", () => ({
  ...jest.requireActual("@/services/localNetworkIdentity"),
  subscribeNetworkPath: (listener: (available: boolean) => void) => {
    mockPath = listener;
    listener(true);
    return () => {};
  },
}));

describe("live TV client", () => {
  const mockSecureStore = require("expo-secure-store");

  beforeEach(async () => {
    global.fetch = jest.fn();
    resetOriginReach();
    resetLiveNetwork();
    jest.mocked(reserveRelay).mockReset().mockResolvedValue("slot");
    jest.mocked(closeRelay).mockReset().mockResolvedValue(undefined);
    jest.mocked(probeOriginReach).mockReset().mockResolvedValue("reachable");
    jest.mocked(liveFrame).mockClear();
    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const mockConfig: Record<string, string> = {
        jellyfin_server_url: SERVER,
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
      };
      return Promise.resolve(mockConfig[key] || null);
    });
    await refreshConfig();
    resetLiveOpens();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("rebuilds the server's bind-address Path on the configured server", () => {
    expect(liveStreamUrlFor(SERVER, "k", "http://172.17.0.2:8096/LiveTv/LiveStreamFiles/abc/stream.ts")).toBe(`${SERVER}/LiveTv/LiveStreamFiles/abc/stream.ts?ApiKey=k`);
    expect(liveStreamUrlFor(SERVER, "k", "/LiveTv/LiveStreamFiles/abc/stream.ts")).toBe(`${SERVER}/LiveTv/LiveStreamFiles/abc/stream.ts?ApiKey=k`);
    expect(liveStreamUrlFor(SERVER, "k", "LiveTv/x/stream.ts?a=1")).toBe(`${SERVER}/LiveTv/x/stream.ts?a=1&ApiKey=k`);
  });

  it("lists channels with their current program", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ Items: [{ Id: "c1", Name: "One", Type: "TvChannel", CurrentProgram: { Name: "News" } }], TotalRecordCount: 1 }),
    });
    const result = await fetchChannels();
    expect(result).toEqual({ items: [{ Id: "c1", Name: "One", Type: "TvChannel", CurrentProgram: { Name: "News" } }], total: 1, fetched: 1 });
    const [url] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toContain(`${SERVER}/LiveTv/Channels?`);
    expect(url).toContain("addCurrentProgram=true");
    expect(url).toContain("userId=test-user-id");
    expect(url).not.toContain("startIndex=");
  });

  it("leaves out the channels the viewer hid and shows a renamed one under its name, on the list, the lineup and an ids read alike", async () => {
    const preferences = jest.requireActual("@/services/liveTvPreferences") as typeof import("@/services/liveTvPreferences");
    preferences.hideChannel({ Id: "c2", Name: "Two" });
    preferences.renameChannel({ Id: "c1", Name: "One" }, "First");
    try {
      const items = [
        { Id: "c1", Name: "One", Type: "TvChannel", CurrentProgram: null },
        { Id: "c2", Name: "Two", Type: "TvChannel", CurrentProgram: null },
      ];
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ Items: items, TotalRecordCount: 2 }) });
      const page = await fetchChannels();
      expect(page.items).toEqual([{ Id: "c1", Name: "First", SourceName: "One", Type: "TvChannel", CurrentProgram: null }]);
      // The total and the rows read still count the hidden channel: the next page is asked for by the server's count.
      expect(page.total).toBe(2);
      expect(page.fetched).toBe(2);
      expect((await fetchChannelOrder()).map((channel) => [channel.Id, channel.Name])).toEqual([["c1", "First"]]);
      expect((await fetchChannelsByIds(["c2", "c1"])).map((channel) => channel.Name)).toEqual(["First"]);
    } finally {
      preferences.unhideChannel({ name: "Two" });
      preferences.renameChannel({ Id: "c1", Name: "One" }, "");
    }
  });

  it("fills a channel's missing current programme from the device guide sources", async () => {
    const external = jest.requireMock("@/services/externalGuide") as { activeGuideUrls: jest.Mock; fetchExternalAiringPrograms: jest.Mock };
    external.activeGuideUrls.mockReturnValueOnce(["http://g/guide.xml"]);
    external.fetchExternalAiringPrograms.mockResolvedValueOnce([{ Id: "ext:c2:1", Name: "On Now", ChannelId: "c2" }]);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        Items: [
          { Id: "c1", Name: "One", Type: "TvChannel", CurrentProgram: { Name: "News" } },
          { Id: "c2", Name: "Two", Type: "TvChannel", CurrentProgram: null },
        ],
        TotalRecordCount: 2,
      }),
    });
    const { items } = await fetchChannels();
    expect(items[0].CurrentProgram).toEqual({ Name: "News" });
    expect(items[1].CurrentProgram).toEqual({ Id: "ext:c2:1", Name: "On Now", ChannelId: "c2" });
    // Only the bare channel is asked of the guides.
    expect(external.fetchExternalAiringPrograms.mock.calls[0][1]).toEqual([{ channelId: "c2", tvgId: undefined, tvgName: undefined, name: "Two" }]);
  });

  it("asks for one page of channels when a page is named", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [], TotalRecordCount: 130 }) });
    const result = await fetchChannels({ startIndex: 60, limit: 60 });
    expect(result).toEqual({ items: [], total: 130, fetched: 0 });
    const [url] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toContain("startIndex=60");
    expect(url).toContain("limit=60");
    expect(url).toContain("enableTotalRecordCount=true");
  });

  it("reads the lineup order without programmes, in the sort's order and held to a category when given", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [{ Id: "c1", Name: "One", Type: "TvChannel", CurrentProgram: { Name: "News" } }] }) });
    await expect(fetchChannelOrder()).resolves.toEqual([{ Id: "c1", Name: "One", Type: "TvChannel" }]);
    let [url] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toContain("addCurrentProgram=false");
    expect(url).not.toContain("sortBy=");
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ Items: [] }) });
    await fetchChannelOrder({ sortBy: "Name", category: "sports" });
    [url] = (global.fetch as jest.Mock).mock.calls[1];
    expect(url).toContain("sortBy=Name");
    expect(url).toContain("isSports=true");
  });

  it("reads a category's channel ids through the server's flag without programmes or images, once until the guide's reads are dropped", async () => {
    invalidateByPrefix("guide:");
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        Items: [
          { Id: "c2", Name: "Two", Type: "TvChannel" },
          { Id: "c1", Name: "One", Type: "TvChannel" },
        ],
      }),
    });
    await expect(fetchCategoryChannelIds("kids", "SortName")).resolves.toEqual(["c2", "c1"]);
    const [url] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toContain("isKids=true");
    expect(url).toContain("sortBy=SortName");
    expect(url).toContain("addCurrentProgram=false");
    expect(url).toContain("enableImages=false");
    await fetchCategoryChannelIds("kids", "SortName");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    invalidateByPrefix("guide:");
    await fetchCategoryChannelIds("kids", "SortName");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("fetches channels by id in chunks of 100 with includeItemTypes, keeping the ids' order and dropping unknown ids", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      const ids = new URL(url).searchParams.get("ids")!.split(",");
      // The server answers out of order and never knows c7.
      return {
        ok: true,
        json: async () => ({
          Items: ids
            .filter((id) => id !== "c7")
            .reverse()
            .map((id) => ({ Id: id, Name: id, Type: "TvChannel" })),
        }),
      };
    });
    const ids = Array.from({ length: 150 }, (_, index) => `c${index}`);
    const channels = await fetchChannelsByIds(ids);
    expect(channels.map((channel) => channel.Id)).toEqual(ids.filter((id) => id !== "c7"));
    const urls = (global.fetch as jest.Mock).mock.calls.map(([url]) => url as string);
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url).toContain("includeItemTypes=TvChannel");
    expect(new URL(urls[0]).searchParams.get("ids")!.split(",")).toHaveLength(100);
    expect(new URL(urls[1]).searchParams.get("ids")!.split(",")).toHaveLength(50);
    await expect(fetchChannelsByIds([])).resolves.toEqual([]);
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
  });

  it("fetches listed channels by id in one call, and by name where the id answers for another channel", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes("ids=")
          ? {
              Items: [
                { Id: "c1", Name: "KQED", ChannelNumber: "9.1", Type: "TvChannel" },
                { Id: "c2", Name: "Someone Else", Type: "TvChannel" },
              ],
            }
          : {
              Items: [
                { Id: "x", Name: "Al Jazeera English (1080p)", Type: "TvChannel" },
                { Id: "c9", Name: "Al Jazeera English", Type: "TvChannel" },
              ],
            },
    }));
    const channels = await fetchListedChannels([
      { id: "c2", name: "Al Jazeera English" },
      { id: "c1", number: "9.1", name: "KQED" },
    ]);
    expect(channels.map((channel) => channel.Id)).toEqual(["c9", "c1"]);
    const urls = (global.fetch as jest.Mock).mock.calls.map(([url]) => url as string);
    expect(urls[0]).toContain("ids=c2%2Cc1");
    expect(urls[1]).toContain("searchTerm=Al+Jazeera+English");
    expect(urls).toHaveLength(2);
  });

  it("opens a channel as raw direct play and returns the ids the session needs", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-1",
        MediaSources: [
          {
            Id: "ms-1",
            Container: "ts",
            Path: "http://172.17.0.2:8096/LiveTv/LiveStreamFiles/abc/stream.ts",
            IsInfiniteStream: true,
            SupportsDirectPlay: true,
            LiveStreamId: "ls-1",
            MediaStreams: [
              { Type: "Video", Codec: "mpeg2video" },
              { Type: "Audio", Codec: "mp2" },
            ],
          },
        ],
      }),
    });
    const channel = await openChannel("c1", { Id: "c1", Name: "One", Type: "TvChannel", Path: "" });
    expect(channel.liveStreamUrl).toBe(`${SERVER}/LiveTv/LiveStreamFiles/abc/stream.ts?ApiKey=test-api-key`);
    expect(channel.LiveStreamId).toBe("ls-1");
    expect(channel.PlaySessionId).toBe("ps-1");
    expect(channel.MediaStreams).toHaveLength(2);

    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${SERVER}/Items/c1/PlaybackInfo?UserId=test-user-id`);
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.AutoOpenLiveStream).toBe(true);
    expect(body.EnableDirectPlay).toBe(true);
    expect(body.EnableTranscoding).toBe(false);
    const video = body.DeviceProfile.DirectPlayProfiles.find((profile: { Type: string }) => profile.Type === "Video");
    expect(video.Container).toBe("ts,mpegts");
    // Everything the engine copies or decodes is declared, so the server hands the raw stream over.
    for (const codec of ["h264", "hevc", "mpeg2video", "av1"]) expect(video.VideoCodec.split(",")).toContain(codec);
    for (const codec of ["mp2", "ac3", "eac3", "aac"]) expect(video.AudioCodec.split(",")).toContain(codec);
    expect(body.DeviceProfile.TranscodingProfiles).toEqual([]);
    expect(channel).not.toHaveProperty("liveTranscodeUrl");
  });

  it("hands the engine the server's relay and never the server's transcode beside it", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-3",
        MediaSources: [
          {
            Id: "ms-3",
            Container: "ts",
            Path: "/LiveTv/LiveStreamFiles/abc/stream.ts",
            IsInfiniteStream: true,
            SupportsDirectPlay: true,
            SupportsTranscoding: true,
            TranscodingUrl: "/videos/c3/master.m3u8?PlaySessionId=ps-3&ApiKey=test-api-key&LiveStreamId=ls-3",
            LiveStreamId: "ls-3",
            MediaStreams: [],
          },
        ],
      }),
    });
    const channel = await openChannel("c3", { Id: "c3", Name: "Three", Type: "TvChannel", Path: "" });
    expect(channel.liveStreamUrl).toBe(`${SERVER}/LiveTv/LiveStreamFiles/abc/stream.ts?ApiKey=test-api-key`);
    expect(channel).not.toHaveProperty("liveTranscodeUrl");
  });

  it("reads an HLS channel from its origin with the tuner's headers, direct play or not", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-2",
        MediaSources: [
          {
            Id: "ms-2",
            Container: "hls",
            Protocol: "Http",
            Path: "https://origin.example/live/playlist?channel=2",
            IsInfiniteStream: true,
            SupportsDirectPlay: false,
            SupportsDirectStream: false,
            LiveStreamId: "ls-2",
            RequiredHttpHeaders: { "User-Agent": "Mozilla/5.0" },
            MediaStreams: [{ Type: "Video", Codec: "h264" }],
          },
        ],
      }),
    });
    const channel = await openChannel("c2", { Id: "c2", Name: "Two", Type: "TvChannel", Path: "" });
    expect(channel.liveStreamUrl).toBe("https://origin.example/live/playlist?channel=2");
    expect(channel.liveHttpHeaders).toEqual({ "User-Agent": "Mozilla/5.0" });
    expect(channel.LiveStreamId).toBe("ls-2");
    // No extension names it a playlist, so the engine is told it is one, to trim it and check it for DRM.
    expect(channel.livePlaylist).toBe(true);
    // The engine reads the master itself, DRM check included: the app asks the origin nothing.
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("https://origin.example"))).toEqual([]);
  });

  it("tells real DRM from a plain AES-128 key", () => {
    expect(drmKeyFormat('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://k/1.key",IV=0x00\n')).toBeNull();
    expect(drmKeyFormat('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key",KEYFORMAT="identity"\n')).toBeNull();
    expect(drmKeyFormat("#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n")).toBeNull();
    expect(drmKeyFormat('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"\n')).toBe("com.apple.streamingkeydelivery");
    expect(drmKeyFormat('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES-CTR,URI="data:x",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"\n')).toBe(
      "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
    );
    expect(drmKeyFormat('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n')).toBe("SAMPLE-AES");
  });

  it("names the DRM system an MPD declares", () => {
    expect(dashProtection('<MPD><Period><AdaptationSet><Representation id="v"/></AdaptationSet></Period></MPD>')).toBeNull();
    expect(
      dashProtection(
        '<MPD><AdaptationSet><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="x"/><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet></MPD>',
      ),
    ).toBe("cenc");
    expect(dashProtection('<MPD><ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"></ContentProtection></MPD>')).toBe("urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95");
  });

  it("opens a DASH channel on its MPD whole, with the tuner's headers", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        MediaSources: [
          {
            Id: "ms-5",
            Protocol: "Http",
            Path: "https://origin.example/live/Manifest.mpd",
            IsInfiniteStream: true,
            SupportsDirectPlay: false,
            LiveStreamId: "ls-5",
            RequiredHttpHeaders: { "User-Agent": "Mozilla/5.0" },
            MediaStreams: [],
          },
        ],
      }),
    });
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      text: async () => '<?xml version="1.0"?>\n<MPD type="dynamic"><Period><AdaptationSet><Representation id="V300" bandwidth="300000"/></AdaptationSet></Period></MPD>',
    });
    const channel = await openChannel("c5", { Id: "c5", Name: "Five", Type: "TvChannel", Path: "" });
    expect(channel.liveStreamUrl).toBe("https://origin.example/live/Manifest.mpd");
    expect(channel.liveHttpHeaders).toEqual({ "User-Agent": "Mozilla/5.0" });
    expect(channel.livePlaylist).toBeUndefined();
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
  });

  it("refuses a DRM DASH channel at the open and releases the tuner", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ MediaSources: [{ Id: "ms-6", Protocol: "Http", Path: "https://origin.example/drm/Manifest.mpd", SupportsDirectPlay: false, LiveStreamId: "ls-6", MediaStreams: [] }] }),
    });
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      text: async () => '<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/></AdaptationSet></Period></MPD>',
    });
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true });
    await expect(openChannel("c6", { Id: "c6", Name: "Six", Type: "TvChannel", Path: "" })).rejects.toThrow("DRM protected (cenc)");
    expect(String((global.fetch as jest.Mock).mock.calls[2][0])).toBe(`${SERVER}/LiveStreams/Close?liveStreamId=ls-6`);
  });

  it("resolves a manifest channel's origin for a frame grab without opening it, and no origin for a tuner channel", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes("/Items/c40/PlaybackInfo")) {
        return {
          ok: true,
          json: async () => ({ MediaSources: [{ Protocol: "Http", Container: "hls", Path: "https://origin.example/live/master.m3u8", RequiredHttpHeaders: { "User-Agent": "Tuner" } }] }),
        };
      }
      if (url.includes("/Items/c41/PlaybackInfo")) {
        return { ok: true, json: async () => ({ MediaSources: [{ Protocol: "Http", Container: "ts", Path: "http://172.17.0.2:8096/LiveTv/LiveStreamFiles/x/stream.ts" }] }) };
      }
      if (url.includes("/Items/c42/PlaybackInfo")) {
        return { ok: true, json: async () => ({ MediaSources: [{ Id: "c42", Protocol: "File", RequiresOpening: true }] }) };
      }
      return { ok: true, url, text: async () => "#EXTM3U\n#EXTINF:6,\nseg1.ts\n" };
    });
    expect(await resolveChannelOrigin("c40")).toEqual({ url: "https://origin.example/live/master.m3u8", headers: { "User-Agent": "Tuner" } });
    expect(await resolveChannelOrigin("c41")).toBe("tuner");
    // The server's placeholder for a channel it lists that no tuner carries.
    expect(await resolveChannelOrigin("c42")).toBe("untuned");
    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    expect(calls.filter(([url]) => String(url).includes("/LiveStreams/"))).toHaveLength(0);
    expect(calls.filter(([url]) => String(url).includes("origin.example"))).toHaveLength(0);
  });

  it("distinguishes an HDHomeRun device address from a UDP stream", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes("/Items/c43/PlaybackInfo")) {
        // HdHomerunHost.GetMediaSource: Protocol Udp, Path the device's base URL.
        return { ok: true, json: async () => ({ MediaSources: [{ Id: "native_x_y", Protocol: "Udp", Container: "ts", Path: "http://192.168.1.50", SupportsDirectPlay: true }] }) };
      }
      if (url.includes("/Items/c44/PlaybackInfo")) {
        return { ok: true, json: async () => ({ MediaSources: [{ Id: "m3u", Protocol: "Udp", Container: "ts", Path: "udp://239.0.0.1:1234" }] }) };
      }
      return { ok: true };
    });
    expect(await resolveChannelOrigin("c43")).toBe("tuner");
    expect(await resolveChannelOrigin("c44")).toEqual({ url: "udp://239.0.0.1:1234", originKey: "239.0.0.1:1234" });
    const calls = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
    expect(calls.every((url) => url.includes("/PlaybackInfo"))).toBe(true);
  });

  it.each([
    ["Udp", "udp://@239.0.0.1:5000?fifo_size=65536", "239.0.0.1:5000"],
    ["Rtp", "rtp://239.0.0.2:5004", "239.0.0.2:5004"],
    ["Rtsp", "rtsp://user:pass@provider.example:554/news", "provider.example:554"],
    ["Rtmp", "rtmp://provider.example:1935/live/news", "provider.example:1935"],
    ["Rtmp", "rtmps://provider.example:443/live/news", "provider.example:443"],
    ["Http", "mmsh://provider.example:8080/radio", "provider.example:8080"],
    ["File", "mmst://provider.example:1755/radio", "provider.example:1755"],
  ])("routes %s %s through the same provider budget for playback, previews and frame grabs", async (protocol, url, originKey) => {
    const info = { MediaSources: [{ Id: "ms", Protocol: protocol, Path: url, SupportsDirectPlay: true, IsInfiniteStream: true }] };
    (global.fetch as jest.Mock).mockImplementation(async (path: string) => ({
      ok: true,
      json: async () => (path.includes("PlaybackInfo") ? info : { Id: "c1", Name: "One", Type: "TvChannel", Path: "" }),
    }));
    const channel = await resolveChannel("c1");
    expect(channel).toMatchObject({ liveStreamUrl: url, liveOriginKey: originKey });
    await startLocalRemux(channel);
    const config = jest.mocked(startSession).mock.calls.at(-1)![0];
    expect(config).toMatchObject({ isLive: true, inputUrl: url, liveOriginKey: originKey });
    expect(config.probeOrigin).toBeUndefined();
    expect(await resolveChannelWithoutOpen("c1")).toMatchObject({ liveStreamUrl: url, liveOriginKey: originKey });
    expect(await resolveChannelOrigin("c1")).toEqual({ url, originKey });
    expect((global.fetch as jest.Mock).mock.calls.every(([, init]) => init.method !== "POST")).toBe(true);
  });

  describe("a player returning to the same tuner channel", () => {
    const item = { Id: "returning", Name: "News", Type: "TvChannel", Path: "" };
    const info = { MediaSources: [{ Id: "tuner", Protocol: "Udp", Path: "http://192.168.1.50:5004" }] };
    const opened = { MediaSources: [{ Path: "/LiveTv/LiveStreamFiles/live/stream.ts", LiveStreamId: "same-id" }] };

    it("drops a scheduled metadata retry when the viewer leaves", async () => {
      jest.useFakeTimers();
      try {
        (global.fetch as jest.Mock).mockRejectedValue(new Error("Network request failed"));
        let current = true;
        const play = fetchVideoDetails(item.Id, () => current);
        await jest.advanceTimersByTimeAsync(0);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        current = false;
        await jest.advanceTimersByTimeAsync(3_000);
        await expect(play).resolves.toBeNull();
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(reserveRelay).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(["metadata", "admission", "reservation", "open"])("only hands the current play a stream when a flip interrupts %s", async (stage) => {
      jest.useFakeTimers();
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      const events: string[] = [];
      const stop = subscribeProviderResolved(async () => {
        events.push("admission");
        if (stage === "admission") await gate;
      });
      const player = new LivePlayback<JellyfinVideoItem>({
        takeHot: async () => null,
        takeWarm: () => null,
        openChannel: fetchVideoDetails,
        closeChannel: (details) => void closeLiveStream(details.LiveStreamId),
      });
      try {
        let reservations = 0;
        jest.mocked(reserveRelay).mockImplementation(async () => {
          events.push("reservation");
          const token = `slot-${++reservations}`;
          if (stage === "reservation") await gate;
          return token;
        });
        (global.fetch as jest.Mock).mockImplementation(async (url: string, init: RequestInit) => {
          if (url.includes("/LiveStreams/Close")) {
            events.push("close");
            return { ok: true };
          }
          if (init.method === "POST") {
            events.push("open");
            if (stage === "open") await gate;
            return { ok: true, json: async () => opened };
          }
          if (!url.includes("/PlaybackInfo")) return { ok: true, json: async () => item };
          events.push("metadata");
          if (stage === "metadata") await gate;
          return { ok: true, json: async () => info };
        });
        let current = true;
        const first = player.open(item.Id, () => current);
        await jest.advanceTimersByTimeAsync(0);
        expect(events.at(-1)).toBe(stage);
        current = false;
        player.release(false);
        const second = player.open(item.Id, () => true);
        await jest.advanceTimersByTimeAsync(0);
        resume();
        await jest.advanceTimersByTimeAsync(0);
        expect(await first).toBeNull();
        const latest = await second;
        const slot = stage === "reservation" || stage === "open" ? 2 : 1;
        expect(latest).toMatchObject({ LiveStreamId: "same-id", liveRelayToken: `slot-${slot}` });
        expect(reserveRelay).toHaveBeenCalledTimes(slot);
        expect(events.filter((event) => event === "open" || event === "close")).toEqual(stage === "open" ? ["open", "close", "open"] : ["open"]);
        if (stage === "metadata") expect(events.filter((event) => event === "metadata")).toHaveLength(1);
        if (slot === 2) expect(closeRelay).toHaveBeenCalledWith("slot-1");
        expect(closeRelay).not.toHaveBeenCalledWith(latest?.liveRelayToken);
        player.release(false);
        await jest.advanceTimersByTimeAsync(0);
        expect(closeRelay).toHaveBeenLastCalledWith(latest?.liveRelayToken);
      } finally {
        resume();
        stop();
        jest.useRealTimers();
      }
    });
  });

  it("reserves the HDHomeRun device without a playlist and prevents duplicate tuner opens", async () => {
    const item = { Id: "hdhr", Name: "Tuner", Type: "TvChannel", Path: "" };
    const info = { MediaSources: [{ Id: "native_x_y", Protocol: "Udp", Path: "http://192.168.1.50:5004", SupportsDirectPlay: true }] };
    const play = () => resolveChannel(item.Id, item, { info });
    jest.mocked(reserveRelay).mockResolvedValueOnce(null).mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    await expect(play()).rejects.toThrow("No connection left");
    expect(reserveRelay).toHaveBeenCalledWith("192.168.1.50:5004");
    expect(global.fetch).not.toHaveBeenCalled();

    const relay = { Path: "/LiveTv/LiveStreamFiles/tuner/stream.ts", LiveStreamId: "hdhr-stream" };
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [relay] }) }).mockResolvedValueOnce({ ok: true });
    const results = await Promise.allSettled([play(), play()]);
    expect(results).toContainEqual(expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ liveOriginKey: "192.168.1.50:5004", liveRelayToken: "first" }) }));
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected" }));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(closeRelay).toHaveBeenCalledWith("second");
    await closeLiveStream("hdhr-stream");
    expect(closeRelay).toHaveBeenCalledWith("first");
  });

  it("checks the restricted provider before opening a Jellyfin stream", async () => {
    jest.mocked(reserveRelay).mockResolvedValueOnce(null);
    const source = { Id: "ms", Protocol: "Http", Path: "http://provider.example:8080/live", SupportsDirectPlay: false };
    const channel = { Id: "c1", Name: "One", Type: "TvChannel", Path: "" };
    await expect(resolveChannel("c1", channel, { info: { MediaSources: [source] } })).rejects.toThrow("No connection left");
    expect(reserveRelay).toHaveBeenCalledWith("provider.example:8080");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("checks the tile reservation before the POST and charges the shared stream to the restricted provider", async () => {
    const source = { Id: "ms", Protocol: "Http", Path: "http://provider.example:8080/live", SupportsDirectPlay: false };
    const channel = { Id: "c1", Name: "One", Type: "TvChannel", Path: "" };
    const info = { MediaSources: [source] };
    const allowOpen = jest.fn(() => false);
    await expect(resolveChannel("c1", channel, { info, allowOpen })).rejects.toThrow("no longer admitted");
    expect(allowOpen).toHaveBeenCalledWith("provider.example:8080");
    expect(global.fetch).not.toHaveBeenCalled();
    allowOpen.mockReturnValue(true);
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [{ Path: "/LiveTv/LiveStreamFiles/x/stream.ts" }] }) });
    const opened = await resolveChannel("c1", channel, { info, allowOpen });
    expect(opened.liveOriginKey).toBe("provider.example:8080");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("honors a tuner restriction before handing its opened UDP stream to the engine", async () => {
    const source = { Id: "ms", Protocol: "Udp", Path: "udp://239.0.0.1:1234", SupportsDirectPlay: false };
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [source] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [{ ...source, LiveStreamId: "ls-udp" }] }) })
      .mockResolvedValueOnce({ ok: true });
    expect(await resolveChannelOrigin("c1")).toBe("tuner");
    const channel = await resolveChannel("c1", { Id: "c1", Name: "One", Type: "TvChannel", Path: "" }, { info: { MediaSources: [source] } });
    expect(channel).toMatchObject({ liveStreamUrl: source.Path, liveOriginKey: "239.0.0.1:1234", LiveStreamId: "ls-udp" });
    await closeLiveStream(channel.LiveStreamId);
  });

  describe("shared relay for an unreachable HTTP transport stream", () => {
    const item = { Id: "relay", Name: "Relay", Type: "TvChannel", Path: "" };
    const source = { Id: "ms", Path: "https://provider.example:8443/live/news.ts", Protocol: "Http", SupportsDirectPlay: true, RequiresOpening: true, IsInfiniteStream: true };
    const info = { MediaSources: [source] };
    const relay = { ...source, Path: "/LiveTv/LiveStreamFiles/x/stream.ts", LiveStreamId: "shared" };
    const response = { ok: true, json: async () => ({ MediaSources: [relay] }) };
    const play = (id = item.Id) => resolveChannel(id, { ...item, Id: id }, { info });

    it("fills a cold wall through Jellyfin without a player, tuner open or direct request", async () => {
      const local = { ...source, Path: "http://localhost:8123/news.ts", IsRemote: false, Id: "news/+1" };
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ MediaSources: [local] }) });
      const uri = "file:///pool/relay/live-1000000-0.jpg";
      jest.mocked(liveFrame).mockResolvedValueOnce({ uris: [uri], clip: "file:///pool/relay/live-1000000-clip.mp4" });
      jest.useFakeTimers();
      try {
        setLiveFrameViewable("wall", [item.Id]);
        setLiveFramesActive("wall", true);
        await jest.advanceTimersByTimeAsync(100);
        expect(liveFrame).toHaveBeenCalledTimes(1);
        expect(liveFrame).toHaveBeenCalledWith(
          expect.objectContaining({
            inputUrl: `${SERVER}/Videos/relay/stream?Static=true&MediaSourceId=news%2F%2B1`,
            httpHeaders: { Authorization: expect.stringContaining('Token="test-api-key"') },
            originKey: "localhost:8123",
            viaProxy: true,
          }),
        );
        expect(liveFrameFor(item.Id)?.uri).toBe(uri);
        expect(probeOriginReach).not.toHaveBeenCalled();
        expect(reserveRelay).not.toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalledTimes(1);
      } finally {
        setLiveFramesActive("wall", false);
        clearLiveFrames();
        jest.useRealTimers();
      }
    });

    it("never treats a missing native lookup as permission to bypass a saved limit", async () => {
      const playlist = "http://localhost:8080/t.m3u";
      jest.spyOn(liveSources, "matchingTuner").mockResolvedValue(undefined);
      try {
        setConnectionLimit(playlist, 1);
        await expect(play()).rejects.toThrow("updated native tuner module");
        expect(probeOriginReach).not.toHaveBeenCalled();
        expect(reserveRelay).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        setConnectionLimit(playlist, 0);
      }
    });

    it("waits for the last connection when recording a channel that has never been played", async () => {
      const playlist = "http://localhost:8080/remote.m3u";
      const previous = NativeModules.LocalRemuxer;
      const setOriginBudget = jest.fn(async () => {});
      const setOriginRecording = jest.fn(async (_key, active) => active);
      let active = 1;
      NativeModules.LocalRemuxer = { startRemux: jest.fn(), setOriginBudget, setOriginRecording, originBudget: async () => ({ budget: 1, active, held: true }) };
      jest.spyOn(liveSources, "matchingTuner").mockResolvedValue(playlist);
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => info });
      jest.useFakeTimers();
      try {
        setConnectionLimit(playlist, 1);
        const key = "provider.example:8443";
        const id = "record-before-tune";
        expect(channelOrigin(id)).toBeNull();
        let done = false;
        const reservation = reserveForRecording(id).then((result) => {
          done = true;
          return result;
        });
        await jest.advanceTimersByTimeAsync(500);
        expect(done).toBe(false);
        expect(setOriginBudget).toHaveBeenCalledWith(key, 1);
        expect(setOriginRecording).toHaveBeenCalledWith(key, true);
        expect(await recordsOnOneConnection(id)).toBe(true);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(global.fetch).toHaveBeenCalledWith(`${SERVER}/Items/${id}/PlaybackInfo?UserId=test-user-id`, expect.not.objectContaining({ method: "POST" }));
        expect(reserveRelay).not.toHaveBeenCalled();
        active = 0;
        await jest.advanceTimersByTimeAsync(250);
        const slot = await reservation;
        expect(slot?.free).toBe(true);
        slot?.release();
        await jest.advanceTimersByTimeAsync(0);
        expect(setOriginRecording).toHaveBeenLastCalledWith(key, false);
      } finally {
        setConnectionLimit(playlist, 0);
        resetProviderOrigins();
        NativeModules.LocalRemuxer = previous;
        jest.useRealTimers();
      }
    });

    it("a failed provider lookup stops an immediate recording only when a one-connection limit is set", async () => {
      const playlist = "http://localhost:8080/one.m3u";
      const write = jest.fn(async () => {});
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 503 });
      await expect(writeAfterReserve("unlimited", write)).resolves.toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
      setConnectionLimit(playlist, 1);
      try {
        await expect(writeAfterReserve("limited", write)).rejects.toThrow("Recording provider lookup failed");
        expect(write).toHaveBeenCalledTimes(1);
        (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ MediaSources: [{ Protocol: "Udp", Path: "http://tuner" }] }) });
        await expect(writeAfterReserve("hardware", write)).resolves.toBe(true);
        expect(write).toHaveBeenCalledTimes(2);
      } finally {
        setConnectionLimit(playlist, 0);
      }
    });

    it("drops a recording cancelled before or during the provider lookup, even when no slot is needed", async () => {
      const write = jest.fn(async () => {});
      const controller = new AbortController();
      const options = { signal: controller.signal };
      (global.fetch as jest.Mock).mockImplementationOnce(async () => {
        controller.abort();
        return { ok: true, json: async () => ({ MediaSources: [{ Protocol: "Udp", Path: "http://tuner" }] }) };
      });
      await expect(writeAfterReserve("cancel-during", write, undefined, options)).resolves.toBe(false);
      await expect(writeAfterReserve("cancel-before", write, undefined, options)).resolves.toBe(false);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    });

    it("rechecks a previously unmatched channel when a limit is saved even inside the metadata cache lifetime", async () => {
      const previous = NativeModules.LocalRemuxer;
      const playlist = "http://localhost:8080/added.m3u";
      const setOriginBudget = jest.fn(async () => {});
      const setOriginRecording = jest.fn(async (_key, held) => held);
      const originBudget = jest.fn().mockResolvedValueOnce({ budget: null, active: 0, held: false }).mockResolvedValue({ budget: 1, active: 0, held: true });
      NativeModules.LocalRemuxer = { startRemux: jest.fn(), originBudget, setOriginBudget, setOriginRecording };
      const match = jest.spyOn(liveSources, "matchingTuner").mockImplementation(async (_id, _path, urls) => (urls.includes(playlist) ? playlist : null));
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => info });
      try {
        expect(await recordsOnOneConnection("new-limit")).toBe(false);
        setConnectionLimit(playlist, 1);
        const slot = await reserveForRecording("new-limit");
        expect(match).toHaveBeenCalledWith("new-limit", source.Path, [playlist]);
        expect(setOriginBudget).toHaveBeenCalledWith("provider.example:8443", 1);
        expect(setOriginRecording).toHaveBeenCalledWith("provider.example:8443", true);
        expect(slot?.free).toBe(true);
        slot?.release();
      } finally {
        setConnectionLimit(playlist, 0);
        resetProviderOrigins();
        NativeModules.LocalRemuxer = previous;
      }
    });

    it.each(["saved", "learned"])("polls after playback identifies a provider with a %s one-connection limit, until the viewer leaves", async (limit) => {
      jest.useFakeTimers();
      resetProviderOrigins();
      const previous = NativeModules.LocalRemuxer;
      NativeModules.LocalRemuxer = { startRemux: jest.fn(), originBudget: async () => ({ budget: 1, active: 1, held: false }) };
      const refresh = jest.spyOn(recordingStatus, "refreshRecordingStatus").mockResolvedValue();
      const playlist = "http://localhost:8080/remote.m3u";
      jest.spyOn(liveSources, "matchingTuner").mockResolvedValue(playlist);
      const stop = watchRecordingsWhilePlaying(item.Id);
      try {
        await jest.advanceTimersByTimeAsync(60_000);
        expect(refresh).not.toHaveBeenCalled();
        if (limit === "saved") setConnectionLimit(playlist, 1);
        NativeModules.LocalRemuxer.setOriginBudget = jest.fn(async () => {});
        await play();
        expect(channelOrigin(item.Id)).toBe("provider.example:8443");
        await jest.advanceTimersByTimeAsync(60_000);
        expect(refresh).toHaveBeenCalledTimes(1);
        stop();
        await jest.advanceTimersByTimeAsync(60_000);
        expect(refresh).toHaveBeenCalledTimes(1);
      } finally {
        stop();
        setConnectionLimit(playlist, 0);
        resetProviderOrigins();
        NativeModules.LocalRemuxer = previous;
        jest.useRealTimers();
      }
    });

    it.each(["same", "other"])("protects the first remote grab and tune when a recording uses the %s channel on a one-slot playlist", async (which) => {
      const playlist = "http://localhost:8080/t.m3u";
      const key = "localhost:9137";
      const id = "f4cc07cb1d1d50a61403db555cf5e339";
      const other = "f077308953b0e9fb0c0ca222f7818632";
      const local = { ...source, Path: `http://${key}/news.ts`, IsRemote: false };
      const timers = [{ Id: "timer", Status: "InProgress", ChannelId: which === "same" ? id : other }] as JellyfinTimer[];
      jest.spyOn(recordingStatus, "subscribeRecordingStatus").mockReturnValue(() => {});
      const stopHolds = watchRecordingHolds();
      jest.spyOn(recordingStatus, "getRecordingStatus").mockReturnValue({ running: timers, active: timers });
      const match = jest.spyOn(liveSources, "matchingTuner").mockResolvedValue(playlist);
      const previous = NativeModules.LocalRemuxer;
      const setOriginBudget = jest.fn(async () => {});
      const setOriginRecording = jest.fn(async (_key, active) => active);
      NativeModules.LocalRemuxer = { startRemux: jest.fn(), setOriginBudget, setOriginRecording, originBudget: async () => ({ budget: 1, active: 0, held: false }) };
      (global.fetch as jest.Mock).mockImplementation(async (url) => ({
        ok: true,
        json: async () => ({ MediaSources: [url.includes(other) ? { ...local, Path: `http://${key}/weather.ts` } : local] }),
      }));
      jest.useFakeTimers();
      try {
        setConnectionLimit(playlist, 1);
        if (which === "same") {
          setOriginRecording.mockResolvedValueOnce(false);
          await expect(resolveChannel(id, { ...item, Id: id }, { info: { MediaSources: [local] } })).rejects.toThrow("Could not confirm the recording hold");
          expect(reserveRelay).not.toHaveBeenCalled();
        }
        setLiveFrameViewable("wall", [id]);
        setLiveFramesActive("wall", true);
        await jest.advanceTimersByTimeAsync(100);
        expect(match).toHaveBeenCalledWith(id, local.Path, [playlist]);
        expect(setOriginBudget).toHaveBeenCalledWith(key, 1);
        expect(setOriginRecording).toHaveBeenCalledWith(key, true);
        expect(channelOrigin(timers[0].ChannelId)).toBe(key);
        expect(liveFrame).not.toHaveBeenCalled();
        expect(probeOriginReach).not.toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalledTimes(which === "same" ? 1 : 2);
        jest.mocked(reserveRelay).mockResolvedValueOnce(null);
        await expect(resolveChannel(id, { ...item, Id: id }, { info: { MediaSources: [local] } })).rejects.toThrow("No connection left");
        expect(reserveRelay).toHaveBeenCalledWith(key);
        expect((global.fetch as jest.Mock).mock.calls.every(([url, init]) => url.startsWith(`${SERVER}/Items/`) && url.includes("/PlaybackInfo?") && !init.method)).toBe(true);
        timers.length = 0;
        syncRecordingHolds();
        await jest.advanceTimersByTimeAsync(1);
        expect(setOriginRecording).toHaveBeenCalledWith(key, false);
        expect(liveFrame).toHaveBeenCalledTimes(1);
        expect(liveFrame).toHaveBeenCalledWith(expect.objectContaining({ originKey: key, viaProxy: true }));
        setConnectionLimit(playlist, 0);
        expect(setOriginBudget).toHaveBeenCalledWith(key, 0);
        resetProviderOrigins();
        expect(channelOrigin(id)).toBeNull();
      } finally {
        setLiveFramesActive("wall", false);
        clearLiveFrames();
        timers.length = 0;
        syncRecordingHolds();
        setConnectionLimit(playlist, 0);
        resetProviderOrigins();
        stopHolds();
        NativeModules.LocalRemuxer = previous;
        jest.useRealTimers();
      }
    });

    it.each(["503", "timeout", "missing path"])("defers a one-slot grab and tune on a recording lookup %s, then retries without opening the provider", async (failure) => {
      const playlist = "http://localhost:8080/t.m3u";
      const key = "localhost:9137";
      const local = { ...source, Path: `http://${key}/news.ts`, IsRemote: false };
      const timers = [{ Id: "timer", Status: "InProgress", ChannelId: "weather" }] as JellyfinTimer[];
      jest.spyOn(recordingStatus, "subscribeRecordingStatus").mockReturnValue(() => {});
      const stopHolds = watchRecordingHolds();
      jest.spyOn(recordingStatus, "getRecordingStatus").mockReturnValue({ running: timers, active: timers });
      jest.spyOn(liveSources, "matchingTuner").mockImplementation(async (id) => (id === "unrelated" ? null : playlist));
      const previous = NativeModules.LocalRemuxer;
      const setOriginRecording = jest.fn(async (_key, active) => active);
      NativeModules.LocalRemuxer = {
        startRemux: jest.fn(),
        setOriginBudget: jest.fn(),
        setOriginRecording,
        originBudget: async (host: string) => ({ budget: host === key ? 1 : null, active: 0, held: false }),
      };
      const lookup = jest.fn(async () => {
        if (failure === "timeout") throw new Error("metadata timed out");
        if (failure === "503") return { ok: false, status: 503 };
        return { ok: true, json: async () => ({ MediaSources: [{ Protocol: "Http" }] }) };
      });
      (global.fetch as jest.Mock).mockImplementation(async (url) => (url.includes("/weather/") ? lookup() : { ok: true, json: async () => ({ MediaSources: [local] }) }));
      const tune = () => resolveChannel(item.Id, item, { info: { MediaSources: [local] } });
      jest.useFakeTimers();
      try {
        setConnectionLimit(playlist, 1);
        setLiveFrameViewable("wall", [item.Id]);
        setLiveFramesActive("wall", true);
        await jest.advanceTimersByTimeAsync(100);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(liveFrame).not.toHaveBeenCalled();
        setLiveFramesActive("wall", false);
        await expect(tune()).rejects.toThrow(/recording/i);
        expect(reserveRelay).not.toHaveBeenCalled();
        expect(probeOriginReach).not.toHaveBeenCalled();
        expect(setOriginRecording).not.toHaveBeenCalled();
        await expect(openChannel(item.Id, item, { originKey: key })).rejects.toThrow(/recording/i);
        expect(reserveRelay).not.toHaveBeenCalled();
        await expect(play("unrelated")).resolves.toMatchObject({ liveStreamUrl: source.Path });
        expect(lookup).toHaveBeenCalledTimes(1);
        // Ending a recording releases admission immediately, including during the lookup backoff.
        const recording = timers.pop()!;
        await expect(resolveChannelAccess(item.Id)).resolves.toMatchObject({ frame: { originKey: key } });
        timers.push(recording);
        lookup.mockResolvedValue({ ok: true, json: async () => ({ MediaSources: [{ ...local, Path: `http://${key}/weather.ts` }] }) });
        await jest.advanceTimersByTimeAsync(5000);
        jest.mocked(reserveRelay).mockResolvedValue(null);
        await Promise.all([expect(tune()).rejects.toThrow("No connection left"), resolveChannelAccess(item.Id)]);
        expect(channelOrigin("weather")).toBe(key);
        expect(setOriginRecording).toHaveBeenCalledWith(key, true);
        expect(lookup).toHaveBeenCalledTimes(2);
        expect((global.fetch as jest.Mock).mock.calls.every(([, init]) => !init.method)).toBe(true);
      } finally {
        setLiveFramesActive("wall", false);
        clearLiveFrames();
        timers.length = 0;
        syncRecordingHolds();
        await jest.advanceTimersByTimeAsync(1);
        setConnectionLimit(playlist, 0);
        resetProviderOrigins();
        stopHolds();
        NativeModules.LocalRemuxer = previous;
        jest.useRealTimers();
      }
    });

    it.each(["127.0.0.1", "localhost", "[::1]", "127.12.0.4"])("never contacts the remote server's %s, even with a local listener", async (host) => {
      const local = { MediaSources: [{ ...source, Path: `http://${host}:9101/live.ts`, IsRemote: false, RequiredHttpHeaders: { Authorization: "provider-secret", "User-Agent": "Tuner" } }] };
      (global.fetch as jest.Mock).mockImplementation(async (url, init) => (init.method === "POST" ? response : { ok: true, json: async () => (url.includes("PlaybackInfo") ? local : item) }));
      expect(await resolveChannelAccess(item.Id)).toEqual({
        frame: {
          url: `${SERVER}/Videos/relay/stream?Static=true&MediaSourceId=ms`,
          originKey: `${host}:9101`,
          headers: { Authorization: expect.stringContaining('Token="test-api-key"') },
        },
      });
      expect(await resolveChannelOrigin(item.Id)).toBeNull();
      expect(await resolveChannelWithoutOpen(item.Id)).toBeNull();
      expect(reserveRelay).not.toHaveBeenCalled();
      const result = await resolveChannel(item.Id, item, { info: local });
      expect(result).toMatchObject({ liveSessionOnly: true, liveRelayToken: "slot", liveOriginKey: `${host}:9101`, liveStreamUrl: `${SERVER}${relay.Path}?ApiKey=test-api-key` });
      expect(probeOriginReach).not.toHaveBeenCalled();
      expect((global.fetch as jest.Mock).mock.calls.every(([url]) => url.startsWith(SERVER + "/Items/"))).toBe(true);
      await closeLiveStream(result.LiveStreamId);
    });

    it("rechecks both the server network and a reachable origin when switching between connected paths", async () => {
      const local = { MediaSources: [{ ...source, IsRemote: false }] };
      const endpoint = jest.fn(async () => ({ ok: true, json: async () => ({ IsInNetwork: true }) }));
      (global.fetch as jest.Mock).mockImplementation(async (url) => (url.endsWith("/Endpoint") ? endpoint() : { ok: true, json: async () => local }));
      expect(await resolveChannelAccess(item.Id)).toMatchObject({ url: source.Path });
      expect(await resolveChannelAccess(item.Id)).toMatchObject({ url: source.Path });
      expect(endpoint).toHaveBeenCalledTimes(1);
      expect(probeOriginReach).toHaveBeenCalledTimes(1);
      jest.mocked(probeOriginReach).mockResolvedValueOnce("silent");
      mockPath(true);
      expect(await resolveChannelAccess(item.Id)).toMatchObject({ frame: { originKey: "provider.example:8443" } });
      expect(endpoint).toHaveBeenCalledTimes(2);
      expect(probeOriginReach).toHaveBeenCalledTimes(2);
    });

    it("discards both readers of an old reach probe that finishes on a different connected network", async () => {
      let complete!: () => void;
      let started!: () => void;
      const probing = new Promise<void>((resolve) => (started = resolve));
      jest
        .mocked(probeOriginReach)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              complete = () => resolve("reachable");
              started();
            }),
        )
        .mockResolvedValue("silent");
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => info });
      const first = Promise.allSettled([resolveChannelAccess("a"), resolveChannelAccess("b")]);
      await probing;
      expect(probeOriginReach).toHaveBeenCalledTimes(1);
      mockPath(true);
      const relay = { frame: { originKey: "provider.example:8443" } };
      await expect(resolveChannelAccess("c")).resolves.toMatchObject(relay);
      complete();
      expect((await first).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    });

    it("shares the endpoint lookup, then reconsiders direct LAN access on network change", async () => {
      const local = { MediaSources: [{ ...source, Path: "http://192.168.1.20:9000/live.ts", IsRemote: false }] };
      let inNetwork = false;
      const endpoint = jest.fn(async () => ({ ok: true, json: async () => ({ IsInNetwork: inNetwork, IsLocal: false }) }));
      (global.fetch as jest.Mock).mockImplementation(async (url) => (url.endsWith("/Endpoint") ? endpoint() : { ok: true, json: async () => local }));
      const viaServer = { frame: { originKey: "192.168.1.20:9000" } };
      expect(await Promise.all([resolveChannelAccess("a"), resolveChannelAccess("b")])).toMatchObject([viaServer, viaServer]);
      expect(await resolveChannelAccess("a")).toMatchObject(viaServer);
      expect(endpoint).toHaveBeenCalledTimes(1);
      expect(probeOriginReach).not.toHaveBeenCalled();
      inNetwork = true;
      resetLiveNetwork();
      expect(await resolveChannelAccess("a")).toMatchObject({ originKey: "192.168.1.20:9000" });
      expect(endpoint).toHaveBeenCalledTimes(2);
      expect(probeOriginReach).toHaveBeenCalledTimes(1);
    });

    it("discards a late endpoint answer when the account changes", async () => {
      const config = await getConfig();
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ IsInNetwork: true }) });
      const old = outsideServerNetwork(config);
      resetLiveNetwork();
      await expect(old).rejects.toThrow("network changed");
      await expect(outsideServerNetwork({ ...config, userId: "next" })).resolves.toBe(false);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it("expires an outside answer even if a network change never interrupted connectivity", async () => {
      const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
      const local = { MediaSources: [{ ...source, IsRemote: false }] };
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ IsInNetwork: false }) }).mockResolvedValueOnce({ ok: true, json: async () => ({ IsInNetwork: true }) });
      expect(await outsideServerNetwork(await getConfig())).toBe(true);
      now.mockReturnValue(1_120_001);
      expect((await resolveChannel(item.Id, item, { info: local })).liveStreamUrl).toBe(source.Path);
    });

    it("keeps the direct path when optional endpoint metadata is missing", async () => {
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 404 });
      const opened = await resolveChannel(item.Id, item, { info: { MediaSources: [{ ...source, IsRemote: false }] } });
      expect(opened.liveStreamUrl).toBe(source.Path);
      expect(reserveRelay).not.toHaveBeenCalled();
    });

    it("keeps reachable streams direct without a server open", async () => {
      expect((await play()).liveStreamUrl).toBe(source.Path);
      expect(probeOriginReach).toHaveBeenCalledWith(source.Path, 1500);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it.each([
      [{ SupportsDirectPlay: false }, "tuner"],
      [{ Protocol: "Udp" }, "tuner"],
      [{ LiveStreamId: "held" }, "session"],
      [{ Id: "" }, "session"],
      [{ Path: "rtsp://localhost/stream" }, "session"],
      [{ Path: "http://localhost/channel.m3u8" }, "session"],
      [{ Path: "http://localhost/channel.mpd" }, "session"],
      [{ Path: "http://localhost/channel.mp4" }, "session"],
    ] as const)("does not request a static frame for %j", async (overrides, expected) => {
      const media = { ...source, Path: "http://localhost/channel.ts", ...overrides };
      (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ MediaSources: [media] }) });
      expect(await resolveChannelAccess(item.Id)).toBe(expected);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(probeOriginReach).not.toHaveBeenCalled();
      expect(reserveRelay).not.toHaveBeenCalled();
    });

    it.each(["refused", "silent"] as const)("uses a single shared stream on TCP %s and never opens it for previews", async (reach) => {
      jest.mocked(probeOriginReach).mockResolvedValue(reach);
      (global.fetch as jest.Mock).mockImplementation(async (url, init) => {
        if (init.method === "POST") return response;
        return { ok: true, json: async () => (url.includes("PlaybackInfo") ? info : item) };
      });
      expect(await resolveChannelAccess(item.Id)).toMatchObject({ frame: { url: `${SERVER}/Videos/relay/stream?Static=true&MediaSourceId=ms`, originKey: "provider.example:8443" } });
      expect(await resolveChannelOrigin(item.Id)).toBeNull();
      expect(await resolveChannelWithoutOpen(item.Id)).toBeNull();
      const opened = await play();
      expect(opened.liveStreamUrl).toBe(`${SERVER}${relay.Path}?ApiKey=test-api-key`);
      expect(opened.liveOriginKey).toBe("provider.example:8443");
      expect(probeOriginReach).toHaveBeenCalledTimes(4);
      await startLocalRemux(opened);
      expect(jest.mocked(startSession).mock.calls.at(-1)![0]).toMatchObject({ liveOriginKey: "provider.example:8443", liveRelayToken: "slot" });
      const posts = (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init.method === "POST");
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0][1].body)).toMatchObject({ EnableTranscoding: false, DeviceProfile: { TranscodingProfiles: [] } });
      await closeLiveStream(opened.LiveStreamId);
    });

    it("does not open a relay for a provider with no free slot", async () => {
      jest.mocked(probeOriginReach).mockResolvedValue("refused");
      jest.mocked(reserveRelay).mockResolvedValueOnce(null);
      await expect(play()).rejects.toThrow("No connection left");
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("rejects the original URL and the FFmpeg URL, releasing the unusable open", async () => {
      jest.mocked(probeOriginReach).mockResolvedValue("refused");
      const rejected = { ...source, LiveStreamId: "unused", TranscodingUrl: "/Videos/relay/master.m3u8" };
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [rejected] }) }).mockResolvedValueOnce({ ok: true });
      await expect(play()).rejects.toThrow("did not provide a shared live stream");
      expect((global.fetch as jest.Mock).mock.calls.map(([url]) => url)).toEqual([`${SERVER}/Items/relay/PlaybackInfo?UserId=test-user-id`, `${SERVER}/LiveStreams/Close?liveStreamId=unused`]);
    });

    it("holds the slot when closing a rejected non-relay stream fails", async () => {
      jest.mocked(probeOriginReach).mockResolvedValue("refused");
      const rejected = { ...source, LiveStreamId: "rejected" };
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [rejected] }) }).mockResolvedValueOnce({ ok: false, status: 503 });
      await expect(play()).rejects.toThrow("did not provide a shared live stream");
      // The failed open returns before its asynchronous close finishes.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(closeRelay).not.toHaveBeenCalled();
      expect(recordedOpens()).toHaveProperty("rejected");
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 204 });
      await closeLeftoverOpens();
      expect(closeRelay).toHaveBeenCalledTimes(1);
      expect(closeRelay).toHaveBeenCalledWith("slot");
      expect(recordedOpens()).not.toHaveProperty("rejected");
    });

    it("rechecks another channel after a failed handshake", async () => {
      jest.mocked(probeOriginReach).mockResolvedValueOnce("silent");
      (global.fetch as jest.Mock).mockResolvedValue(response);
      await play();
      const other = { ...source, Path: "https://provider.example:8443/live/other.ts" };
      const direct = await resolveChannel("other", { ...item, Id: "other" }, { info: { MediaSources: [other] } });
      expect(direct.liveStreamUrl).toBe(other.Path);
      expect(probeOriginReach).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await closeLiveStream("shared");
    });

    it("protects the last slot across concurrent opens, playback and close", async () => {
      jest.mocked(probeOriginReach).mockResolvedValue("silent");
      jest.mocked(reserveRelay).mockResolvedValueOnce("first").mockResolvedValueOnce(null);
      (global.fetch as jest.Mock).mockResolvedValue(response);
      const results = await Promise.allSettled([play(), play("second")]);
      expect(probeOriginReach).toHaveBeenCalledTimes(1);
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(closeRelay).not.toHaveBeenCalled();
      await closeLiveStream("shared");
      expect(closeRelay).toHaveBeenCalledWith("first");
    });

    it.each([503, 429, 0])("retains a relay after failed close (%i) until the sweep succeeds", async (status) => {
      jest.mocked(probeOriginReach).mockResolvedValue("refused");
      (global.fetch as jest.Mock).mockResolvedValueOnce(response);
      await play();
      if (status) (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status });
      else (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("offline"));
      await closeLiveStream("shared");
      expect(closeRelay).not.toHaveBeenCalled();
      expect(recordedOpens()).toHaveProperty("shared");
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 204 });
      await closeLeftoverOpens();
      expect(closeRelay).toHaveBeenCalledWith("slot");
      expect(recordedOpens()).not.toHaveProperty("shared");
    });

    it("keeps the slot for a temporary keychain failure and releases it when the account is gone", async () => {
      jest.mocked(probeOriginReach).mockResolvedValue("refused");
      (global.fetch as jest.Mock).mockResolvedValueOnce(response).mockResolvedValueOnce({ ok: false, status: 503 });
      await play();
      await closeLiveStream("shared");
      mockSecureStore.getItemAsync.mockImplementation(async (key: string) => (key === "jellyfin_server_url" ? "http://new-server" : "new"));
      await refreshConfig();
      mockAccounts.push({ serverUrl: SERVER, deviceId: "test-device-id", serverId: "old", userId: "old" });
      try {
        mockSecureStore.getItemAsync.mockRejectedValueOnce(new Error("locked"));
        await closeLeftoverOpens();
        expect(closeRelay).not.toHaveBeenCalled();
        expect(recordedOpens()).toHaveProperty("shared");
      } finally {
        mockAccounts.length = 0;
      }
      await closeLeftoverOpens();
      expect(closeRelay).toHaveBeenCalledWith("slot");
      expect(recordedOpens()).not.toHaveProperty("shared");
    });

    it.each([true, false])("protects a replacement when an expired open returns during its POST (same ID %s)", async (sameId) => {
      jest.useFakeTimers();
      try {
        jest.mocked(probeOriginReach).mockResolvedValue("silent");
        jest.mocked(reserveRelay).mockResolvedValueOnce("old").mockResolvedValueOnce("new");
        let late!: (response: unknown) => void;
        let current!: (response: unknown) => void;
        (global.fetch as jest.Mock)
          .mockImplementationOnce(() => new Promise((resolve) => (late = resolve)))
          .mockImplementationOnce(() => new Promise((resolve) => (current = resolve)))
          .mockResolvedValue({ ok: true });
        const first = play().catch((error: Error) => error.name);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(await first).toBe("AbortError");
        const second = play();
        await jest.advanceTimersByTimeAsync(0);
        late({ ok: true, json: async () => ({ MediaSources: [{ ...relay, LiveStreamId: sameId ? "shared" : "obsolete" }] }) });
        await jest.advanceTimersByTimeAsync(0);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        current(response);
        expect((await second).liveRelayToken).toBe("new");
        await jest.advanceTimersByTimeAsync(0);
        const closes = () => (global.fetch as jest.Mock).mock.calls.map(([url]) => url).filter((url) => url.includes("/LiveStreams/Close"));
        expect(closes()).toEqual(sameId ? [] : [`${SERVER}/LiveStreams/Close?liveStreamId=obsolete`]);
        expect(closeRelay).not.toHaveBeenCalledWith("new");
        await closeLiveStream("shared");
        expect(closeRelay).toHaveBeenCalledWith("new");
        expect(closes().at(-1)).toBe(`${SERVER}/LiveStreams/Close?liveStreamId=shared`);
      } finally {
        jest.useRealTimers();
      }
    });

    it("bounds a pending reservation and still closes a late response", async () => {
      jest.useFakeTimers();
      try {
        jest.mocked(probeOriginReach).mockResolvedValue("silent");
        let land!: (value: unknown) => void;
        (global.fetch as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (land = resolve))).mockResolvedValue({ ok: true });
        const opened = play().catch((error: Error) => error.name);
        await jest.advanceTimersByTimeAsync(30_000);
        expect(await opened).toBe("AbortError");
        expect(closeRelay).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(30_000);
        expect(closeRelay).toHaveBeenCalledWith("slot");
        land(response);
        await jest.advanceTimersByTimeAsync(0);
        expect((global.fetch as jest.Mock).mock.calls.at(-1)[0]).toContain("/LiveStreams/Close?liveStreamId=shared");
        expect(closeRelay).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it("plays and samples an extensionless provider stream directly under the same budget", async () => {
    const url = "http://provider.local:9191/proxy/stream/2";
    const info = { MediaSources: [{ Id: "ms", Protocol: "Http", Container: "ts", Path: url, SupportsDirectPlay: true, RequiredHttpHeaders: { "User-Agent": "Tuner" } }] };
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => info });
    const channel = await resolveChannel("c1", { Id: "c1", Name: "One", Type: "TvChannel", Path: "" }, { info });
    expect(channel).toMatchObject({ liveStreamUrl: url, liveOriginKey: "provider.local:9191", liveHttpHeaders: { "User-Agent": "Tuner" } });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await resolveChannelOrigin("c1")).toEqual({ url, originKey: "provider.local:9191", headers: { "User-Agent": "Tuner" } });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect((global.fetch as jest.Mock).mock.calls[0][1].method).toBeUndefined();
  });

  it("uses the same manifest and playlist headers for playback and grabs without opening a tuner", async () => {
    const url = "https://provider.example:8443/live.m3u8";
    const info = { MediaSources: [{ Id: "ms", Protocol: "Http", Path: url + "|User-Agent=Player", RequiredHttpHeaders: { "User-Agent": "Default" } }] };
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => info });
    const channel = await resolveChannel("c1", { Id: "c1", Name: "One", Type: "TvChannel", Path: "" }, { info });
    expect(channel).toMatchObject({ liveStreamUrl: url, livePlaylist: true, liveHttpHeaders: { "user-agent": "Player" } });
    expect(await resolveChannelOrigin("c1")).toEqual({ url, headers: channel.liveHttpHeaders });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("closes an unusable tuner once and ignores even a copy-only TranscodingUrl", async () => {
    const source = { Id: "ms-1", Protocol: "File", Path: "file:///tuner.ts", LiveStreamId: "ls-1", TranscodingUrl: "/videos/x/master.m3u8?TranscodeReasons=DirectPlayError" };
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ MediaSources: [source] }) }).mockResolvedValueOnce({ ok: true });
    await expect(openChannel("c1", { Id: "c1", Name: "One", Type: "TvChannel", Path: "" })).rejects.toThrow("gave the engine nothing to read");
    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0][1].body).EnableTranscoding).toBe(false);
    expect(calls[1][0]).toBe(`${SERVER}/LiveStreams/Close?liveStreamId=ls-1`);
  });

  describe("a channel whose playlist link points at Pluto TV", () => {
    const LINK = "https://jmp2.uk/plu-5f4d878d3d19b30007d2e782.m3u8";
    const respond = async (url: string) => {
      if (url.includes("/PlaybackInfo")) {
        return { ok: true, json: async () => ({ MediaSources: [{ Id: "ms-p", Protocol: "Http", Container: "hls", Path: LINK, IsInfiniteStream: true, LiveStreamId: "ls-p", MediaStreams: [] }] }) };
      }
      return { ok: true, url, text: async () => "#EXTM3U\n#EXTINF:6,\nseg1.ts\n" };
    };
    const askedPluto = () => (global.fetch as jest.Mock).mock.calls.some(([url]) => /pluto\.tv/i.test(String(url)));

    it("grabs frames from the link exactly as given and never calls Pluto", async () => {
      (global.fetch as jest.Mock).mockImplementation(respond);
      expect(await resolveChannelOrigin("cp")).toEqual({ url: LINK });
      expect(askedPluto()).toBe(false);
    });

    it("plays the link exactly as given and never calls Pluto", async () => {
      (global.fetch as jest.Mock).mockImplementation(respond);
      const channel = await resolveChannel("cp", { Id: "cp", Name: "Pluto", Type: "TvChannel", Path: "" });
      expect(channel.liveStreamUrl).toBe(LINK);
      expect(askedPluto()).toBe(false);
    });

    it("opens the link exactly as given and never calls Pluto", async () => {
      (global.fetch as jest.Mock).mockImplementation(respond);
      const channel = await openChannel("cp", { Id: "cp", Name: "Pluto", Type: "TvChannel", Path: "" });
      expect(channel.liveStreamUrl).toBe(LINK);
      expect(askedPluto()).toBe(false);
    });
  });

  it("resolves a manifest channel to its origin off the read-only PlaybackInfo, with no server open", async () => {
    const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\nhigh/index.m3u8\n";
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes("/PlaybackInfo")) {
        return {
          ok: true,
          json: async () => ({
            PlaySessionId: "ps-get",
            MediaSources: [{ Id: "ms-7", Protocol: "Http", Path: "https://origin.example/live/master.m3u8", IsInfiniteStream: true, RequiredHttpHeaders: { "User-Agent": "Tuner" }, MediaStreams: [] }],
          }),
        };
      }
      if (url.endsWith("/master.m3u8")) return { ok: true, url, text: async () => master };
      return { ok: true, text: async () => "#EXTM3U\n#EXTINF:6,\nseg1.ts\n" };
    });

    const channel = await resolveChannel("c7", { Id: "c7", Name: "Seven", Type: "TvChannel", Path: "" });

    expect(channel.liveStreamUrl).toBe("https://origin.example/live/master.m3u8");
    expect(channel.liveHttpHeaders).toEqual({ "User-Agent": "Tuner" });
    expect(channel.livePlaylist).toBe(true);
    expect(channel.PlaySessionId).toBe("ps-get");
    expect(channel.LiveStreamId).toBeUndefined();
    expect(channel).not.toHaveProperty("liveTranscodeUrl");
    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    expect(calls[0][0]).toBe(`${SERVER}/Items/c7/PlaybackInfo?UserId=test-user-id`);
  });

  it("gives the played channel its airing programme from the device guide when the server lists none", async () => {
    const external = jest.requireMock("@/services/externalGuide") as { activeGuideUrls: jest.Mock; fetchExternalAiringPrograms: jest.Mock };
    external.activeGuideUrls.mockReturnValueOnce(["http://g/guide.xml"]);
    external.fetchExternalAiringPrograms.mockResolvedValueOnce([{ Id: "ext:c7:1", Name: "Late Film", ChannelId: "c7", OfficialRating: "PG", Genres: ["Movie"] }]);
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes("/PlaybackInfo")) {
        return { ok: true, json: async () => ({ MediaSources: [{ Id: "ms-7", Protocol: "Http", Path: "https://origin.example/live/master.m3u8", IsInfiniteStream: true, MediaStreams: [] }] }) };
      }
      if (url.endsWith("/master.m3u8")) return { ok: true, url, text: async () => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n" };
      return { ok: true, text: async () => "#EXTM3U\n#EXTINF:6,\nseg1.ts\n" };
    });

    const channel = await resolveChannel("c7", { Id: "c7", Name: "Seven", Type: "TvChannel", Path: "", CurrentProgram: null });

    expect(channel.CurrentProgram).toEqual({ Id: "ext:c7:1", Name: "Late Film", ChannelId: "c7", OfficialRating: "PG", Genres: ["Movie"] });
  });

  it("opens a channel whose source is not a manifest on the server", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-8",
        MediaSources: [
          {
            Id: "ms-8",
            Container: "ts",
            Path: "http://172.17.0.2:8096/LiveTv/LiveStreamFiles/abc/stream.ts",
            IsInfiniteStream: true,
            SupportsDirectPlay: true,
            LiveStreamId: "ls-8",
            MediaStreams: [],
          },
        ],
      }),
    });
    const info = { MediaSources: [{ Id: "ms-8", Protocol: "Http", Path: "http://tuner.local:5004/auto/v8", IsInfiniteStream: true }] };

    const channel = await resolveChannel("c8", { Id: "c8", Name: "Eight", Type: "TvChannel", Path: "" }, { info });

    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${SERVER}/Items/c8/PlaybackInfo?UserId=test-user-id`);
    expect(init.method).toBe("POST");
    expect(channel.LiveStreamId).toBe("ls-8");
  });

  it("reads the server's relay even when the server turned direct play off for the tuner", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-11",
        MediaSources: [
          {
            Id: "ms-11",
            Container: "ts",
            Protocol: "Http",
            Path: "http://172.18.0.2:8096/LiveTv/LiveStreamFiles/abc/stream.ts",
            SupportsDirectPlay: false,
            SupportsTranscoding: true,
            TranscodingUrl: "/videos/c11/master.m3u8?LiveStreamId=ls-11",
            LiveStreamId: "ls-11",
            MediaStreams: [],
          },
        ],
      }),
    });

    const channel = await openChannel("c11", { Id: "c11", Name: "Eleven", Type: "TvChannel", Path: "" });

    expect(channel.liveStreamUrl).toBe(`${SERVER}/LiveTv/LiveStreamFiles/abc/stream.ts?ApiKey=test-api-key`);
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(1);
  });

  it("opens every channel uncapped whatever the Streaming Quality pick: the server never re-encodes one", async () => {
    const answer = () => ({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-12",
        MediaSources: [
          {
            Id: "ms-12",
            Container: "ts",
            Path: "http://172.18.0.2:8096/LiveTv/LiveStreamFiles/abc/stream.ts",
            SupportsDirectPlay: true,
            SupportsTranscoding: true,
            TranscodingUrl: "/videos/c12/master.m3u8?LiveStreamId=ls-12",
            LiveStreamId: "ls-12",
            MediaStreams: [],
          },
        ],
      }),
    });
    const baseConfig: Record<string, string> = {
      jellyfin_server_url: SERVER,
      jellyfin_api_key: "test-api-key",
      jellyfin_user_id: "test-user-id",
      jellyfin_device_id: "test-device-id",
      app_video_quality: "3",
    };
    mockSecureStore.getItemAsync.mockImplementation((key: string) => Promise.resolve(baseConfig[key] || null));
    (global.fetch as jest.Mock).mockResolvedValueOnce(answer());

    await openChannel("c12", { Id: "c12", Name: "Twelve", Type: "TvChannel", Path: "" });
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body.MaxStreamingBitrate).toBe(200_000_000);
    expect(body.DeviceProfile.MaxStreamingBitrate).toBe(200_000_000);
    expect(body.DeviceProfile.MaxStaticBitrate).toBe(200_000_000);
  });

  it("gives an open the extended budget: the server probes the origin first", async () => {
    jest.useFakeTimers();
    try {
      (global.fetch as jest.Mock).mockImplementation(
        (_url: string, init: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })))),
      );
      const channel = { Id: "c9", Name: "Nine", Type: "TvChannel", Path: "" };
      const watch = (open: Promise<unknown>) => {
        const state = { settled: false, error: "" };
        open.catch((error: Error) => {
          state.settled = true;
          state.error = error.name;
        });
        return state;
      };

      const first = watch(openChannel("c9", channel, { quiet: true }));
      await jest.advanceTimersByTimeAsync(29_999);
      expect(first.settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(first).toEqual({ settled: true, error: "AbortError" });
    } finally {
      jest.useRealTimers();
    }
  });

  it("records every open the server counts and forgets it when the close is answered", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        PlaySessionId: "ps-60",
        MediaSources: [{ Id: "ms-60", Container: "ts", SupportsDirectPlay: true, LiveStreamId: "ls-60", Path: "http://172.17.0.2:8096/LiveTv/LiveStreamFiles/ls-60/stream.ts" }],
      }),
    });
    await openChannel("c60", { Id: "c60", Name: "Sixty", Type: "TvChannel", Path: "" });
    expect(recordOpen).toHaveBeenCalledWith("ls-60", { server: SERVER, deviceId: "test-device-id" });

    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 404 });
    await closeLiveStream("ls-60");
    expect(recordClose).toHaveBeenCalledWith("ls-60");

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("offline"));
    await closeLiveStream("ls-61");
    expect(recordClose).not.toHaveBeenCalledWith("ls-61");
  });

  it("closes an open the server completes after the device stopped waiting for it", async () => {
    jest.useFakeTimers();
    try {
      let land: (response: unknown) => void = () => {};
      (global.fetch as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (land = resolve))).mockResolvedValue({ ok: true });
      const open = openChannel("c90", { Id: "c90", Name: "Ninety", Type: "TvChannel", Path: "" }, { quiet: true }).catch((error: Error) => error.name);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await open).toBe("AbortError");
      land({ ok: true, json: async () => ({ MediaSources: [{ Id: "ms-90", LiveStreamId: "ls-90", Path: "/LiveTv/LiveStreamFiles/ls-90/stream.ts" }] }) });
      await jest.advanceTimersByTimeAsync(0);
      const closes = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/LiveStreams/Close"));
      expect(closes).toEqual([`${SERVER}/LiveStreams/Close?liveStreamId=ls-90`]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("opens a channel again only once the open the device gave up on has landed and been closed", async () => {
    jest.useFakeTimers();
    try {
      let land: (response: unknown) => void = () => {};
      (global.fetch as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (land = resolve))).mockResolvedValue({ ok: true, json: async () => ({ MediaSources: [] }) });
      const channel = { Id: "c92", Name: "Ninety-two", Type: "TvChannel", Path: "" };
      const first = openChannel("c92", channel, { quiet: true }).catch((error: Error) => error.name);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await first).toBe("AbortError");
      const second = openChannel("c92", channel, { quiet: true }).catch(() => "done");
      await jest.advanceTimersByTimeAsync(0);
      const urls = () => (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
      expect(urls().filter((url) => url.includes("/Items/c92/PlaybackInfo"))).toHaveLength(1);
      land({ ok: true, json: async () => ({ MediaSources: [{ Id: "ms-92", LiveStreamId: "ls-92", Path: "/LiveTv/LiveStreamFiles/ls-92/stream.ts" }] }) });
      await jest.advanceTimersByTimeAsync(0);
      await second;
      expect(urls().filter((url) => url.includes("/Items/c92/PlaybackInfo"))).toHaveLength(2);
      expect(urls().indexOf(`${SERVER}/LiveStreams/Close?liveStreamId=ls-92`)).toBeLessThan(urls().lastIndexOf(`${SERVER}/Items/c92/PlaybackInfo?UserId=test-user-id`));
    } finally {
      jest.useRealTimers();
    }
  });

  it("opens a channel again only once its last open's close has been answered", async () => {
    const opened = {
      ok: true,
      json: async () => ({ MediaSources: [{ Id: "ms-81", Container: "ts", SupportsDirectPlay: true, LiveStreamId: "ls-81", Path: "/LiveTv/LiveStreamFiles/ls-81/stream.ts" }] }),
    };
    (global.fetch as jest.Mock).mockResolvedValueOnce(opened);
    const channel = { Id: "c81", Name: "Eighty-one", Type: "TvChannel", Path: "" };
    await openChannel("c81", channel);
    let answerClose: (response: unknown) => void = () => {};
    (global.fetch as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (answerClose = resolve))).mockResolvedValueOnce(opened);
    void closeLiveStream("ls-81");
    const reopen = openChannel("c81", channel);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    const urls = () => (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
    expect(urls().filter((url) => url.includes("/Items/c81/PlaybackInfo"))).toHaveLength(1);
    answerClose({ ok: true });
    await reopen;
    expect(urls().filter((url) => url.includes("/Items/c81/PlaybackInfo"))).toHaveLength(2);
    expect(urls().indexOf(`${SERVER}/LiveStreams/Close?liveStreamId=ls-81`)).toBeLessThan(urls().lastIndexOf(`${SERVER}/Items/c81/PlaybackInfo?UserId=test-user-id`));
  });

  it("closes an open on the server that made it after a switch to another", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ MediaSources: [{ Id: "ms-64", Container: "ts", SupportsDirectPlay: true, LiveStreamId: "ls-64", Path: "/LiveTv/LiveStreamFiles/ls-64/stream.ts" }] }),
    });
    await openChannel("c64", { Id: "c64", Name: "Sixty-four", Type: "TvChannel", Path: "" });
    const switched: Record<string, string> = { jellyfin_server_url: "http://127.0.0.1:18096", jellyfin_api_key: "other-key", jellyfin_user_id: "other-user", jellyfin_device_id: "test-device-id" };
    mockSecureStore.getItemAsync.mockImplementation((key: string) => Promise.resolve(switched[key] || null));
    await refreshConfig();

    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true });
    await closeLiveStream("ls-64");
    const [url, init] = (global.fetch as jest.Mock).mock.calls.at(-1);
    expect(url).toBe(`${SERVER}/LiveStreams/Close?liveStreamId=ls-64`);
    expect(init.headers.Authorization).toContain('Token="test-api-key"');
    expect(recordedOpens()).toEqual({});
  });

  it("releases the open that went through beside a channel fetch that failed", async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          MediaSources: [{ Id: "ms-62", Container: "ts", SupportsDirectPlay: true, LiveStreamId: "ls-62", Path: "http://172.17.0.2:8096/LiveTv/LiveStreamFiles/ls-62/stream.ts" }],
        }),
      })
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValueOnce({ ok: true });
    await expect(openChannel("c62")).rejects.toThrow("Request timed out");
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    const closes = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/LiveStreams/Close"));
    expect(closes).toEqual([`${SERVER}/LiveStreams/Close?liveStreamId=ls-62`]);
    expect(recordOpen).not.toHaveBeenCalledWith("ls-62", expect.anything());
  });

  it("throws the channel fetch's failure before the open answers, and releases the open when it lands", async () => {
    let land!: (response: unknown) => void;
    (global.fetch as jest.Mock)
      .mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValueOnce({ ok: true });
    await expect(openChannel("c63")).rejects.toThrow("Request timed out");
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/LiveStreams/Close"))).toEqual([]);
    land({ ok: true, json: async () => ({ MediaSources: [{ Id: "ms-63", Container: "ts", SupportsDirectPlay: true, LiveStreamId: "ls-63", Path: "/LiveTv/LiveStreamFiles/ls-63/stream.ts" }] }) });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/LiveStreams/Close"))).toEqual([`${SERVER}/LiveStreams/Close?liveStreamId=ls-63`]);
  });

  it("keeps the records of a previous run when the credentials cannot be read", async () => {
    recordOpen("ls-72", { server: SERVER, deviceId: "test-device-id" });
    mockSecureStore.getItemAsync.mockRejectedValue(new Error("keychain locked"));
    await refreshConfig();
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });
    await closeLeftoverOpens();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(recordedOpens()).toEqual({ "ls-72": { server: SERVER, deviceId: "test-device-id" } });
  });

  it("closes the opens a previous run left on the signed-in server and forgets those no saved account reaches", async () => {
    recordOpen("ls-70", { server: SERVER, deviceId: "test-device-id" });
    recordOpen("ls-71", { server: "http://elsewhere:8096", deviceId: "other" });
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });
    await closeLeftoverOpens();
    const closes = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/LiveStreams/Close"));
    expect(closes).toEqual([`${SERVER}/LiveStreams/Close?liveStreamId=ls-70`]);
    expect(recordedOpens()).toEqual({});
  });

  it("keeps the record of an open the server answered 5xx for, and sends the close again from the next foreground", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ MediaSources: [{ Id: "ms-80", Container: "ts", SupportsDirectPlay: true, LiveStreamId: "ls-80", Path: "/LiveTv/LiveStreamFiles/ls-80/stream.ts" }] }),
    });
    await openChannel("c80", { Id: "c80", Name: "Eighty", Type: "TvChannel", Path: "" });
    // An open this run still plays is never swept.
    (global.fetch as jest.Mock).mockClear();
    await closeLeftoverOpens();
    expect(global.fetch).not.toHaveBeenCalled();
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 503 });
    await closeLiveStream("ls-80");
    expect(recordClose).not.toHaveBeenCalledWith("ls-80");
    // The refused close leaves the record; the foreground pass sends it again and a 204 ends it.
    (global.fetch as jest.Mock).mockClear();
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 204 });
    await closeLeftoverOpens();
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain("/LiveStreams/Close?liveStreamId=ls-80");
    expect(recordClose).toHaveBeenCalledWith("ls-80");
  });

  it("logs how many leftover opens are still held after a close no server answered", async () => {
    const info = jest.spyOn(logger, "info");
    recordOpen("ls-95", { server: SERVER, deviceId: "test-device-id" });
    recordOpen("ls-96", { server: SERVER, deviceId: "test-device-id" });
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 204 }).mockRejectedValueOnce(new Error("Network request failed"));
    await closeLeftoverOpens();
    expect(info).toHaveBeenCalledWith("Live opens left by a previous run", { service: "LiveTv", count: 2, kept: 1 });
    expect(recordedOpens()).toEqual({ "ls-96": { server: SERVER, deviceId: "test-device-id" } });
    info.mockRestore();
  });

  it("closes an open left on another server with that account's saved token", async () => {
    recordOpen("ls-90", { server: "http://elsewhere:8096", deviceId: "other-device" });
    mockAccounts.splice(0, mockAccounts.length, { serverUrl: "http://elsewhere:8096/", serverId: "srv2", userId: "u2", deviceId: "other-device" });
    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const values: Record<string, string> = {
        jellyfin_server_url: SERVER,
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
        jellyfin_account_token_srv2_u2: "tok-2",
      };
      return Promise.resolve(values[key] || null);
    });
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, status: 204 });
    await closeLeftoverOpens();
    mockAccounts.length = 0;
    const [url, init] = (global.fetch as jest.Mock).mock.calls.find(([u]) => String(u).includes("/LiveStreams/Close"))!;
    expect(url).toBe("http://elsewhere:8096/LiveStreams/Close?liveStreamId=ls-90");
    expect(init.headers.Authorization).toContain('DeviceId="other-device"');
    expect(init.headers.Authorization).toContain('Token="tok-2"');
    expect(recordedOpens()).toEqual({});
  });

  it("closes a live stream by query parameter and swallows failures", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true });
    await closeLiveStream("ls-1");
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${SERVER}/LiveStreams/Close?liveStreamId=ls-1`);
    expect(init.method).toBe("POST");

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("offline"));
    await expect(closeLiveStream("ls-2")).resolves.toBeUndefined();

    await closeLiveStream(null);
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
  });
});

describe("guide and DVR calls", () => {
  const mockSecureStore = require("expo-secure-store");
  const {
    cancelSeriesTimer,
    cancelTimer,
    createSeriesTimer,
    createTimer,
    fetchGuideHorizon,
    fetchGuidePrograms,
    fetchLiveTvManagement,
    fetchProgram,
    fetchRecordings,
    fetchSeriesTimers,
    fetchTimerDefaults,
    fetchTimers,
  } = require("../jellyfinApi");

  beforeEach(async () => {
    global.fetch = jest.fn();
    mockSecureStore.getItemAsync.mockImplementation((key: string) => {
      const mockConfig: Record<string, string> = {
        jellyfin_server_url: SERVER,
        jellyfin_api_key: "test-api-key",
        jellyfin_user_id: "test-user-id",
        jellyfin_device_id: "test-device-id",
      };
      return Promise.resolve(mockConfig[key] || null);
    });
    await refreshConfig();
  });

  const ok = (payload: unknown) => (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => payload });

  it("asks for the window's programs by start time, images on and user data off", async () => {
    ok({ Items: [{ Id: "p1", Name: "News", ChannelId: "c1" }] });
    const programs = await fetchGuidePrograms({ channelIds: ["c1", "c2"], startMs: Date.UTC(2026, 8, 12, 4), endMs: Date.UTC(2026, 8, 12, 10) });
    expect(programs).toEqual([{ Id: "p1", Name: "News", ChannelId: "c1" }]);
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${SERVER}/LiveTv/Programs`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      UserId: "test-user-id",
      ChannelIds: ["c1", "c2"],
      MinEndDate: "2026-09-12T04:00:00.000Z",
      MaxStartDate: "2026-09-12T10:00:00.000Z",
      SortBy: ["StartDate"],
      EnableImages: true,
      EnableUserData: false,
      EnableTotalRecordCount: false,
      Fields: ["ChannelInfo", "Genres", "PrimaryImageAspectRatio"],
    });
  });

  it("leaves the channel filter out when every channel is wanted", async () => {
    ok({ Items: [] });
    await fetchGuidePrograms({ channelIds: [], startMs: 0, endMs: 1 });
    expect(JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body)).not.toHaveProperty("ChannelIds");
  });

  it("reads where the guide ends off its last program's start, one item sorted last first", async () => {
    ok({ Items: [{ Id: "last", StartDate: "2026-10-17T23:30:00.000Z" }] });
    await expect(fetchGuideHorizon()).resolves.toBe(Date.parse("2026-10-17T23:30:00.000Z"));
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${SERVER}/LiveTv/Programs`);
    expect(JSON.parse(init.body)).toEqual({
      UserId: "test-user-id",
      SortBy: ["StartDate"],
      SortOrder: ["Descending"],
      Limit: 1,
      EnableImages: false,
      EnableUserData: false,
      EnableTotalRecordCount: false,
      Fields: [],
    });
    ok({ Items: [] });
    await expect(fetchGuideHorizon()).resolves.toBeNull();
  });

  it("reads one program and the finished recordings", async () => {
    ok({ Id: "p3", Name: "Movie" });
    expect(await fetchProgram("p3")).toEqual({ Id: "p3", Name: "Movie" });
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(`${SERVER}/LiveTv/Programs/p3?userId=test-user-id&fields=PrimaryImageAspectRatio`);

    ok({ Items: [{ Id: "r1" }], TotalRecordCount: 1 });
    expect(await fetchRecordings()).toEqual({ items: [{ Id: "r1" }], total: 1 });
    expect((global.fetch as jest.Mock).mock.calls[1][0]).toContain(`${SERVER}/LiveTv/Recordings?userId=test-user-id`);
  });

  it("creates a timer or a series rule from the same defaults and cancels either by id", async () => {
    ok({ ProgramId: "p1", Name: "News", Type: "SeriesTimer" });
    const defaults = await fetchTimerDefaults("p1");
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(`${SERVER}/LiveTv/Timers/Defaults?programId=p1`);

    ok(undefined);
    await createTimer(defaults);
    expect((global.fetch as jest.Mock).mock.calls[1][0]).toBe(`${SERVER}/LiveTv/Timers`);
    expect((global.fetch as jest.Mock).mock.calls[1][1].method).toBe("POST");
    expect(JSON.parse((global.fetch as jest.Mock).mock.calls[1][1].body)).toEqual(defaults);

    ok(undefined);
    await createSeriesTimer(defaults);
    expect((global.fetch as jest.Mock).mock.calls[2][0]).toBe(`${SERVER}/LiveTv/SeriesTimers`);

    ok(undefined);
    await cancelTimer("t1");
    expect((global.fetch as jest.Mock).mock.calls[3][0]).toBe(`${SERVER}/LiveTv/Timers/t1`);
    expect((global.fetch as jest.Mock).mock.calls[3][1].method).toBe("DELETE");

    ok(undefined);
    await cancelSeriesTimer("s1");
    expect((global.fetch as jest.Mock).mock.calls[4][0]).toBe(`${SERVER}/LiveTv/SeriesTimers/s1`);
    expect((global.fetch as jest.Mock).mock.calls[4][1].method).toBe("DELETE");
  });

  it("refreshes the recordings library while Jellyfin finalizes a stopped file and again after verification", async () => {
    jest.useFakeTimers();
    const changed = jest.fn();
    const unsubscribe = subscribeRecordingsChange(changed);
    try {
      ok(undefined);
      ok({ Items: [] });
      const stopped = cancelTimer("123tv", undefined, true);
      await jest.advanceTimersByTimeAsync(0);
      expect(changed).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(changed).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(10_000);
      await stopped;
      expect(changed).toHaveBeenCalledTimes(3);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      jest.useRealTimers();
    }
  });

  it("checks after FFmpeg shutdown and cancels only the same timer requeued one minute later", async () => {
    jest.useFakeTimers();
    try {
      const retry = { Id: "ncis", Status: "New", StartDate: new Date(Date.now() + 70_000).toISOString() };
      const other = { ...retry, Id: "another" };
      ok(undefined);
      ok({ Items: [other, retry] });
      ok(undefined);
      ok({ Items: [other] });
      const stopped = cancelTimer("ncis", undefined, true);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2_000);
      await stopped;
      expect((global.fetch as jest.Mock).mock.calls.filter(([, init]) => init.method === "DELETE").map(([url]) => url)).toEqual([`${SERVER}/LiveTv/Timers/ncis`, `${SERVER}/LiveTv/Timers/ncis`]);
      expect(global.fetch).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it("reports a still-running timer without stopping a new live session again", async () => {
    jest.useFakeTimers();
    try {
      ok(undefined);
      ok({ Items: [{ Id: "ncis", Status: "InProgress" }] });
      const result = expect(cancelTimer("ncis", "item")).rejects.toThrow("still lists");
      await jest.advanceTimersByTimeAsync(12_000);
      await result;
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("lists timers and series rules", async () => {
    ok({ Items: [{ Id: "t1", Name: "News", StartDate: "2026-09-12T02:30:00Z", EndDate: "2026-09-12T04:30:00Z", Status: "InProgress" }] });
    expect(await fetchTimers()).toHaveLength(1);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(`${SERVER}/LiveTv/Timers`);
    ok({ Items: [{ Id: "s1", Name: "Cartoons" }] });
    expect(await fetchSeriesTimers()).toEqual([{ Id: "s1", Name: "Cartoons" }]);
    expect((global.fetch as jest.Mock).mock.calls[1][0]).toBe(`${SERVER}/LiveTv/SeriesTimers`);
  });

  it("surfaces a refused request", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await expect(fetchTimers()).rejects.toThrow();
  });

  it("reads the recording permission off the account policy", async () => {
    ok({ Policy: { EnableLiveTvAccess: true, EnableLiveTvManagement: false } });
    expect(await fetchLiveTvManagement()).toBe(false);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(`${SERVER}/Users/Me`);
    ok({ Policy: { EnableLiveTvManagement: true } });
    expect(await fetchLiveTvManagement()).toBe(true);
    ok({});
    expect(await fetchLiveTvManagement()).toBe(false);
  });
});
