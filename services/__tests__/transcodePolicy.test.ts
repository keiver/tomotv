/** The server transcoding predicates: the item's server permission, capped by the device level. */
import { alwaysConverts, alwaysQualityIndex, linkRungsAllowed, serverTranscodeAllowed, serverTranscodeBlock } from "@/services/transcodePolicy";
import { updateUiPreferences } from "@/services/uiPreferences";
import type { JellyfinVideoItem } from "@/types/jellyfin";

jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const item = (supportsTranscoding?: boolean) => ({ Id: "a", MediaSources: [{ Id: "a", SupportsTranscoding: supportsTranscoding }] }) as JellyfinVideoItem;

describe("transcodePolicy", () => {
  afterEach(() => updateUiPreferences({ serverTranscoding: "linkOrFile" }));

  it("starts at Only for unsupported files: the server for files, never for the link", () => {
    expect(serverTranscodeAllowed(item(true))).toBe(true);
    expect(linkRungsAllowed(item(true))).toBe(false);
  });

  it("allows everything the server allows at When needed, and nothing the server forbids", () => {
    updateUiPreferences({ serverTranscoding: "linkOrFile" });
    expect(serverTranscodeAllowed(item(true))).toBe(true);
    expect(linkRungsAllowed(item(true))).toBe(true);
    expect(serverTranscodeAllowed(item(undefined))).toBe(true);
    expect(serverTranscodeAllowed(item(false))).toBe(false);
    expect(linkRungsAllowed(item(false))).toBe(false);
    expect(serverTranscodeAllowed(null)).toBe(true);
  });

  it("keeps the server for files the device cannot play but never for the link at fileOnly", () => {
    updateUiPreferences({ serverTranscoding: "fileOnly" });
    expect(serverTranscodeAllowed(item(true))).toBe(true);
    expect(linkRungsAllowed(item(true))).toBe(false);
    expect(serverTranscodeAllowed(item(false))).toBe(false);
  });

  it("asks the server for nothing at never, whatever the server allows", () => {
    updateUiPreferences({ serverTranscoding: "never" });
    expect(serverTranscodeAllowed(item(true))).toBe(false);
    expect(linkRungsAllowed(item(true))).toBe(false);
    expect(serverTranscodeAllowed(null)).toBe(false);
  });

  describe("at Always", () => {
    const sized = (Width?: number, Height?: number, supportsTranscoding = true) => ({ ...item(supportsTranscoding), MediaStreams: [{ Type: "Video", Index: 0, Width, Height }] }) as JellyfinVideoItem;

    it("allows what When needed allows", () => {
      updateUiPreferences({ serverTranscoding: "always" });
      expect(serverTranscodeAllowed(item(true))).toBe(true);
      expect(linkRungsAllowed(item(true))).toBe(true);
      expect(linkRungsAllowed(item(false))).toBe(false);
    });

    it.each([
      [3, 3840, 2160],
      [3, 1920, 1080],
      [3, 1080, 1920],
      [3, 640, 360],
      [2, 1280, 720],
      [2, 854, 480],
      [0, 720, 480],
      [0, 320, 240],
    ] as const)("quality %i: the server converts a %ix%i video", (alwaysQuality, width, height) => {
      updateUiPreferences({ serverTranscoding: "always", alwaysQuality });
      expect(alwaysQualityIndex()).toBe(alwaysQuality);
      expect(alwaysConverts(sized(width, height))).toBe(true);
    });

    it("converts an HDR video under the quality and a video of unknown size", () => {
      updateUiPreferences({ serverTranscoding: "always", alwaysQuality: 3 });
      const hdr = { ...item(true), MediaStreams: [{ Type: "Video", Index: 0, Codec: "hevc", Width: 1280, Height: 720, VideoRangeType: "HDR10" }] } as JellyfinVideoItem;
      expect(alwaysConverts(hdr)).toBe(true);
      expect(alwaysConverts(sized())).toBe(true);
    });

    it("converts nothing without a video stream, without permission, or at another level", () => {
      updateUiPreferences({ serverTranscoding: "always", alwaysQuality: 3 });
      expect(alwaysConverts(item(true))).toBe(false);
      expect(alwaysConverts({ ...item(true), MediaStreams: [{ Type: "Audio", Index: 0 }] } as JellyfinVideoItem)).toBe(false);
      expect(alwaysConverts(sized(3840, 2160, false))).toBe(false);
      expect(alwaysConverts(null)).toBe(false);
      for (const serverTranscoding of ["linkOrFile", "fileOnly", "never"] as const) {
        updateUiPreferences({ serverTranscoding });
        expect(alwaysQualityIndex()).toBeNull();
        expect(alwaysConverts(sized(3840, 2160))).toBe(false);
      }
    });
  });

  it("names the account when the server forbids it, whatever the device level", () => {
    expect(serverTranscodeBlock(item(true))).toBeNull();
    expect(serverTranscodeBlock(item(false))).toBe("account");
    updateUiPreferences({ serverTranscoding: "never" });
    expect(serverTranscodeBlock(item(false))).toBe("account");
    expect(serverTranscodeBlock(item(true))).toBe("device");
    updateUiPreferences({ serverTranscoding: "fileOnly" });
    expect(serverTranscodeBlock(item(true))).toBeNull();
  });
});
