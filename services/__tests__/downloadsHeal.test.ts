/**
 * The heal sweep: downloads that finished before this build could rewrap them get rewrapped
 * on a later launch, without the user asking or noticing.
 *
 * This is what makes a decline safe. A build with no subtitle encoder refuses every file
 * carrying subtitles, and those files have to convert themselves once the encoder ships
 * rather than staying on the slow path for the life of the download.
 */

jest.mock("expo-file-system", () => require("./fakeFileSystem"));
let mockManifestWriteFails = false;
jest.mock("expo-file-system/legacy", () => ({
  writeAsStringAsync: async (uri: string, content: string) => {
    if (mockManifestWriteFails) throw new Error("no space left on device");
    const { File: FakeFile } = require("./fakeFileSystem");
    new FakeFile(uri).write(content);
  },
}));

const mockRepackage = jest.fn();

jest.mock("react-native", () => ({
  NativeComponentRegistry: { get: (name: string) => name },
  Platform: { OS: "ios", isTV: false },
  NativeModules: {
    FileAttributes: { setExcludedFromBackup: jest.fn(async () => null) },
    LocalRemuxer: {
      repackageDownload: (config: unknown) => mockRepackage(config),
      cancelRepackage: jest.fn(async (_itemId: string) => null),
    },
  },
}));

jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/services/jellyfin/session", () => ({
  getConfig: jest.fn(async () => ({ server: "https://jf", apiKey: "key", userId: "u", deviceId: "d" })),
  getAuthHeader: jest.fn(() => 'MediaBrowser Token="key"'),
}));
jest.mock("@/services/jellyfin/constants", () => ({ API_TIMEOUTS: { QUICK: 10000 } }));
jest.mock("@/services/jellyfin/http", () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: false })) }));
jest.mock("@/services/jellyfin/streamUrls", () => ({ getRemoteVideoStreamUrl: jest.fn(() => "https://jf/stream") }));
jest.mock("@/services/jellyfin/images", () => ({ getPosterUrl: jest.fn(() => "https://jf/poster"), hasPoster: jest.fn(() => false) }));
jest.mock("@/services/itemArtwork", () => ({ wantsPosterFrame: jest.fn(() => false) }));
jest.mock("@/services/localRemux", () => ({ requestPosterFrame: jest.fn(async () => null), cancelPosterFrame: jest.fn() }));
jest.mock("@/services/jellyfin/subtitles", () => ({ getRemoteSubtitleUrl: jest.fn(() => "https://jf/sub"), getTextSubtitleStreams: jest.fn(() => []) }));
jest.mock("@/services/lyrics/pipeline", () => ({ networkLyrics: jest.fn(async () => null) }));

import { File, Paths } from "expo-file-system";
import { downloadManager, HEAL_SETTLE_MS } from "@/services/downloads/manager";
import { manifestEntry, resetManifestCache } from "@/services/downloads/manifest";
import { ensureDownloadsRoot, ensureItemDirectory, manifestFile, mediaFile, repackagedFile, resolveItemFile, retaggedFile } from "@/services/downloads/paths";
import { setPlaybackHold } from "@/services/playbackHold";
import { fakeFs } from "./fakeFileSystem";

const ITEM = "held1";

/** A launch that finds one finished mkv nothing has rewrapped yet. */
async function seedReadyMkv(extra: Record<string, unknown> = {}): Promise<void> {
  await ensureDownloadsRoot();
  ensureItemDirectory(ITEM);
  mediaFile(ITEM, "mkv").write("0123456789");
  manifestFile().write(
    JSON.stringify({
      [ITEM]: {
        itemId: ITEM,
        fileUri: mediaFile(ITEM, "mkv").uri,
        artworkUri: null,
        bytesWritten: 10,
        totalBytes: 10,
        state: "ready",
        addedAt: 1,
        item: { Id: ITEM, Name: "Held", MediaSources: [{ Container: "mkv" }] },
        ...extra,
      },
    }),
  );
  resetManifestCache();
}

/** Detached from hydrate on purpose, and it waits out HEAL_SETTLE_MS after a release; timers are
 *  faked so the wait costs the suite nothing. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  jest.advanceTimersByTime(HEAL_SETTLE_MS);
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

describe("heal sweep", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    fakeFs.clear();
    mockManifestWriteFails = false;
    resetManifestCache();
    (downloadManager as any).hydrated = false;
    (downloadManager as any).hydrating = null;
    (Paths as unknown as { availableDiskSpace: number }).availableDiskSpace = 50 * 1024 * 1024 * 1024;
    setPlaybackHold("audio", false);
    setPlaybackHold("video", false);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // A queue resolves its file URLs once at start; a rewrap that deletes the source mid-queue
  // leaves every later track pointing at nothing, and the native player skips through them.
  it("waits for playback to let go before rewrapping, then finishes the pass", async () => {
    await seedReadyMkv();
    mockRepackage.mockImplementation(async () => {
      repackagedFile(ITEM).write("rewrapped");
      return { repackaged: true, subtitleStreamIndices: [] };
    });
    setPlaybackHold("audio", true);

    await downloadManager.hydrate();
    await settle();
    expect(mockRepackage).not.toHaveBeenCalled();
    expect(manifestEntry(ITEM)?.fileUri).toBe(mediaFile(ITEM, "mkv").uri);
    expect(manifestEntry(ITEM)?.state).toBe("ready");

    setPlaybackHold("audio", false);
    await settle();
    expect(mockRepackage).toHaveBeenCalledTimes(1);
    expect(manifestEntry(ITEM)?.fileUri).toBe(repackagedFile(ITEM).uri);
    expect(manifestEntry(ITEM)?.repackaged).toBe(true);
  });

  // An MP3 copied into MP4 opens as nothing at all, and the pass that wrote it deleted the
  // source, so the row reads ready over a file the player cannot start.
  it("re-downloads a rewrap that left nothing playable", async () => {
    const MP3 = "mp3item";
    await ensureDownloadsRoot();
    ensureItemDirectory(MP3);
    repackagedFile(MP3).write("dead mp4");
    manifestFile().write(
      JSON.stringify({
        [MP3]: {
          itemId: MP3,
          fileUri: repackagedFile(MP3).uri,
          artworkUri: null,
          bytesWritten: 8,
          totalBytes: 8,
          state: "ready",
          addedAt: 1,
          repackaged: true,
          item: { Id: MP3, Name: "Level Up", MediaSources: [{ Container: "mp3" }] },
        },
      }),
    );
    resetManifestCache();

    await downloadManager.hydrate();
    await settle();

    expect(repackagedFile(MP3).exists).toBe(false);
    expect(manifestEntry(MP3)?.fileUri).toBe(mediaFile(MP3, "mp3").uri);
    expect(manifestEntry(MP3)?.repackaged).toBeUndefined();
    expect(manifestEntry(MP3)?.state).not.toBe("ready");
    // Both counters describe the deleted MP4. Hydrate calls a transfer complete by measuring
    // the file against totalBytes, so a stale one marks a half-fetched track ready.
    expect(manifestEntry(MP3)?.bytesWritten).toBe(0);
    expect(manifestEntry(MP3)?.totalBytes).toBe(0);
    expect(mockRepackage).not.toHaveBeenCalled();
  });

  // The false positive that would cost real files: most MP3s carry cover art, declined the
  // rewrap on that PNG stream, and still hold the only copy of themselves.
  it("never touches an mp3 that kept its own container", async () => {
    const KEPT = "keptmp3";
    await ensureDownloadsRoot();
    ensureItemDirectory(KEPT);
    mediaFile(KEPT, "mp3").write("real audio");
    manifestFile().write(
      JSON.stringify({
        [KEPT]: {
          itemId: KEPT,
          fileUri: mediaFile(KEPT, "mp3").uri,
          artworkUri: null,
          bytesWritten: 10,
          totalBytes: 10,
          state: "ready",
          addedAt: 1,
          repackaged: false,
          repackageDeclined: true,
          item: { Id: KEPT, Name: "Has cover art", MediaSources: [{ Container: "mp3" }] },
        },
      }),
    );
    resetManifestCache();

    await downloadManager.hydrate();
    await settle();

    expect(mediaFile(KEPT, "mp3").exists).toBe(true);
    expect(manifestEntry(KEPT)?.state).toBe("ready");
    expect(manifestEntry(KEPT)?.fileUri).toBe(mediaFile(KEPT, "mp3").uri);
    expect(mockRepackage).not.toHaveBeenCalled();
  });

  it("rewraps a download an earlier build had to leave alone", async () => {
    await seedReadyMkv();
    mockRepackage.mockImplementation(async () => {
      repackagedFile(ITEM).write("rewrapped");
      return { repackaged: true, subtitleStreamIndices: [2] };
    });

    await downloadManager.hydrate();
    await settle();

    expect(mockRepackage).toHaveBeenCalledTimes(1);
    const entry = manifestEntry(ITEM);
    expect(entry?.repackaged).toBe(true);
    expect(entry?.state).toBe("ready");
    expect(entry?.fileUri).toBe(repackagedFile(ITEM).uri);
  });

  it("deletes the source only once the manifest on disk names the rewrap", async () => {
    await seedReadyMkv();
    mockRepackage.mockImplementation(async () => {
      repackagedFile(ITEM).write("rewrapped");
      return { repackaged: true, subtitleStreamIndices: [] };
    });
    const onDiskAtDelete: string[] = [];
    const remove = jest.spyOn(File.prototype, "delete").mockImplementation(function (this: File) {
      if (this.uri === mediaFile(ITEM, "mkv").uri) onDiskAtDelete.push(JSON.parse(manifestFile().textSync())[ITEM].fileUri);
      fakeFs.delete(this.uri);
    });

    await downloadManager.hydrate();
    await settle();
    remove.mockRestore();

    expect(onDiskAtDelete).toEqual([repackagedFile(ITEM).uri]);
    expect(mediaFile(ITEM, "mkv").exists).toBe(false);
    expect(manifestEntry(ITEM)?.replacedFileUri).toBeUndefined();
  });

  it("keeps the source when the manifest naming the rewrap could not be written, and the next launch plays", async () => {
    await seedReadyMkv();
    mockRepackage.mockImplementation(async () => {
      repackagedFile(ITEM).write("rewrapped");
      return { repackaged: true, subtitleStreamIndices: [] };
    });
    mockManifestWriteFails = true;

    await downloadManager.hydrate();
    await settle();

    expect(mediaFile(ITEM, "mkv").exists).toBe(true);
    expect(manifestEntry(ITEM)?.fileUri).toBe(repackagedFile(ITEM).uri);

    // The app dies here: the manifest on disk still names the mkv.
    mockManifestWriteFails = false;
    resetManifestCache();
    (downloadManager as any).hydrated = false;
    (downloadManager as any).hydrating = null;
    await downloadManager.hydrate();
    expect(mediaFile(ITEM, "mkv").exists).toBe(true);
    await settle();

    // The sweep rewraps it again, and with the manifest written the source goes.
    expect(manifestEntry(ITEM)?.state).toBe("ready");
    expect(resolveItemFile(ITEM, manifestEntry(ITEM)?.fileUri).exists).toBe(true);
    expect(mediaFile(ITEM, "mkv").exists).toBe(false);
  });

  it("removes the source a rewrap left behind when the app died after saving it", async () => {
    await seedReadyMkv({ fileUri: repackagedFile(ITEM).uri, repackaged: true, replacedFileUri: mediaFile(ITEM, "mkv").uri });
    repackagedFile(ITEM).write("rewrapped");

    await downloadManager.hydrate();
    await settle();

    expect(mediaFile(ITEM, "mkv").exists).toBe(false);
    expect(repackagedFile(ITEM).exists).toBe(true);
    expect(manifestEntry(ITEM)?.state).toBe("ready");
    expect(manifestEntry(ITEM)?.replacedFileUri).toBeUndefined();
  });

  it("counts a decline this build could undo, and leaves the file playable", async () => {
    await seedReadyMkv();
    mockRepackage.mockResolvedValue({ repackaged: false, reason: "this build has no mov_text encoder", permanent: false });

    await downloadManager.hydrate();
    await settle();

    const entry = manifestEntry(ITEM);
    expect(entry?.state).toBe("ready");
    expect(entry?.repackaged).toBe(false);
    // Unset, which is what keeps the next launch offering it to the sweep.
    expect(entry?.repackageDeclined).toBeUndefined();
    expect(entry?.repackageAttempts).toBe(1);
    expect(entry?.fileUri).toBe(mediaFile(ITEM, "mkv").uri);
  });

  it("leaves the allowance alone when there was no room to try", async () => {
    await seedReadyMkv();
    (Paths as unknown as { availableDiskSpace: number }).availableDiskSpace = 1024;

    await downloadManager.hydrate();
    await settle();

    const entry = manifestEntry(ITEM);
    expect(mockRepackage).not.toHaveBeenCalled();
    expect(entry?.state).toBe("ready");
    expect(entry?.repackageAttempts).toBeUndefined();
  });

  it("never offers a permanently declined file again", async () => {
    await seedReadyMkv();
    mockRepackage.mockResolvedValue({ repackaged: false, reason: "image subtitles need the engine's overlay", permanent: true });

    await downloadManager.hydrate();
    await settle();
    expect(manifestEntry(ITEM)?.repackageDeclined).toBe(true);

    // A second launch against the same manifest.
    (downloadManager as any).hydrated = false;
    (downloadManager as any).hydrating = null;
    mockRepackage.mockClear();
    await downloadManager.hydrate();
    await settle();

    expect(mockRepackage).not.toHaveBeenCalled();
  });

  it("gives up on a file that keeps failing", async () => {
    await seedReadyMkv({ repackageAttempts: 3 });
    await downloadManager.hydrate();
    await settle();
    expect(mockRepackage).not.toHaveBeenCalled();
  });

  it("leaves a download that is already an mp4 alone", async () => {
    await ensureDownloadsRoot();
    ensureItemDirectory(ITEM);
    mediaFile(ITEM, "mp4").write("0123456789");
    manifestFile().write(
      JSON.stringify({
        [ITEM]: {
          itemId: ITEM,
          fileUri: mediaFile(ITEM, "mp4").uri,
          artworkUri: null,
          bytesWritten: 10,
          totalBytes: 10,
          state: "ready",
          addedAt: 1,
          item: { Id: ITEM, Name: "Held", MediaSources: [{ Container: "mp4" }] },
        },
      }),
    );
    resetManifestCache();

    await downloadManager.hydrate();
    await settle();

    expect(mockRepackage).not.toHaveBeenCalled();
  });

  /** A launch that finds one finished MP4 holding hev1 video. */
  async function seedHev1Mp4(state: string): Promise<void> {
    await ensureDownloadsRoot();
    ensureItemDirectory(ITEM);
    mediaFile(ITEM, "mp4").write("0123456789");
    manifestFile().write(
      JSON.stringify({
        [ITEM]: {
          itemId: ITEM,
          fileUri: mediaFile(ITEM, "mp4").uri,
          artworkUri: null,
          bytesWritten: 10,
          totalBytes: 10,
          state,
          addedAt: 1,
          repackageAttempts: 1,
          item: { Id: ITEM, Name: "Held", MediaSources: [{ Container: "mov,mp4,m4a,3gp,3g2,mj2" }], MediaStreams: [{ Type: "Video", Codec: "hevc", CodecTag: "hev1", Index: 0 }] },
        },
      }),
    );
    resetManifestCache();
  }

  it("rewrites an mp4 download holding hev1 video", async () => {
    await seedHev1Mp4("ready");
    mockRepackage.mockImplementation(async () => {
      retaggedFile(ITEM).write("retagged");
      return { repackaged: true, subtitleStreamIndices: [] };
    });

    await downloadManager.hydrate();
    await settle();

    expect(mockRepackage).toHaveBeenCalledTimes(1);
    expect(manifestEntry(ITEM)?.fileUri).toBe(retaggedFile(ITEM).uri);
    expect(manifestEntry(ITEM)?.repackaged).toBe(true);
  });

  it("clears a half-written hev1 rewrap at hydrate", async () => {
    await seedHev1Mp4("repackaging");
    retaggedFile(ITEM).write("half");
    mockRepackage.mockResolvedValue({ repackaged: false, reason: "test", permanent: true });

    await downloadManager.hydrate();
    await settle();

    expect(retaggedFile(ITEM).exists).toBe(false);
    expect(mediaFile(ITEM, "mp4").exists).toBe(true);
    expect(manifestEntry(ITEM)?.state).toBe("ready");
  });
});
