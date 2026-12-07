import type { JellyfinVideoItem } from "@/types/jellyfin";
import { itemGlyph } from "@/utils/itemGlyph";

const item = (fields: Partial<JellyfinVideoItem>) => ({ Id: "1", Name: "Item", ...fields }) as JellyfinVideoItem;

describe("itemGlyph", () => {
  it("gives a book the book glyph, audio the note and a video the screen", () => {
    expect(itemGlyph(item({ Type: "Book" }))).toBe("book-outline");
    expect(itemGlyph(item({ Type: "Audio" }))).toBe("musical-note-outline");
    expect(itemGlyph(item({ Type: "Movie" }))).toBe("tv-outline");
  });
});
