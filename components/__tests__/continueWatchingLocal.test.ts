/** The Continue row's cards from downloads: what the device played, when the server's resume list cannot answer. */
import { localResumeCards } from "@/components/continue-watching-row";
import type { DownloadEntry } from "@/services/downloads/manifest";

const entry = (id: string, userData: Record<string, unknown>, overrides: Partial<DownloadEntry> = {}): DownloadEntry =>
  ({
    itemId: id,
    fileUri: `file:///doc/downloads/${id}/media.mp4`,
    artworkUri: null,
    bytesWritten: 10,
    totalBytes: 10,
    state: "ready",
    addedAt: 1,
    item: { Id: id, Name: id, RunTimeTicks: 1000, UserData: userData },
    ...overrides,
  }) as DownloadEntry;

const ids = (cards: { video: { Id: string } }[] | null) => cards?.map((card) => card.video.Id);

describe("localResumeCards", () => {
  const entries = [
    entry("older", { PlaybackPositionTicks: 100, LastPlayedDate: "2026-11-01T00:00:00Z" }),
    entry("newer", { PlaybackPositionTicks: 500, LastPlayedDate: "2026-11-20T00:00:00Z" }),
    entry("unstarted", { PlaybackPositionTicks: 0 }),
    entry("watched", { PlaybackPositionTicks: 0, Played: true, LastPlayedDate: "2026-11-25T00:00:00Z" }),
    entry("transferring", { PlaybackPositionTicks: 300 }, { state: "downloading" }),
  ];

  it("shows started downloads, newest first, when the resume list fails", () => {
    const cards = localResumeCards(entries, null, false);
    expect(ids(cards)).toEqual(["newer", "older"]);
    expect(cards?.[0].progressPercent).toBe(0.5);
  });

  it("keeps a row the server filled when a later fetch fails", () => {
    expect(localResumeCards(entries, null, true)).toBeNull();
  });

  it("rebuilds a row filled from downloads when the fetch fails again, so a download just played shows", () => {
    const played = [...entries, entry("justPlayed", { PlaybackPositionTicks: 300, LastPlayedDate: "2026-11-30T00:00:00Z" })];
    expect(ids(localResumeCards(played, null, false))).toEqual(["justPlayed", "newer", "older"]);
  });

  it("puts an unsynced local position over the server's", () => {
    const server = [{ Id: "newer", Name: "newer", RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100 } }] as never;
    const held = [entry("newer", { PlaybackPositionTicks: 800 }, { pendingProgress: { ticks: 800, played: false, at: 1 } })];
    expect(localResumeCards(held, server, false)?.[0].progressPercent).toBe(0.8);
  });

  it("keeps the server's position when nothing is waiting to sync", () => {
    const server = [{ Id: "newer", Name: "newer", RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100 } }] as never;
    expect(localResumeCards(entries, server, false)?.[0].progressPercent).toBe(0.1);
  });
});
