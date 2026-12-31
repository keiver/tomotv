/** The server transcoding predicates: the item's server permission, capped by the device level. */
import { alwaysQualityIndex, exceedsAlwaysQuality, linkRungsAllowed, serverTranscodeAllowed, serverTranscodeBlock } from "@/services/transcodePolicy";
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
      [3, 3840, 2160, true],
      [3, 3840, 1600, true],
      [3, 1920, 1080, false],
      [3, 1080, 1920, false],
      [3, 2160, 3840, true],
      [2, 1920, 800, true],
      [2, 1440, 1080, true],
      [2, 1280, 720, false],
      [0, 720, 576, true],
      [0, 720, 480, false],
    ] as const)("quality %i: a %ix%i video is above it: %s", (alwaysQuality, width, height, above) => {
      updateUiPreferences({ serverTranscoding: "always", alwaysQuality });
      expect(alwaysQualityIndex()).toBe(alwaysQuality);
      expect(exceedsAlwaysQuality(sized(width, height))).toBe(above);
    });

    it("holds nothing with no size, no permission, or at another level", () => {
      updateUiPreferences({ serverTranscoding: "always", alwaysQuality: 3 });
      expect(exceedsAlwaysQuality(sized())).toBe(false);
      expect(exceedsAlwaysQuality(sized(3840, 2160, false))).toBe(false);
      for (const serverTranscoding of ["linkOrFile", "fileOnly", "never"] as const) {
        updateUiPreferences({ serverTranscoding });
        expect(alwaysQualityIndex()).toBeNull();
        expect(exceedsAlwaysQuality(sized(3840, 2160))).toBe(false);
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
