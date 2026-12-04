/** The background picker: a pressed picture is saved and the screen goes back, a failure stays and says so, and Photos sits in the header where the device has a picker. */
import BackgroundPickScreen, { pickerLayout } from "@/app/background-pick";
import { photosPickerAvailable, setBackgroundFromPhotos, setBackgroundFromUrl } from "@/services/customBackground";
import React from "react";
import { Alert, Dimensions, FlatList } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const mockBack = jest.fn();
let mockOptions: { unstable_headerRightItems?: () => { label: string; onPress: () => void }[] } = {};
jest.mock("expo-router", () => ({
  useRouter: () => ({ back: mockBack }),
  Stack: {
    Screen: ({ options }: { options: typeof mockOptions }) => {
      mockOptions = options;
      return null;
    },
  },
}));
jest.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock("expo-image", () => ({ Image: (props: object) => require("react").createElement("ExpoImage", props) }));
jest.mock("@/components/ambient-background", () => ({ AmbientBackground: () => null }));
jest.mock("@/components/settings/SectionFooter", () => ({ SectionFooter: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/services/jellyfinApi", () => ({
  getItemImageUrl: (itemId: string, type: string, index: number, tag: string, maxWidth: number) => `jpeg://${itemId}/${type}/${index}/${tag}/${maxWidth}`,
}));
jest.mock("@/services/customBackground", () => ({
  backgroundPixelSize: () => 2796,
  photosPickerAvailable: jest.fn(() => true),
  setBackgroundFromPhotos: jest.fn(),
  setBackgroundFromUrl: jest.fn(),
}));
const pictures = [
  { itemId: "m1", type: "Primary", index: 0, tag: "p1", name: "Film" },
  { itemId: "m1", type: "Backdrop", index: 1, tag: "b2", name: "Film" },
];
let mockList = { pictures, isLoading: false, isLoadingMore: false, hasMore: true, error: null as string | null, loadMore: jest.fn(), retry: jest.fn() };
jest.mock("@/hooks/useLibraryPictures", () => ({ useLibraryPictures: () => mockList }));

const mockFromUrl = setBackgroundFromUrl as jest.Mock;
const mockFromPhotos = setBackgroundFromPhotos as jest.Mock;

function render() {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<BackgroundPickScreen />);
  });
  return tree;
}
/** The tiles, found by their props: a memo component has no type the renderer can be asked for. */
const tiles = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => typeof node.type !== "string" && node.props.picture !== undefined && typeof node.props.saving === "boolean");
const photos = () => mockOptions.unstable_headerRightItems?.()[0];

describe("BackgroundPickScreen", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOptions = {};
    mockList = { pictures, isLoading: false, isLoadingMore: false, hasMore: true, error: null, loadMore: jest.fn(), retry: jest.fn() };
    mockFromUrl.mockResolvedValue(undefined);
    (photosPickerAvailable as jest.Mock).mockReturnValue(true);
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  it("saves the pressed picture's JPEG at the screen's size and goes back", async () => {
    const tree = render();
    await act(async () => tiles(tree)[1].props.onPress(pictures[1]));

    expect(mockFromUrl).toHaveBeenCalledWith("jpeg://m1/Backdrop/1/b2/2796");
    expect(mockBack).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it("marks the tile being saved and ignores another press until it settles", async () => {
    let finish!: () => void;
    mockFromUrl.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const tree = render();
    act(() => void tiles(tree)[0].props.onPress(pictures[0]));
    act(() => void tiles(tree)[1].props.onPress(pictures[1]));

    expect(mockFromUrl).toHaveBeenCalledTimes(1);
    expect(tiles(tree).map((tile) => tile.props.saving)).toEqual([true, false]);
    await act(async () => finish());
    expect(mockBack).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it("stays and says so when the picture cannot be saved, and takes a press again", async () => {
    mockFromUrl.mockRejectedValueOnce(new Error("HTTP 500"));
    const tree = render();
    await act(async () => tiles(tree)[0].props.onPress(pictures[0]));

    expect(Alert.alert).toHaveBeenCalledWith("Couldn't set the picture");
    expect(mockBack).not.toHaveBeenCalled();
    expect(tiles(tree)[0].props.saving).toBe(false);
    await act(async () => tiles(tree)[0].props.onPress(pictures[0]));
    expect(mockBack).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it("offers Photos in the header and goes back once a photo is chosen", async () => {
    mockFromPhotos.mockResolvedValue(true);
    const tree = render();
    expect(photos()?.label).toBe("Photos");

    await act(async () => photos()?.onPress());

    expect(mockFromPhotos).toHaveBeenCalledTimes(1);
    expect(mockBack).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it("stays when the photo picker is closed without a choice, and can open it again", async () => {
    mockFromPhotos.mockResolvedValue(false);
    const tree = render();
    await act(async () => photos()?.onPress());
    await act(async () => photos()?.onPress());

    expect(mockFromPhotos).toHaveBeenCalledTimes(2);
    expect(mockBack).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  it("has no Photos item where the device has no picker", () => {
    (photosPickerAvailable as jest.Mock).mockReturnValue(false);
    const tree = render();

    expect(photos()).toBeUndefined();
    act(() => tree.unmount());
  });

  it("keeps five screens of tiles mounted and renders one screen of rows at a time", () => {
    const tree = render();
    const list = tree.root.findByType(FlatList).props;
    const { width, height } = Dimensions.get("window");
    const rows = Math.ceil(height / (pickerLayout(width, height, 32).tileHeight + 8));

    expect(list.windowSize).toBe(5);
    expect(list.initialNumToRender).toBe(rows);
    expect(list.maxToRenderPerBatch).toBe(rows);
    act(() => tree.unmount());
  });

  it("asks for more at the end of the list only while the server has more", () => {
    const tree = render();
    expect(tree.root.findByType(FlatList).props.onEndReached).toBe(mockList.loadMore);
    act(() => tree.unmount());

    mockList = { ...mockList, hasMore: false };
    const ended = render();
    expect(ended.root.findByType(FlatList).props.onEndReached).toBeUndefined();
    act(() => ended.unmount());
  });

  it("retries from the card shown when the list could not be loaded", () => {
    mockList = { ...mockList, pictures: [], error: "Network request failed" };
    const tree = render();
    const card = tree.root.findAll((node) => node.props.accessibilityLabel === "Unable to Load" && typeof node.props.onPress === "function")[0];

    act(() => card.props.onPress());

    expect(mockList.retry).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it("says so when the library has no pictures", () => {
    mockList = { ...mockList, pictures: [], hasMore: false };
    const tree = render();

    expect(tree.root.findAll((node) => node.props.accessibilityLabel === "No pictures found").length).toBeGreaterThan(0);
    act(() => tree.unmount());
  });
});

describe("pickerLayout", () => {
  it("fits three tall tiles across a phone held upright, each shaped like the window", () => {
    expect(pickerLayout(393, 852, 32)).toEqual({ columns: 3, tileWidth: 115, tileHeight: 249 });
  });

  it("fits more, wider tiles across a wide window", () => {
    const { columns, tileWidth, tileHeight } = pickerLayout(1366, 1024, 32);
    expect(columns).toBe(7);
    expect(tileWidth).toBe(183);
    expect(tileHeight).toBe(137);
  });

  it("never drops under two tiles across", () => {
    expect(pickerLayout(200, 400, 32).columns).toBe(2);
  });
});
