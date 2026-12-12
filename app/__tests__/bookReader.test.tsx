/**
 * The reader's contract with the native renderer and the server: it opens on the page the
 * server's ticks name, renders a window of pages, writes each page it lands on, and marks
 * the last page played.
 */
import React from "react";
import { Platform, Text } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const mockOpenBook = jest.fn();
const mockRenderPage = jest.fn();
const mockCloseBook = jest.fn(async (..._args: any[]) => {});
const mockRelayout = jest.fn();
jest.mock("@/services/bookRenderer", () => ({
  isBookRendererAvailable: () => true,
  openBook: (...args: any[]) => mockOpenBook(...args),
  renderPage: (...args: any[]) => mockRenderPage(...args),
  relayoutBook: (...args: any[]) => mockRelayout(...args),
  closeBook: (...args: any[]) => mockCloseBook(...args),
}));
jest.mock("@/services/books/file", () => ({ ensureBookFile: jest.fn(async () => "file:///cache/books/book-1.cbz") }));
const mockUpdateUserItemData = jest.fn(async (..._args: any[]) => "ok");
let mockPlaybackTicks = 10000;
jest.mock("@/services/jellyfinApi", () => ({
  fetchItemDetails: jest.fn(async () => ({ Id: "book-1", Name: "Comic", Type: "Book", Path: "/books/Comic.cbz", UserData: { PlaybackPositionTicks: mockPlaybackTicks } })),
  updateUserItemData: (...args: any[]) => mockUpdateUserItemData(...args),
}));
jest.mock("expo-router", () => ({ useLocalSearchParams: () => ({ itemId: "book-1" }), useRouter: () => ({ back: jest.fn(), push: jest.fn() }) }));
jest.mock("@/components/glass-surface", () => ({ GlassSurface: ({ children }: { children?: React.ReactNode }) => children ?? null }));
let mockWindow = { width: 1000, height: 800, scale: 2, fontScale: 1 };
jest.mock("react-native/Libraries/Utilities/useWindowDimensions", () => ({ __esModule: true, default: () => mockWindow }));

let mockViewerProps: any = null;
/** Every goTo, with the page count the viewer had rendered when it was asked. */
const mockGoTo = jest.fn();
jest.mock("@/components/page-viewer", () => {
  const ReactActual = require("react");
  const PageViewer = ReactActual.forwardRef((props: any, ref: any) => {
    mockViewerProps = props;
    ReactActual.useImperativeHandle(ref, () => ({
      index: () => props.initialIndex,
      step: jest.fn(),
      goTo: (page: number, ...args: unknown[]) => {
        mockGoTo(props.pages, page, ...args);
        // The real viewer announces programmatic landings just like page turns.
        props.onIndexChange?.(page);
      },
      zoomTo: jest.fn(),
    }));
    return props.overlay;
  });
  return { PageViewer, pageViewerStyles: {}, INFO_PILL_RADIUS: 999, VIEWER_CHROME_TINT: "" };
});

import BookReaderScreen from "@/app/book-reader";

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("book reader", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockWindow = { width: 1000, height: 800, scale: 2, fontScale: 1 };
    mockViewerProps = null;
    mockPlaybackTicks = 10000;
    mockOpenBook.mockReset().mockResolvedValue({ token: "t1", kind: "fixed", pages: 3, title: "Comic" });
    mockRenderPage.mockReset().mockImplementation(async (_token: string, index: number, zoom: number) => ({ uri: `file:///cache/books/t1/${index}-${zoom}.jpg`, width: 1200, height: 1600 }));
    mockUpdateUserItemData.mockClear();
    mockCloseBook.mockClear();
    mockGoTo.mockClear();
    mockRelayout.mockReset();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("opens on the page the server's ticks name and renders a window around it", async () => {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    expect(mockOpenBook).toHaveBeenCalledWith(
      "file:///cache/books/book-1.cbz",
      expect.objectContaining({ pageWidth: expect.any(Number), pageHeight: expect.any(Number), fontSize: expect.any(Number) }),
    );
    expect(mockViewerProps.pages).toBe(3);
    expect(mockViewerProps.initialIndex).toBe(1);
    expect(mockRenderPage.mock.calls.map((c) => c[1]).sort()).toEqual([0, 1, 2]);
    await settle();
    expect(mockViewerProps.uriAt(1)).toBe("file:///cache/books/t1/1-1.jpg");
    tree.unmount();
  });

  it("turns the page on a tap in the outer tenth of the screen", async () => {
    await act(async () => {
      TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    expect(mockViewerProps.edgeTapFraction).toBe(0.1);
    expect(mockViewerProps.showPageControls).toBe(true);
    expect(mockViewerProps.actions).toBeUndefined();
    expect(mockViewerProps.topRight).toBeUndefined();
  });

  it("writes the page it lands on and marks the last page played", async () => {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    expect(mockUpdateUserItemData).not.toHaveBeenCalled();
    await act(async () => {
      mockViewerProps.onIndexChange(2);
      await jest.advanceTimersByTimeAsync(2000);
    });
    expect(mockUpdateUserItemData).toHaveBeenLastCalledWith("book-1", { PlaybackPositionTicks: 0, Played: true });
    await act(async () => {
      mockViewerProps.onIndexChange(0);
      await jest.advanceTimersByTimeAsync(2000);
    });
    expect(mockUpdateUserItemData).toHaveBeenLastCalledWith("book-1", { PlaybackPositionTicks: 0, Played: false });
    tree.unmount();
    await settle();
    expect(mockCloseBook).toHaveBeenCalledWith("t1");
  });

  it("lands a relayout on its page only once the viewer has the new page count", async () => {
    mockOpenBook.mockResolvedValue({ token: "t1", kind: "text", pages: 3, title: "Novel" });
    mockRelayout.mockResolvedValue({ page: 5, pages: 8 });
    await act(async () => {
      TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    expect(mockViewerProps.pages).toBe(3);

    await act(async () => {
      mockViewerProps.topRight.props.onBigger();
    });
    await settle();
    expect(mockRelayout).toHaveBeenCalledWith("t1", expect.any(Number), expect.objectContaining({ fontSize: expect.any(Number) }), undefined);
    expect(mockViewerProps.pages).toBe(8);
    expect(mockGoTo).toHaveBeenCalledTimes(1);
    expect(mockGoTo).toHaveBeenCalledWith(8, 5, 1, "fade");
  });

  it("swaps in the sharper render once a zoom settles", async () => {
    await act(async () => {
      TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    await act(async () => {
      mockViewerProps.onZoomSettled(2);
    });
    await settle();
    expect(mockRenderPage).toHaveBeenCalledWith("t1", 1, 2, expect.any(Object));
    expect(mockViewerProps.uriAt(1)).toBe("file:///cache/books/t1/1-2.jpg");
  });

  const beginning = { chapter: 0, offset: 0, progress: 0 };
  const passage = { chapter: 1, offset: 500, progress: 0.42 };
  const earlier = { chapter: 1, offset: 400, progress: 0.4 };
  const later = { chapter: 1, offset: 900, progress: 0.6 };
  const resizedPositions = [beginning, earlier, later];
  const readout = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(Text).at(-1)!.props.children;
  const changeFont = (key: string) => mockViewerProps.topRight.props[key === "bigger" ? "onBigger" : "onSmaller"]();

  async function openText() {
    mockPlaybackTicks = 4_200_000;
    mockOpenBook.mockResolvedValue({ token: "t1", kind: "text", pages: 3, title: "Novel", positions: [beginning, passage, later] });
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    return tree;
  }

  it("keeps the same chapter and text offset through repeated resizing and rotation", async () => {
    const tree = await openText();
    expect(readout(tree)).toBe("2 / 3");
    mockRelayout.mockResolvedValue({ page: 1, pages: 3, position: passage, positions: resizedPositions });
    for (const key of ["bigger", "smaller", "bigger"]) {
      await act(async () => changeFont(key));
      await settle();
      expect(mockRelayout).toHaveBeenLastCalledWith("t1", 1, expect.any(Object), passage);
      expect(readout(tree)).toBe("2 / 3");
    }
    mockWindow = { width: 800, height: 1000, scale: 2, fontScale: 1 };
    await act(async () => tree.update(<BookReaderScreen />));
    await settle();
    expect(mockRelayout).toHaveBeenLastCalledWith("t1", 1, expect.objectContaining({ pageWidth: 800, pageHeight: 1000 }), passage);
    expect(readout(tree)).toBe("2 / 3");
    await act(async () => jest.advanceTimersByTimeAsync(2000));
    expect(mockUpdateUserItemData).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  it("adopts a new text anchor only after an actual page turn, even back to a previous landing", async () => {
    const tree = await openText();
    mockRelayout.mockResolvedValue({ page: 1, pages: 3, position: passage, positions: resizedPositions });
    await act(async () => changeFont("bigger"));
    await settle();
    await act(async () => mockViewerProps.onIndexChange(2));
    expect(readout(tree)).toBe("3 / 3");
    await act(async () => mockViewerProps.onIndexChange(1));
    expect(readout(tree)).toBe("2 / 3");
    mockRelayout.mockResolvedValue({ page: 2, pages: 4, position: earlier, positions: [beginning, beginning, earlier, later] });
    await act(async () => changeFont("smaller"));
    await settle();
    expect(mockRelayout).toHaveBeenLastCalledWith("t1", 1, expect.any(Object), earlier);
    expect(readout(tree)).toBe("3 / 4");
    act(() => tree.unmount());
  });

  it("queues rapid font presses around one anchor and pauses page turns until they settle", async () => {
    const tree = await openText();
    let finish!: (value: object) => void;
    mockRelayout.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    mockRelayout.mockResolvedValueOnce({ page: 3, pages: 5, position: passage, positions: [beginning, beginning, earlier, earlier, later] });
    await act(async () => {
      changeFont("bigger");
      changeFont("bigger");
    });
    expect(mockRelayout).toHaveBeenCalledTimes(1);
    expect(mockViewerProps.navigationDisabled).toBe(true);
    await act(async () => finish({ page: 2, pages: 4, position: passage, positions: [beginning, beginning, earlier, later] }));
    await settle();
    expect(mockRelayout.mock.calls.map((call) => call[2].fontSize)).toEqual([22, 26]);
    expect(mockRelayout.mock.calls.map((call) => call[3])).toEqual([passage, passage]);
    expect(mockRelayout.mock.calls[1][1]).toBe(2);
    expect(mockViewerProps.navigationDisabled).toBe(false);
    expect(readout(tree)).toBe("4 / 5");
    act(() => tree.unmount());
  });

  it("does not mark a book finished or replace a pending progress write when resizing lands on the last page", async () => {
    const tree = await openText();
    await act(async () => mockViewerProps.onIndexChange(0));
    mockRelayout.mockResolvedValue({ page: 0, pages: 1, position: beginning, positions: [beginning] });
    await act(async () => changeFont("smaller"));
    await settle();
    await act(async () => jest.advanceTimersByTimeAsync(2000));
    expect(mockUpdateUserItemData).toHaveBeenCalledTimes(1);
    expect(mockUpdateUserItemData).toHaveBeenCalledWith("book-1", { PlaybackPositionTicks: 0, Played: false });
    expect(readout(tree)).toBe("1 / 1");
    act(() => tree.unmount());
  });

  it("shows a text book's page and page count, and the new page and count after a font change", async () => {
    const tree = await openText();
    expect(readout(tree)).toBe("2 / 3");
    mockRelayout.mockResolvedValue({ page: 4, pages: 9, position: passage, positions: Array.from({ length: 9 }, () => passage) });
    await act(async () => changeFont("bigger"));
    await settle();
    expect(readout(tree)).toBe("5 / 9");
    act(() => tree.unmount());
  });

  it("gives the viewer a play/pause text size hint on TV for a text book only", async () => {
    const wasTV = Platform.isTV;
    Object.defineProperty(Platform, "isTV", { value: true, configurable: true });
    try {
      const text = await openText();
      expect(mockViewerProps.tvHint.props).toEqual(expect.objectContaining({ symbol: "playpause.fill", label: "Text size", value: "2 / 4" }));
      mockRelayout.mockResolvedValue({ page: 1, pages: 3, position: passage, positions: resizedPositions });
      await act(async () => mockViewerProps.onPlayPause());
      await settle();
      expect(mockViewerProps.tvHint.props.value).toBe("3 / 4");
      act(() => text.unmount());
      mockOpenBook.mockResolvedValue({ token: "t1", kind: "fixed", pages: 3, title: "Comic" });
      let fixed!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        fixed = TestRenderer.create(<BookReaderScreen />);
      });
      await settle();
      expect(mockViewerProps.tvHint).toBeUndefined();
      act(() => fixed.unmount());
    } finally {
      Object.defineProperty(Platform, "isTV", { value: wasTV, configurable: true });
    }
  });

  it("gives a text book a text size control that stops at the smallest and largest size, and no hint off TV", async () => {
    const tree = await openText();
    expect(mockViewerProps.tvHint).toBeUndefined();
    expect(mockViewerProps.topRight.props).toEqual(expect.objectContaining({ smallerLabel: "Smaller text", biggerLabel: "Bigger text", canSmaller: true, canBigger: true }));
    mockRelayout.mockResolvedValue({ page: 1, pages: 3, position: passage, positions: resizedPositions });
    await act(async () => changeFont("smaller"));
    await settle();
    expect(mockViewerProps.topRight.props.canSmaller).toBe(false);
    for (let step = 0; step < 3; step++) {
      await act(async () => changeFont("bigger"));
      await settle();
    }
    expect(mockViewerProps.topRight.props).toEqual(expect.objectContaining({ canSmaller: true, canBigger: false }));
    act(() => tree.unmount());
  });

  it("keeps page counts for fixed books", async () => {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    expect(readout(tree)).toBe("2 / 3");
    act(() => tree.unmount());
  });

  /** renderPage held until the test lands it, keyed by page, zoom and the page width asked for. */
  function holdRenders() {
    const held = new Map<string, () => void>();
    mockRenderPage.mockImplementation(
      (_token: string, index: number, zoom: number, layout: { pageWidth: number }) =>
        new Promise((resolve) => held.set(`${index}-${zoom}-${layout.pageWidth}`, () => resolve({ uri: `file:///cache/books/t1/${index}-${zoom}-${layout.pageWidth}.jpg`, width: 1, height: 1 }))),
    );
    return async (key: string) => {
      await act(async () => held.get(key)?.());
      await settle();
    };
  }

  it("shows the page on screen before its neighbours finish", async () => {
    const land = holdRenders();
    await act(async () => {
      TestRenderer.create(<BookReaderScreen />);
    });
    await settle();

    await land("1-1-1000");
    expect(mockViewerProps.uriAt(1)).toBe("file:///cache/books/t1/1-1-1000.jpg");
    expect(mockViewerProps.uriAt(0)).toBe("");
  });

  it("commits a page stepped onto mid-render without waiting for its batch", async () => {
    const land = holdRenders();
    await act(async () => {
      TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    await land("1-1-1000");

    // Page 2 is still in flight from the first window's batch; stepping onto it must not
    // wait for page 0.
    await act(async () => {
      mockViewerProps.onIndexChange(2);
    });
    await land("2-1-1000");
    expect(mockViewerProps.uriAt(2)).toBe("file:///cache/books/t1/2-1-1000.jpg");
    expect(mockViewerProps.uriAt(0)).toBe("");
  });

  it("a relayout landing after the reader closed changes nothing", async () => {
    mockOpenBook.mockResolvedValue({ token: "t1", kind: "text", pages: 3, title: "Novel" });
    let landRelayout!: (result: { page: number; pages: number }) => void;
    mockRelayout.mockImplementation(() => new Promise((resolve) => (landRelayout = resolve)));
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    await act(async () => {
      mockViewerProps.topRight.props.onBigger();
    });

    tree.unmount();
    await settle();
    const rendersBefore = mockRenderPage.mock.calls.length;
    await act(async () => {
      landRelayout({ page: 5, pages: 8 });
    });
    await settle();
    expect(mockRenderPage.mock.calls.length).toBe(rendersBefore);
    expect(mockGoTo).not.toHaveBeenCalled();
    expect(mockCloseBook).toHaveBeenCalledTimes(1);
  });

  it("drops renders made for the size before a rotation and draws the page again", async () => {
    const land = holdRenders();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<BookReaderScreen />);
    });
    await settle();
    await act(async () => {
      mockViewerProps.onZoomSettled(2);
    });

    mockWindow = { width: 800, height: 1000, scale: 2, fontScale: 1 };
    await act(async () => tree.update(<BookReaderScreen />));
    await settle();
    await land("1-1-1000");
    await land("1-2-1000");
    expect(mockViewerProps.uriAt(1)).toBe("");

    await land("1-1-800");
    expect(mockViewerProps.uriAt(1)).toBe("file:///cache/books/t1/1-1-800.jpg");
    await land("1-2-800");
    expect(mockViewerProps.uriAt(1)).toBe("file:///cache/books/t1/1-2-800.jpg");
  });
});
