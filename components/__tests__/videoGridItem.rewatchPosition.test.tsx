/** A watched card draws no bar, yet a press on it still opens at the position another device reached. */
import { VideoGridItem } from "@/components/video-grid-item";
import type { JellyfinVideoItem } from "@/types/jellyfin";

jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
jest.mock("expo-image", () => ({ Image: () => null }));

it("redraws when only the position moved", () => {
  const { compare } = VideoGridItem as unknown as { compare: (a: object, b: object) => boolean };
  const card = (ticks: number) => ({ index: 0, video: { Id: "v", Name: "v", Type: "Movie", UserData: { Played: true, PlaybackPositionTicks: ticks } } as JellyfinVideoItem });
  expect(compare(card(100), card(100))).toBe(true);
  expect(compare(card(100), card(700))).toBe(false);
});
