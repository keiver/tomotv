/** The Continue row while another device plays: its saves move the card's bar with no request. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

type Card = { video: { Id: string }; progressPercent: number };
type CardProps = { onPress: (video: unknown) => void; video: unknown };
let mockCards: Card[] = [];
let mockPress: (index: number) => void = () => {};
const mockOpenItem = jest.fn();
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data, renderItem }: { data: Card[]; renderItem: (card: Card, index: number, height: number) => { props: CardProps } }) => {
    mockCards = data;
    mockPress = (index) => {
      const { onPress, video } = renderItem(data[index], index, 100).props;
      onPress(video);
    };
    return null;
  },
}));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => mockOpenItem }));
jest.mock("@/contexts/PlayQueueContext", () => ({ usePlayQueue: () => ({}) }));
const mockFetchResume = jest.fn();
jest.mock("@/services/jellyfinApi", () => ({
  isAudioItem: (item: { Type?: string }) => item.Type === "Audio",
  fetchResumeItems: (...args: unknown[]) => mockFetchResume(...args),
  fetchVideoDetails: jest.fn(async () => null),
  subscribeResumeChange: () => () => {},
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

import { ContinueWatchingRow } from "@/components/continue-watching-row";
import { notifyRemoteUserData } from "@/services/jellyfin/events";

const film = (id: string, playedAt: string) => ({ Id: id, Name: id, RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100, LastPlayedDate: playedAt } });

describe("ContinueWatchingRow while another device plays", () => {
  let tree: TestRenderer.ReactTestRenderer;
  let leave: void | (() => void);

  beforeEach(async () => {
    mockFetchResume.mockReset().mockResolvedValue([film("first", "2026-12-03T00:00:00Z"), film("second", "2026-12-01T00:00:00Z")]);
    act(() => {
      tree = TestRenderer.create(<ContinueWatchingRow nextUp={false} />);
    });
    await act(async () => {
      leave = mockFocus?.();
      await new Promise((resolve) => setImmediate(resolve));
    });
  });
  afterEach(() => act(() => tree.unmount()));

  it("moves that card's bar in place, in the same order, with no request", () => {
    const [untouched] = mockCards;
    act(() => notifyRemoteUserData("second", { PlaybackPositionTicks: 450, Played: false }));
    expect(mockCards.map((card) => [card.video.Id, card.progressPercent])).toEqual([
      ["first", 0.1],
      ["second", 0.45],
    ]);
    expect(mockCards[0]).toBe(untouched);
    expect(mockFetchResume).toHaveBeenCalledTimes(1);
  });

  it("opens the card at the position the other device reached", () => {
    act(() => notifyRemoteUserData("second", { PlaybackPositionTicks: 950, Played: false }));
    act(() => mockPress(1));
    expect(mockOpenItem.mock.lastCall[0]).toMatchObject({ Id: "second", UserData: { PlaybackPositionTicks: 950, LastPlayedDate: "2026-12-01T00:00:00Z" } });
  });

  it("leaves the row alone for an item it does not hold, or once the screen is left", () => {
    const before = mockCards;
    act(() => notifyRemoteUserData("elsewhere", { PlaybackPositionTicks: 450, Played: false }));
    leave?.();
    act(() => notifyRemoteUserData("first", { PlaybackPositionTicks: 450, Played: false }));
    expect(mockCards).toBe(before);
  });
});
