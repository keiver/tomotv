/** Home with no library loaded still draws the Continue row, which falls back to the device's downloads. */
import { HomeShelves } from "@/components/home-shelves";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) }));
jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn() }), useIsFocused: () => true }));
jest.mock("@/hooks/useMiniPlayerInset", () => ({ useMiniPlayerInset: () => 0, miniPlayerPadding: (own: number) => own }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312", onAccent: "#000" }), themedStyles: () => () => ({}) }));
jest.mock("@/hooks/useItemLongPress", () => ({ useItemLongPress: () => jest.fn() }));
jest.mock("@/hooks/useRecordingStatus", () => ({ useIsRecording: () => () => false }));
jest.mock("@/hooks/useHomeSetup", () => ({ useHomeSetup: () => null }));
jest.mock("@/services/connectionRecovery", () => ({ getRecoveryStatus: () => "idle", subscribeRecoveryStatus: () => () => {} }));
jest.mock("@/services/jellyfinApi", () => ({ fetchFavoriteItems: jest.fn(async () => []), fetchLatestItems: jest.fn(async () => []), isFolder: () => false, signOut: jest.fn() }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/continue-watching-row", () => ({
  ContinueWatchingRow: function ContinueWatchingRow() {
    return null;
  },
}));
jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null }));
jest.mock("@/components/loading-row", () => ({ LoadingRow: () => null }));
jest.mock("@/components/item-shelf", () => ({ ItemShelf: () => null }));
jest.mock("@/components/media-shelf", () => ({ MediaShelf: () => null, useShortestShelfHeight: () => 200 }));
jest.mock("@/services/homeSnapshot", () => ({ readHomeSnapshot: () => null, homeRowSeed: () => undefined, saveHomeRow: jest.fn(), saveHomeViews: jest.fn() }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

const { ContinueWatchingRow } = jest.requireMock("@/components/continue-watching-row") as { ContinueWatchingRow: React.ComponentType };

async function render(props: { isLoading: boolean; error: string | null }) {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<HomeShelves libraries={[]} onRetry={jest.fn()} onLibraryPress={jest.fn()} {...props} />);
  });
  return tree;
}

it.each([
  ["error", { isLoading: false, error: "offline" }],
  ["empty", { isLoading: false, error: null }],
])("shows Continue from downloads when no library loaded (%s)", async (_state, props) => {
  const tree = await render(props);
  expect(tree.root.findAllByType(ContinueWatchingRow)).toHaveLength(1);
  act(() => tree.unmount());
});

it("draws no Continue row while the libraries are still loading", async () => {
  const tree = await render({ isLoading: true, error: null });
  expect(tree.root.findAllByType(ContinueWatchingRow)).toHaveLength(0);
  act(() => tree.unmount());
});
