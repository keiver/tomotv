import { boundsOpen, HDR_FIRST_REQUEST_GRACE_MS, HDR_OPEN_REFUSAL_CODES, isHdrCopyRefusal, isHdrSource, shouldFlattenHdr, watchHdrRefusal } from "@/hooks/videoPlayback/hdrFlatten";
import { PLAYBACK_ERROR_IDS } from "@/utils/errorIds";
import type { JellyfinVideoItem } from "@/types/jellyfin";

const withVideo = (video: Record<string, unknown>) => ({ MediaStreams: [{ Type: "Video", ...video }] }) as unknown as JellyfinVideoItem;

describe("isHdrSource", () => {
  it("is HDR10, Dolby Vision and HLG video, never SDR or a missing video", () => {
    expect(isHdrSource(withVideo({ VideoRangeType: "HDR10" }))).toBe(true);
    expect(isHdrSource(withVideo({ VideoRangeType: "DOVIWithHDR10" }))).toBe(true);
    expect(isHdrSource(withVideo({ VideoRangeType: "HLG" }))).toBe(true);
    expect(isHdrSource(withVideo({ VideoRangeType: "SDR" }))).toBe(false);
    expect(isHdrSource({ MediaStreams: [] } as unknown as JellyfinVideoItem)).toBe(false);
    expect(isHdrSource(null)).toBe(false);
  });
});

describe("isHdrCopyRefusal", () => {
  it("is the open deadline", () => {
    expect(isHdrCopyRefusal({ errorId: PLAYBACK_ERROR_IDS.OPEN_TIMEOUT })).toBe(true);
  });

  it("is AVPlayer refusing the open with the codes an Apple TV on an SDR screen gave", () => {
    for (const code of HDR_OPEN_REFUSAL_CODES) expect(isHdrCopyRefusal({ code, domain: "AVFoundationErrorDomain" })).toBe(true);
    expect(HDR_OPEN_REFUSAL_CODES).toEqual([-11868, -12927]);
  });

  it("is not a stalled segment, a network error or nothing", () => {
    expect(isHdrCopyRefusal({ code: -12889, domain: "CoreMediaErrorDomain" })).toBe(false);
    expect(isHdrCopyRefusal({ errorString: "The Internet connection appears to be offline" })).toBe(false);
    expect(isHdrCopyRefusal(undefined)).toBe(false);
    expect(isHdrCopyRefusal("failed")).toBe(false);
  });
});

describe("shouldFlattenHdr", () => {
  const refused = { errorId: PLAYBACK_ERROR_IDS.OPEN_TIMEOUT };
  const base = { live: false, engineLane: true, hdrCopy: true, error: refused };

  it("restarts a refused copy of an HDR source on the engine", () => {
    expect(shouldFlattenHdr(base)).toBe(true);
  });

  it("does nothing once the picture is flattened, off the engine, or for a channel", () => {
    expect(shouldFlattenHdr({ ...base, hdrCopy: false })).toBe(false);
    expect(shouldFlattenHdr({ ...base, engineLane: false })).toBe(false);
    expect(shouldFlattenHdr({ ...base, live: true })).toBe(false);
  });

  it("does nothing for an error that is not a refusal", () => {
    expect(shouldFlattenHdr({ ...base, error: { code: -12889 } })).toBe(false);
  });
});

describe("boundsOpen", () => {
  const base = { live: false, gateway: false, mode: "localRemux" as const, linkHeld: true, engineProven: false };

  it("waits out a slow open on the engine over a link the server cannot relieve", () => {
    expect(boundsOpen(base)).toBe(false);
  });

  it("bounds it once the engine produced its first segment in realtime: the player is what did not open", () => {
    expect(boundsOpen({ ...base, engineProven: true })).toBe(true);
  });

  it("keeps bounding what it always bounded", () => {
    expect(boundsOpen({ ...base, linkHeld: false })).toBe(true);
    expect(boundsOpen({ ...base, live: true })).toBe(true);
    expect(boundsOpen({ ...base, mode: "direct", linkHeld: false })).toBe(true);
    expect(boundsOpen({ ...base, mode: "transcode", linkHeld: false })).toBe(false);
    expect(boundsOpen({ ...base, mode: "transcode", gateway: true, linkHeld: false })).toBe(true);
  });
});

describe("watchHdrRefusal", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("calls back once the grace passes after the media playlist with no video request", () => {
    const refused = jest.fn();
    const watch = watchHdrRefusal(refused);
    watch.stage("media_playlist_served");
    jest.advanceTimersByTime(HDR_FIRST_REQUEST_GRACE_MS - 1);
    expect(refused).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the player asks for the init or a segment, even after the playlist", () => {
    const refused = jest.fn();
    const watch = watchHdrRefusal(refused);
    watch.stage("media_playlist_served");
    watch.stage("first_media_request");
    jest.advanceTimersByTime(HDR_FIRST_REQUEST_GRACE_MS * 2);
    expect(refused).not.toHaveBeenCalled();
  });

  it("does not start on a request that came first, or on another stage", () => {
    const refused = jest.fn();
    const watch = watchHdrRefusal(refused);
    watch.stage("first_media_request");
    watch.stage("media_playlist_served");
    watch.stage("open_input");
    jest.advanceTimersByTime(HDR_FIRST_REQUEST_GRACE_MS * 2);
    expect(refused).not.toHaveBeenCalled();
  });

  it("can be cancelled", () => {
    const refused = jest.fn();
    const watch = watchHdrRefusal(refused);
    watch.stage("media_playlist_served");
    watch.cancel();
    jest.advanceTimersByTime(HDR_FIRST_REQUEST_GRACE_MS * 2);
    expect(refused).not.toHaveBeenCalled();
  });
});
