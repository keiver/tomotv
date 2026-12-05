const mockOpenBook = jest.fn();
const mockRelayoutBook = jest.fn();
jest.mock("react-native", () => ({
  Platform: { OS: "ios" },
  NativeModules: { BookRenderer: { openBook: (...args: unknown[]) => mockOpenBook(...args), relayoutBook: (...args: unknown[]) => mockRelayoutBook(...args) } },
}));

import { openBook, relayoutBook } from "@/services/bookRenderer";

const layout = { pageWidth: 390, pageHeight: 844, scale: 2, fontSize: 19 };
const position = { chapter: 2, offset: 1234, progress: 0.42 };

test("carries native text positions to the reader and sends the retained text anchor back on relayout", async () => {
  mockOpenBook.mockResolvedValue({ token: "t1", kind: "text", pages: 1, title: "Novel", positions: [position] });
  expect((await openBook("file:///novel.epub", layout)).positions).toEqual([position]);
  mockRelayoutBook.mockResolvedValue({
    page: 1,
    pages: 2,
    position,
    positions: [
      { ...position, offset: 0 },
      { ...position, offset: 1000 },
    ],
  });
  const result = await relayoutBook("t1", 0, { ...layout, fontSize: 26 }, position);
  expect(mockRelayoutBook).toHaveBeenCalledWith({ token: "t1", page: 0, ...layout, fontSize: 26, anchor: { chapter: 2, offset: 1234 } });
  expect(result.position).toEqual(position);
  expect(result.positions?.[1].offset).toBe(1000);
});

test("supports native builds without text positions while they await a rebuild", async () => {
  mockOpenBook.mockResolvedValue({ token: "t1", kind: "text", pages: 3, title: "Novel" });
  expect((await openBook("file:///novel.epub", layout)).positions).toBeUndefined();
  mockRelayoutBook.mockResolvedValue({ page: 1, pages: 4 });
  expect(await relayoutBook("t1", 1, layout)).toMatchObject({ page: 1, pages: 4 });
  expect(mockRelayoutBook).toHaveBeenLastCalledWith({ token: "t1", page: 1, ...layout });
});
