/**
 * A resume position written while a downloaded file played on the player screen patches the
 * manifest entry, but that write fires no download-manager notify, so the still-mounted
 * downloads tab keeps its old entries. The tab re-reads the manifest when it is focused again,
 * which is how the watched-progress bar reaches a row watched since the tab was last drawn.
 */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

import type { DownloadEntry } from "@/services/downloads/manifest";
import type { DownloadsUIState } from "@/services/downloads/manager";

let mockFocusCallback: (() => void) | null = null;

jest.mock("expo-router", () => ({
  useLocalSearchParams: () => ({}),
  useNavigation: () => ({ setParams: jest.fn() }),
  useFocusEffect: (cb: () => void) => {
    mockFocusCallback = cb;
  },
}));

jest.mock("@/components/locale-boundary", () => ({ localeScreen: (C: unknown) => C }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/storage-bar", () => ({ StorageBar: () => null }));
jest.mock("@/components/settings/DownloadSpeedHeading", () => ({ DownloadSpeedHeading: () => null }));
jest.mock("@/components/settings/SwipeToRemove", () => ({ SwipeToRemove: ({ children }: { children?: React.ReactNode }) => children }));
jest.mock("@/hooks/useCardPalette", () => ({ ...jest.requireActual("@/hooks/useCardPalette"), useCardPalette: () => ({ accent: "#ffffff" }) }));
jest.mock("@/hooks/useFreeDiskSpace", () => ({ useFreeDiskSpace: () => 0 }));
jest.mock("@/hooks/useMiniPlayerInset", () => ({ miniPlayerPadding: (p: number) => p, useMiniPlayerInset: () => 0, useMiniPlayerTop: () => 0 }));
jest.mock("@/hooks/useDownloadPlayback", () => ({ useDownloadPlayback: () => ({ canShuffle: () => false, shuffle: jest.fn() }) }));
jest.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ isConnected: true }) }));
jest.mock("@/services/downloads/paths", () => ({ downloadsSupported: () => true }));
jest.mock("@/services/downloads/localSource", () => ({ localArtworkUri: () => null }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

let mockState: DownloadsUIState;
jest.mock("@/services/downloads/manager", () => ({
  downloadManager: {
    getState: () => mockState,
    subscribe: (listener: (state: DownloadsUIState) => void) => {
      listener(mockState);
      return () => {};
    },
    hydrate: jest.fn(),
    subscribeProgress: () => () => {},
  },
}));

import DownloadsScreen from "@/app/(tabs)/downloads";

const READY_ENTRY = (item: object): DownloadEntry =>
  ({
    itemId: "a",
    fileUri: "file:///doc/downloads/a/media.mp4",
    artworkUri: null,
    bytesWritten: 100,
    totalBytes: 100,
    state: "ready",
    addedAt: 1,
    item,
  }) as never;

const stateOf = (entry: DownloadEntry): DownloadsUIState => ({ entries: [entry], activeCount: 0, hydrated: true });

const bars = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => typeof node.props.meter === "number" && node.props.meter > 0);

describe("Downloads tab re-reads the manifest on focus", () => {
  beforeEach(() => {
    mockFocusCallback = null;
  });

  it("shows a watched-progress bar for a row watched since the tab was last drawn", () => {
    // Nothing watched yet: the manifest entry carries no resume position, so no bar is drawn.
    mockState = stateOf(READY_ENTRY({ Id: "a", Name: "Bloom", RunTimeTicks: 1000 }));

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<DownloadsScreen />);
    });
    expect(bars(tree)).toHaveLength(0);
    expect(mockFocusCallback).not.toBeNull();

    // The file was watched a quarter through on the player screen, which patched the manifest
    // entry with a resume position but fired no manager notify.
    mockState = stateOf(READY_ENTRY({ Id: "a", Name: "Bloom", RunTimeTicks: 1000, UserData: { PlaybackPositionTicks: 250, Played: false } }));

    // Returning to the tab focuses it; the bar reaches the row only because focus re-reads.
    act(() => mockFocusCallback?.());
    expect(bars(tree).length).toBeGreaterThan(0);
  });
});
