/**
 * Remove Progress arms a write that the play paths commit. The press has to wait for it:
 * openItem reads the resume ticks off the item object it is handed, and a DELETE still in
 * flight resets the position the player has already begun reporting.
 */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { useLocalSearchParams } from "expo-router";
import VideoInfoScreen from "@/app/video-info";
import { clearResumePosition, fetchItemDetails, setVideoPlayed } from "@/services/jellyfinApi";
import type { JellyfinItem } from "@/types/jellyfin";

const RESUME_TICKS = 6_000_000_000;

const item = {
  Id: "item-1",
  Name: "Arrival",
  Type: "Movie",
  Path: "/media/arrival.mkv",
  RunTimeTicks: 60_000_000_000,
  MediaStreams: [],
  UserData: { PlaybackPositionTicks: RESUME_TICKS, Played: false },
} as unknown as JellyfinItem;

jest.mock("@/utils/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn() } }));
jest.mock("@/hooks/useSubtitlePanel", () => ({ useSubtitlePanel: () => ({ available: true, open: jest.fn(), offsetMs: 0 }) }));
jest.mock("react-native-gesture-handler", () => {
  const { View } = require("react-native");
  const chain: any = new Proxy(() => chain, { get: () => () => chain, apply: () => chain });
  return { Gesture: { Pan: () => chain, Native: () => chain }, GestureDetector: ({ children }: { children: React.ReactNode }) => children, GestureHandlerRootView: View };
});
jest.mock("@/services/localRemux", () => ({
  predictPlaybackLane: jest.fn(async () => null),
  posterFrameIfCached: jest.fn(() => undefined),
  posterFrameRevision: jest.fn(() => 0),
  requestPosterFrame: jest.fn(async () => null),
  cancelPosterFrame: jest.fn(),
}));
jest.mock("@/hooks/useFolderPlay", () => ({ useFolderPlay: () => jest.fn() }));
jest.mock("@/hooks/useShowInFolder", () => ({ useShowInFolder: () => jest.fn() }));
jest.mock("@/services/nextUp", () => ({ containerKey: () => null, dismissNextUpContainer: jest.fn() }));
jest.mock("@/contexts/LoadingContext", () => ({ useLoadingActions: () => ({ showGlobalLoader: jest.fn(), hideGlobalLoader: jest.fn() }) }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/close-overlay-button", () => ({ CloseOverlayButton: () => null }));
jest.mock("@/components/info-action-row", () => ({ InfoActionRow: () => null }));
jest.mock("@/components/info-focus-row", () => ({ InfoFocusRow: () => null }));
jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null }));
jest.mock("expo-image", () => ({ Image: Object.assign(() => null, { loadAsync: async () => ({ width: 16, height: 9 }) }) }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

/** The play CTA, captured so a test can press it without walking the tree. */
/** handlePlay is async, so the press is awaited rather than left to a timer to flush. */
let playPress: (() => void | Promise<void>) | null = null;
jest.mock("@/components/progress-button", () => ({
  ProgressButton: (props: { onPress: () => void | Promise<void> }) => {
    playPress = props.onPress;
    return null;
  },
}));

jest.mock("@/services/jellyfinApi", () => ({
  subscribeSubtitlesChanged: jest.fn(() => () => {}),
  subscribeAuthChange: jest.fn(() => () => {}),
  clearResumePosition: jest.fn(async () => {}),
  deleteItem: jest.fn(async () => {}),
  fetchIsAdministrator: jest.fn(async () => false),
  isLiveChannel: () => false,
  fetchItemDetails: jest.fn(),
  fetchVideoDetails: jest.fn(async () => null),
  fetchFolderMediaKinds: jest.fn(async () => null),
  fetchItemFolderPath: jest.fn(async () => []),
  getBackdropUrl: () => null,
  getLogoUrl: () => null,
  getPersonImageUrl: () => null,
  getPosterUrl: () => null,
  hasPoster: () => false,
  isAudioItem: () => false,
  isFolder: () => false,
  isPhoto: () => false,
  isBook: () => false,
  notifyResumeChange: jest.fn(),
  setVideoFavorite: jest.fn(async () => {}),
  setVideoPlayed: jest.fn(async () => {}),
}));

/** What handlePlay hands the player. */
const opened: JellyfinItem[] = [];
/** Call order, so "the DELETE landed first" is asserted rather than assumed. */
const order: string[] = [];
jest.mock("@/hooks/useOpenShelfItem", () => ({
  useOpenShelfItem: () => (item: JellyfinItem) => {
    order.push("open");
    opened.push(item);
  },
}));

const mockFetchItemDetails = fetchItemDetails as jest.Mock;
const mockClearResumePosition = clearResumePosition as jest.Mock;
const mockParams = useLocalSearchParams as jest.Mock;

/** Mount the panel on `item` and arm the removal the way the action row does. */
async function mountArmed(arm: boolean) {
  let tree: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<VideoInfoScreen />);
  });
  if (arm) {
    const row = tree!.root.findByType(require("@/components/info-action-row").InfoActionRow);
    await act(async () => {
      row.props.onToggleProgress();
    });
  }
  return tree!;
}

describe("Video info: play after Remove Progress", () => {
  beforeEach(() => {
    playPress = null;
    opened.length = 0;
    order.length = 0;
    jest.clearAllMocks();
    mockParams.mockReturnValue({ videoId: "item-1", fromResume: "true" });
    mockFetchItemDetails.mockResolvedValue(item);
    // Resolves a tick late, so "the DELETE finished first" is what the order asserts
    // rather than "the call was made first" (which an un-awaited call satisfies too).
    mockClearResumePosition.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      order.push("delete");
    });
  });

  it("clears the server before opening the player, and opens at zero", async () => {
    await mountArmed(true);
    await act(async () => {
      await playPress!();
    });

    expect(mockClearResumePosition).toHaveBeenCalledWith("item-1");
    expect(order).toEqual(["delete", "open"]);
    expect(opened).toHaveLength(1);
    expect(opened[0].UserData?.PlaybackPositionTicks).toBe(0);
    expect(opened[0].UserData?.Played).toBe(false);
  });

  it("keeps the resume point when the clear is refused", async () => {
    mockClearResumePosition.mockRejectedValue(new Error("500"));
    await mountArmed(true);
    await act(async () => {
      await playPress!();
    });

    expect(opened).toHaveLength(1);
    expect(opened[0].UserData?.PlaybackPositionTicks).toBe(RESUME_TICKS);
  });

  it("writes nothing and resumes when the removal was never armed", async () => {
    await mountArmed(false);
    await act(async () => {
      await playPress!();
    });

    expect(mockClearResumePosition).not.toHaveBeenCalled();
    expect(opened[0].UserData?.PlaybackPositionTicks).toBe(RESUME_TICKS);
  });
});

describe("Video info: the watched and progress toggles write only when the panel closes", () => {
  const mockSetVideoPlayed = setVideoPlayed as jest.Mock;
  type RowProps = { isPlayed: boolean; cleared: boolean; onToggleWatched: () => Promise<boolean>; onToggleProgress: () => boolean };
  const row = (tree: TestRenderer.ReactTestRenderer) => tree.root.findByType(require("@/components/info-action-row").InfoActionRow).props as RowProps;
  const press = (tree: TestRenderer.ReactTestRenderer, toggle: "onToggleWatched" | "onToggleProgress") =>
    act(async () => {
      await row(tree)[toggle]();
    });
  const close = (tree: TestRenderer.ReactTestRenderer) =>
    act(async () => {
      tree.unmount();
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

  beforeEach(() => {
    jest.clearAllMocks();
    order.length = 0;
    mockParams.mockReturnValue({ videoId: "item-1", fromResume: "true" });
    mockFetchItemDetails.mockResolvedValue(item);
    mockClearResumePosition.mockImplementation(async () => {
      order.push("delete");
    });
    mockSetVideoPlayed.mockImplementation(async () => {
      order.push("played");
    });
  });

  it("sends nothing while the panel is open, then the watched flag with the resume point kept", async () => {
    const tree = await mountArmed(false);
    await press(tree, "onToggleWatched");
    expect(row(tree).isPlayed).toBe(true);
    expect(mockSetVideoPlayed).not.toHaveBeenCalled();
    await close(tree);
    expect(mockSetVideoPlayed).toHaveBeenCalledTimes(1);
    expect(mockSetVideoPlayed).toHaveBeenCalledWith("item-1", true, RESUME_TICKS);
    expect(mockClearResumePosition).not.toHaveBeenCalled();
  });

  it("sends nothing at all when watched is toggled on and back and the clear is armed and undone", async () => {
    const tree = await mountArmed(false);
    await press(tree, "onToggleWatched");
    await press(tree, "onToggleWatched");
    await press(tree, "onToggleProgress");
    expect(row(tree).cleared).toBe(true);
    await press(tree, "onToggleProgress");
    expect(row(tree).cleared).toBe(false);
    await close(tree);
    expect(mockSetVideoPlayed).not.toHaveBeenCalled();
    expect(mockClearResumePosition).not.toHaveBeenCalled();
  });

  it("clears first, then marks watched at zero, when both were left set", async () => {
    const tree = await mountArmed(true);
    await press(tree, "onToggleWatched");
    await close(tree);
    expect(order).toEqual(["delete", "played"]);
    expect(mockSetVideoPlayed).toHaveBeenCalledWith("item-1", true, 0);
  });
});
