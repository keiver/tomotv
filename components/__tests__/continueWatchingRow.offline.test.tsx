/** Offline, the Continue row is rebuilt from downloads each time Home comes back, so a download just played shows on it. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

let mockShelf: string[] = [];
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data }: { data: { video: { Id: string } }[] }) => {
    mockShelf = data.map((card) => card.video.Id);
    return null;
  },
}));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => jest.fn() }));
jest.mock("@/services/jellyfinApi", () => ({
  fetchResumeItems: jest.fn(async () => null),
  fetchVideoDetails: jest.fn(async () => null),
  subscribeResumeChange: jest.fn(() => () => {}),
}));
jest.mock("@/services/topShelfFrames", () => ({ syncShelfFrames: jest.fn() }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
let mockEntries: unknown[] = [];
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

const started = (id: string, playedAt: string) => ({
  itemId: id,
  state: "ready",
  item: { Id: id, Name: id, RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 400, LastPlayedDate: playedAt } },
});

/** Home coming into view: the row's focus effect runs and its deferred load settles. */
async function focusHome(): Promise<() => void> {
  let cleanup: void | (() => void);
  await act(async () => {
    cleanup = mockFocus?.();
    await new Promise((resolve) => setImmediate(resolve));
  });
  return () => cleanup?.();
}

describe("ContinueWatchingRow offline", () => {
  it("rebuilds a row filled from downloads when Home comes back, so a download just played shows", async () => {
    mockEntries = [started("earlier", "2026-11-01T00:00:00Z")];
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ContinueWatchingRow />);
    });
    const leave = await focusHome();
    expect(mockShelf).toEqual(["earlier"]);
    leave();

    mockEntries = [...mockEntries, started("justPlayed", "2026-11-30T00:00:00Z")];
    const leaveAgain = await focusHome();

    expect(mockShelf).toEqual(["justPlayed", "earlier"]);
    leaveAgain();
    act(() => tree.unmount());
  });
});
