/** Offline, the Continue row is rebuilt from downloads each time Home comes back, and a downloaded card opens the way Downloads opens it. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

type Card = { video: { Id: string } };
let mockShelf: string[] = [];
let mockPressCard: (id: string) => void = () => {};
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data, renderItem }: { data: Card[]; renderItem: (card: Card, index: number, height: number) => { props: { onPress: (video: Card["video"]) => void } } }) => {
    mockShelf = data.map((card) => card.video.Id);
    mockPressCard = (id) => {
      const at = data.findIndex((card) => card.video.Id === id);
      renderItem(data[at], at, 100).props.onPress(data[at].video);
    };
    return null;
  },
}));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
const mockOpenItem = jest.fn();
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => mockOpenItem }));
jest.mock("@/contexts/PlayQueueContext", () => ({ usePlayQueue: () => ({}) }));
const mockFetchResume = jest.fn();
jest.mock("@/services/jellyfinApi", () => ({
  isAudioItem: (item: { Type?: string }) => item.Type === "Audio",
  fetchResumeItems: () => mockFetchResume(),
  fetchVideoDetails: jest.fn(async () => null),
  subscribeResumeChange: jest.fn(() => () => {}),
}));
jest.mock("@/services/nextUp", () => ({
  ...jest.requireActual("@/services/nextUp"),
  resolveNextUp: jest.fn(async () => []),
}));
jest.mock("@/services/topShelfFrames", () => ({ syncShelfFrames: jest.fn() }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
let mockEntries: { itemId: string }[] = [];
jest.mock("@/services/downloads/manifest", () => ({ manifestEntries: () => mockEntries }));
let mockFocus: (() => void | (() => void)) | null = null;
jest.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => {
    mockFocus = effect;
  },
  useIsFocused: () => true,
  useRouter: () => ({ push: jest.fn() }),
}));

import { ContinueWatchingRow } from "@/components/continue-watching-row";

const started = (id: string, playedAt: string, overrides: { group?: { id: string; name: string }; state?: string } = {}) => ({
  itemId: id,
  state: "ready",
  addedAt: 1,
  bytesWritten: 1,
  totalBytes: 1,
  item: { Id: id, Name: id, RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 400, LastPlayedDate: playedAt } },
  ...overrides,
});
const resumable = (id: string) => ({ Id: id, Name: id, RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100 } });

/** Home coming into view: the row's focus effect runs and its deferred load settles. */
async function focusHome(): Promise<() => void> {
  let cleanup: void | (() => void);
  await act(async () => {
    cleanup = mockFocus?.();
    await new Promise((resolve) => setImmediate(resolve));
  });
  return () => cleanup?.();
}

function render(): TestRenderer.ReactTestRenderer {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<ContinueWatchingRow />);
  });
  return tree;
}

describe("ContinueWatchingRow offline", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchResume.mockResolvedValue(null);
  });

  it("rebuilds a row filled from downloads when Home comes back, so a download just played shows", async () => {
    mockEntries = [started("earlier", "2026-11-01T00:00:00Z")];
    const tree = render();
    const leave = await focusHome();
    expect(mockShelf).toEqual(["earlier"]);
    leave();

    mockEntries = [...mockEntries, started("justPlayed", "2026-11-30T00:00:00Z")];
    const leaveAgain = await focusHome();

    expect(mockShelf).toEqual(["justPlayed", "earlier"]);
    leaveAgain();
    act(() => tree.unmount());
  });

  it("opens a downloaded card with its folder's downloads as the queue when the resume list could not be fetched", async () => {
    const show = { id: "show-1", name: "Show" };
    mockEntries = [started("ep1", "2026-11-01T00:00:00Z", { group: show }), started("ep2", "2026-11-02T00:00:00Z", { group: show })];
    const tree = render();
    const leave = await focusHome();

    act(() => mockPressCard("ep1"));

    expect(mockOpenItem).toHaveBeenCalledTimes(1);
    const [video, options] = mockOpenItem.mock.calls[0];
    expect(video.Id).toBe("ep1");
    expect(options.held.items.map((queued: { Id: string }) => queued.Id).sort()).toEqual(["ep1", "ep2"]);
    expect([options.held.sourceId, options.held.sourceName]).toEqual(["show-1", "Show"]);
    leave();
    act(() => tree.unmount());
  });

  it("opens a downloaded card on a row the server filled that way too, once a later fetch fails", async () => {
    mockEntries = [started("held", "2026-11-01T00:00:00Z")];
    mockFetchResume.mockResolvedValue([resumable("held")]);
    const tree = render();
    const leave = await focusHome();
    leave();
    mockFetchResume.mockResolvedValue(null);
    const leaveAgain = await focusHome();

    act(() => mockPressCard("held"));

    expect(mockOpenItem.mock.calls[0][1].held.items.map((queued: { Id: string }) => queued.Id)).toEqual(["held"]);
    leaveAgain();
    act(() => tree.unmount());
  });

  it("opens every card through the shelf's own open while the server answers", async () => {
    mockEntries = [started("held", "2026-11-01T00:00:00Z")];
    mockFetchResume.mockResolvedValue([resumable("held"), resumable("streamed")]);
    const tree = render();
    const leave = await focusHome();

    act(() => mockPressCard("held"));
    act(() => mockPressCard("streamed"));

    expect(mockOpenItem.mock.calls.map(([item, options]) => [item.Id, options])).toEqual([
      ["held", undefined],
      ["streamed", undefined],
    ]);
    leave();
    act(() => tree.unmount());
  });

  it("opens a card that is not a finished download through the shelf's own open, fetch or no fetch", async () => {
    mockEntries = [started("partial", "2026-11-01T00:00:00Z", { state: "paused" })];
    mockFetchResume.mockResolvedValue([resumable("partial")]);
    const tree = render();
    const leave = await focusHome();
    leave();
    mockFetchResume.mockResolvedValue(null);
    const leaveAgain = await focusHome();

    act(() => mockPressCard("partial"));

    expect(mockOpenItem.mock.calls).toEqual([[expect.objectContaining({ Id: "partial" })]]);
    leaveAgain();
    act(() => tree.unmount());
  });
});
