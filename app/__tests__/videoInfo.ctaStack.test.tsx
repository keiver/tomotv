/** The info panel's Play and Show in folder buttons sit side by side while the row fits the card, and stack when it wraps. */
import VideoInfoScreen from "@/app/video-info";
import { fetchItemDetails, fetchItemFolderPath } from "@/services/jellyfinApi";
import type { JellyfinItem } from "@/types/jellyfin";
import { useLocalSearchParams } from "expo-router";
import React from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const mounted: TestRenderer.ReactTestRenderer[] = [];
const create = (element: React.ReactElement) => {
  const renderer = TestRenderer.create(element);
  mounted.push(renderer);
  return renderer;
};
afterEach(() => act(() => mounted.splice(0).forEach((renderer) => renderer.unmount())));

const episode = { Id: "episode-15", Name: "Episode 15", Type: "Episode", ParentId: "season-3", SeasonId: "season-3", SeriesId: "series-1" } as unknown as JellyfinItem;

jest.mock("expo-router", () => ({
  useLocalSearchParams: jest.fn(),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  useNavigationContainerRef: () => ({ isReady: () => false }),
}));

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
jest.mock("@/hooks/useOpenShelfItem", () => ({ useOpenShelfItem: () => jest.fn() }));
jest.mock("@/services/nextUp", () => ({ containerKey: () => null, dismissNextUpContainer: jest.fn() }));
jest.mock("@/contexts/LoadingContext", () => ({ useLoadingActions: () => ({ showGlobalLoader: jest.fn(), hideGlobalLoader: jest.fn() }) }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/close-overlay-button", () => ({ CloseOverlayButton: () => null }));
jest.mock("@/components/info-focus-row", () => ({ InfoFocusRow: () => null }));
jest.mock("@/components/progress-button", () => ({ ProgressButton: () => null }));
jest.mock("expo-image", () => ({ Image: Object.assign(() => null, { loadAsync: async () => ({ width: 16, height: 9 }) }) }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null }));
jest.mock("@/components/info-action-row", () => ({ InfoActionRow: () => null }));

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

type Row = { style: ViewStyle; onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void };

async function mountPanel(): Promise<() => Row> {
  (useLocalSearchParams as jest.Mock).mockReturnValue({ videoId: "episode-15", inFolderId: "season-4" });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = create(<VideoInfoScreen />);
  });
  return () => {
    const rows = renderer.root.findAllByType(View).filter((node) => {
      const style = StyleSheet.flatten(node.props.style) ?? {};
      return style.alignSelf === "center" && style.flexWrap === "wrap";
    });
    expect(rows).toHaveLength(1);
    return rows[0].props as Row;
  };
}

describe("Video info: Play and Show in folder placement", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (fetchItemDetails as jest.Mock).mockResolvedValue(episode);
    (fetchItemFolderPath as jest.Mock).mockResolvedValue([
      { id: "library-1", name: "Shows", type: "folder" },
      { id: "series-1", name: "Series", type: "folder" },
    ]);
  });

  it("lays the buttons out as a row before the row has been measured", async () => {
    const row = await mountPanel();
    expect(StyleSheet.flatten(row().style)).toMatchObject({ flexDirection: "row" });
  });

  it("keeps the row when it measures narrower than the card's 560pt of room", async () => {
    const row = await mountPanel();
    await act(async () => row().onLayout!({ nativeEvent: { layout: { width: 430 } } }));
    expect(StyleSheet.flatten(row().style)).toMatchObject({ flexDirection: "row" });
    expect(row().onLayout).toBeDefined();
  });

  it("stacks the buttons at one shared width when the row measures the card's full 560pt of room, which is what a wrapped row spans", async () => {
    const row = await mountPanel();
    await act(async () => row().onLayout!({ nativeEvent: { layout: { width: 560 } } }));
    expect(StyleSheet.flatten(row().style)).toMatchObject({ flexDirection: "column", alignItems: "stretch" });
  });
});
