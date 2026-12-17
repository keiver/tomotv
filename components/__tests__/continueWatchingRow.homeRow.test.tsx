/** The Continue row as a home row: it asks for the media types it is given, skips next-up when told, reports whether it holds cards and stays undrawn while hidden. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

type Card = { video: { Id: string } };
let mockShelf: string[] | null = null;
let mockFirstCardClaims: boolean | undefined;
jest.mock("@/components/media-shelf", () => ({
  MediaShelf: ({ data, renderItem }: { data: Card[]; renderItem: (card: Card, index: number, height: number) => { props: { hasTVPreferredFocus?: boolean } } }) => {
    mockShelf = data.map((card) => card.video.Id);
    mockFirstCardClaims = data.length > 0 ? renderItem(data[0], 0, 100).props.hasTVPreferredFocus : undefined;
    return null;
  },
}));
jest.mock("@/components/video-grid-item", () => ({ VideoGridItem: () => null }));
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => jest.fn() }));
jest.mock("@/contexts/PlayQueueContext", () => ({ usePlayQueue: () => ({}) }));
const mockFetchResume = jest.fn();
jest.mock("@/services/jellyfinApi", () => ({
  isAudioItem: (item: { Type?: string }) => item.Type === "Audio",
  fetchResumeItems: (...args: unknown[]) => mockFetchResume(...args),
  fetchVideoDetails: jest.fn(async () => null),
  subscribeResumeChange: jest.fn(() => () => {}),
}));
const mockResolveNextUp = jest.fn(async (_items: unknown) => [{ video: { Id: "next", Name: "next" }, playedAt: 5 }]);
jest.mock("@/services/nextUp", () => ({
  ...jest.requireActual("@/services/nextUp"),
  resolveNextUp: (items: unknown) => mockResolveNextUp(items),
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

const resumable = (id: string) => ({ Id: id, Name: id, RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 100 } });

async function show(props: React.ComponentProps<typeof ContinueWatchingRow>) {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<ContinueWatchingRow {...props} />);
  });
  let cleanup: void | (() => void);
  await act(async () => {
    cleanup = mockFocus?.();
    await new Promise((resolve) => setImmediate(resolve));
  });
  return () => {
    cleanup?.();
    act(() => tree.unmount());
  };
}

describe("ContinueWatchingRow as a home row", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShelf = null;
    mockFirstCardClaims = undefined;
    mockFetchResume.mockResolvedValue([resumable("film")]);
  });

  it("asks for video and audio and adds the next-up cards when given nothing", async () => {
    const leave = await show({});
    expect(mockFetchResume).toHaveBeenCalledWith(20, "Video,Audio");
    expect(mockResolveNextUp).toHaveBeenCalledTimes(1);
    expect(mockShelf).toEqual(expect.arrayContaining(["film", "next"]));
    leave();
  });

  it("asks for the media types it is given and resolves no next-up when told not to", async () => {
    const leave = await show({ mediaTypes: "Video", nextUp: false });
    expect(mockFetchResume).toHaveBeenCalledWith(20, "Video");
    expect(mockResolveNextUp).not.toHaveBeenCalled();
    expect(mockShelf).toEqual(["film"]);
    leave();
  });

  it("reports that it holds cards, and that it holds none", async () => {
    const onSettled = jest.fn();
    const leave = await show({ nextUp: false, onSettled });
    expect(onSettled).toHaveBeenLastCalledWith(true);
    leave();

    mockFetchResume.mockResolvedValue([]);
    const onEmpty = jest.fn();
    const leaveEmpty = await show({ nextUp: false, onSettled: onEmpty });
    expect(onEmpty).toHaveBeenLastCalledWith(false);
    leaveEmpty();
  });

  it("reports that it holds none when the list cannot be read and no download fills it", async () => {
    mockFetchResume.mockResolvedValue(null);
    const onSettled = jest.fn();
    const leave = await show({ nextUp: false, onSettled });
    expect(onSettled).toHaveBeenLastCalledWith(false);
    leave();
  });

  it("paints the cards it was given at mount and reports them before the list answers", async () => {
    mockFetchResume.mockReturnValue(new Promise(() => {}));
    const onSettled = jest.fn();
    const leave = await show({ nextUp: false, onSettled, initialItems: [{ video: resumable("kept") as never, progressPercent: 0.1 }] });
    expect(mockShelf).toEqual(["kept"]);
    expect(onSettled).toHaveBeenLastCalledWith(true);
    leave();
  });

  it("swaps the cards it was given for the started downloads when the list cannot be read", async () => {
    mockFetchResume.mockResolvedValue(null);
    const onSettled = jest.fn();
    const onLoaded = jest.fn();
    const leave = await show({ nextUp: false, onSettled, onLoaded, initialItems: [{ video: resumable("kept") as never, progressPercent: 0.1 }] });
    expect(onSettled).toHaveBeenLastCalledWith(false);
    expect(onLoaded).not.toHaveBeenCalled();
    leave();
  });

  it("hands the server's list to onLoaded", async () => {
    const onLoaded = jest.fn();
    const leave = await show({ nextUp: false, onLoaded });
    expect(onLoaded).toHaveBeenLastCalledWith([expect.objectContaining({ video: expect.objectContaining({ Id: "film" }) })]);
    leave();
  });

  it("stays undrawn while hidden, and still reports", async () => {
    const onSettled = jest.fn();
    const leave = await show({ nextUp: false, hidden: true, onSettled });
    expect(mockShelf).toBeNull();
    expect(onSettled).toHaveBeenLastCalledWith(true);
    leave();
  });

  it("puts the launch focus on its first card only when told to", async () => {
    const leave = await show({ nextUp: false });
    expect(mockFirstCardClaims).toBe(false);
    leave();

    const leaveClaiming = await show({ nextUp: false, claimsFocus: true });
    expect(mockFirstCardClaims).toBe(true);
    leaveClaiming();
  });
});
