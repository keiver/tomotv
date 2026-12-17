/**
 * The order getAudioTracks hands the native side, which orderAudioTracks then mirrors into the
 * position → stream mapping. A mismatch between the two maps the next switch to the wrong stream.
 */
import { getAudioTracks } from "@/services/multiAudioLoader";
import { openingAudioStreamIndex, orderAudioTracks } from "../videoPlayback/audioTracks";
import type { JellyfinVideoItem } from "@/types/jellyfin";

const item = (streams: JellyfinVideoItem["MediaStreams"]): JellyfinVideoItem => ({ Id: "item", Name: "Item", MediaStreams: streams }) as JellyfinVideoItem;

const audio = (index: number, language: string, isDefault = false) =>
  ({ Index: index, Type: "Audio", Language: language, Codec: "aac", Channels: 2, DisplayTitle: `${language.toUpperCase()} (AAC Stereo)`, IsDefault: isDefault }) as NonNullable<
    JellyfinVideoItem["MediaStreams"]
  >[number];

describe("audio track ordering", () => {
  it("lists the tracks in the file's order when the default-flagged one is not first", () => {
    const tracks = getAudioTracks(item([audio(1, "eng"), audio(8, "und", true), audio(9, "fra")]));

    expect(tracks.map((t) => t.Index)).toEqual([1, 8, 9]);
    expect(orderAudioTracks(tracks)).toEqual([1, 8, 9]);
  });

  it("opens on the file's default-flagged track where it sits", () => {
    expect(openingAudioStreamIndex(getAudioTracks(item([audio(1, "eng"), audio(8, "und", true)])))).toBe(8);
  });

  it("opens on the first default-flagged track when several are flagged", () => {
    expect(openingAudioStreamIndex(getAudioTracks(item([audio(1, "eng"), audio(8, "und", true), audio(9, "fra", true)])))).toBe(8);
  });

  it("opens on the first track when none is flagged", () => {
    expect(openingAudioStreamIndex(getAudioTracks(item([audio(1, "eng"), audio(8, "und")])))).toBe(1);
  });

  it("maps a single track", () => {
    expect(orderAudioTracks(getAudioTracks(item([audio(1, "eng", true)])))).toEqual([1]);
  });

  it("maps nothing for a silent item", () => {
    expect(orderAudioTracks(getAudioTracks(item([])))).toEqual([]);
    expect(openingAudioStreamIndex(getAudioTracks(item([])))).toBeNull();
  });
});
