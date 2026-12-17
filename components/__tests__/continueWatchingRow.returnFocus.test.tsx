/** The Continue row on the way back from the player, when the first reload leaves out the item just played. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

type Card = { video: { Id: string } };
type CardProps = { hasTVPreferredFocus?: boolean; onPress: (video: { Id: string }) => void };
let mockShelf: string[] = [];
let mockCards: CardProps[] = [];
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data, renderItem }: { data: Card[]; renderItem: (card: Card, index: number, height: number) => { props: CardProps } }) => {
    mockShelf = data.map((card) => card.video.Id);
    mockCards = data.map((card, index) => renderItem(card, index, 100).props);
    return null;
  },
}));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => jest.fn() }));
jest.mock("@/contexts/PlayQueueContext", () => ({ usePlayQueue: () => ({}) }));
const mockFetchResume = jest.fn();
let mockResumeChanged: (() => void) | null = null;
jest.mock("@/services/jellyfinApi", () => ({
  isAudioItem: (item: { Type?: string }) => item.Type === "Audio",
  fetchResumeItems: (...args: unknown[]) => mockFetchResume(...args),
  fetchVideoDetails: jest.fn(async () => null),
  subscribeResumeChange: (listener: () => void) => {
    mockResumeChanged = listener;
    return () => {};
  },
}));
jest.mock("@/services/topShelfFrames", () => ({ syncShelfFrames: jest.fn() }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/services/downloads/manifest", () => ({ manifestEntries: () => [] }));
let mockFocus: (() => void | (() => void)) | null = null;
jest.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => {
    mockFocus = effect;
  },
  useIsFocused: () => true,
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("react-native", () => {
  const rn = jest.requireActual("react-native");
  rn.Platform.isTV = true;
  return rn;
});

import { ContinueWatchingRow } from "@/components/continue-watching-row";

/** Two films of one folder, as the fixture library holds them, and an episode of a show. */
const film = (id: string, playedAt: string) => ({ Id: id, Name: id, ParentId: "folder", RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100, LastPlayedDate: playedAt } });
const first = film("first", "2026-12-03T00:00:00Z");
const other = film("other", "2026-12-01T00:00:00Z");
const episode = { Id: "episode", Name: "episode", SeriesId: "show", RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100, LastPlayedDate: "2026-12-02T00:00:00Z" } };

/** One focus cycle of the screen: the row's focus effect runs and its load paints. */
async function focusScreen() {
  await act(async () => {
    mockFocus?.();
    await new Promise((resolve) => setImmediate(resolve));
  });
}

describe("ContinueWatchingRow on the way back from the player", () => {
  let tree: TestRenderer.ReactTestRenderer;

  beforeEach(async () => {
    jest.useRealTimers();
    mockShelf = [];
    mockCards = [];
    mockFetchResume.mockResolvedValue([first, episode, other]);
    act(() => {
      tree = TestRenderer.create(<ContinueWatchingRow nextUp={false} />);
    });
    await focusScreen();
    act(() => mockCards[0].onPress(first));
  });
  afterEach(() => act(() => tree.unmount()));

  it("keeps the played card painted and claims no other card when the first reload leaves it out", async () => {
    mockFetchResume.mockResolvedValue([episode, other]);
    await focusScreen();
    expect(mockShelf).toEqual(["first", "episode", "other"]);
    expect(mockCards.map((card) => card.hasTVPreferredFocus)).toEqual([false, false, false]);
  });

  it("drops the played card on the reload after the stop report when the server still leaves it out", async () => {
    mockFetchResume.mockResolvedValue([episode, other]);
    await focusScreen();
    jest.useFakeTimers();
    await act(async () => {
      mockResumeChanged?.();
      jest.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockShelf).toEqual(["episode", "other"]);
  });
});
