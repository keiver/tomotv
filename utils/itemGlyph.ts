import { isAudioItem, isBook } from "@/services/jellyfinApi";
import type { JellyfinVideoItem } from "@/types/jellyfin";
import type { Ionicons } from "@expo/vector-icons";

/** The glyph that stands in for a playable item with no artwork: a card's poster, the info panel's hero. */
export function itemGlyph(item: JellyfinVideoItem): keyof typeof Ionicons.glyphMap {
  return isAudioItem(item) ? "musical-note-outline" : isBook(item) ? "book-outline" : "tv-outline";
}
