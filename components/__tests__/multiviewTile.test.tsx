/** A multiview tile. A spot: its live session, the channel's logo until that plays. A strip card: its picture, else the logo. The focused spot and the sound spot wear a glass title pill; a focus ring that takes no space. */
import React from "react";
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

let mockFrame: { uri: string; cacheKey: string } | undefined;
jest.mock("@keiver/tomo-live/src/clip", () => ({ LiveClipView: (props: object) => require("react").createElement("LiveClipView", props) }));
jest.mock("@/hooks/useLiveFrame", () => ({ useLiveFrame: () => mockFrame }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312" }) }));
let mockLogo: { uri: string } | undefined;
jest.mock("@/services/itemArtwork", () => ({ posterSource: () => mockLogo }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => (key === "liveTv.timeLeft" ? "{time} left" : key === "common.durationMinutes" ? "{minutes}m" : key) }));
jest.mock("expo-image", () => ({ Image: (props: object) => require("react").createElement("Image", props) }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: (props: object) => require("react").createElement("Ionicons", props) }));
jest.mock("@/components/live-tv/multiview-freshness", () => ({ MultiviewFreshnessBadge: (props: object) => require("react").createElement("MultiviewFreshnessBadge", props) }));

import { airingLine, MultiviewTile } from "@/components/live-tv/multiview-tile";

const NOW = Date.parse("2026-11-05T20:00:00Z");
const URL = "http://127.0.0.1:5000/t/master.m3u8";
const LOGO = { uri: "https://jf/Items/c1/Images/Primary" };
const channel = { Id: "c1", Name: "Channel One", Type: "TvChannel" } as never;
const rect = { x: 0, y: 0, width: 320, height: 180 };
const program = { Name: "Evening News", StartDate: "2026-11-05T19:30:00Z", EndDate: "2026-11-05T20:45:00Z" };
type ClipProps = { uri: string | null; live: boolean; muted: boolean; onFailed: () => void; onPlaying: (event: { nativeEvent: { playing: boolean } }) => void };

function render(props: Partial<React.ComponentProps<typeof MultiviewTile>> = {}) {
  const onSelect = jest.fn();
  const onFailed = jest.fn();
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<MultiviewTile channel={channel} rect={rect} main={false} liveUrl={null} visible nowMs={NOW} onSelect={onSelect} onFailed={onFailed} {...props} />);
  });
  const clips = tree.root.findAllByType("LiveClipView" as never);
  return { tree, clip: clips[0]?.props as ClipProps | undefined, onSelect, onFailed };
}
const images = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType("Image" as never).map((image) => image.props.source);
const logoCover = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-tile-logo");
const spinner = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-tile-waiting");

beforeEach(() => {
  jest.useFakeTimers();
  mockFrame = { uri: "file:///pool/c1/live-1-3.jpg", cacheKey: "live-c1-1-3" };
  mockLogo = LOGO;
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe("MultiviewTile", () => {
  it("plays its live session with sound when it is the main, muted otherwise", () => {
    expect(render({ main: true, liveUrl: URL }).clip).toMatchObject({ uri: URL, live: true, muted: false });
    expect(render({ liveUrl: URL }).clip).toMatchObject({ uri: URL, live: true, muted: true });
  });

  describe("a strip card", () => {
    it("shows its picture and plays nothing: no player and no spinner", () => {
      const { tree, clip } = render();
      expect(clip).toBeUndefined();
      expect(images(tree)).toEqual([mockFrame, LOGO]);
      expect(spinner(tree)).toHaveLength(0);
    });

    it("marks its picture with the channel logo top-right over a corner scrim and a freshness badge top-left", () => {
      const { tree } = render();
      expect(tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-tile-corner-logo")).toHaveLength(1);
      expect(tree.root.findAllByType("MultiviewFreshnessBadge" as never)).toHaveLength(1);
    });

    it("keeps the freshness badge on and names the channel in the pill only once focused", () => {
      const { tree } = render();
      const badge = () => tree.root.findAllByType("MultiviewFreshnessBadge" as never);
      const names = () =>
        tree.root
          .findAllByType(Text)
          .map((node) => node.props.children)
          .filter((child) => typeof child === "string");
      expect(badge()).toHaveLength(1);
      expect(names()).toHaveLength(0);
      act(() => tree.root.findByType(TouchableOpacity).props.onFocus());
      expect(names()).toEqual(["Channel One"]);
      expect(badge()).toHaveLength(1);
    });

    it("shows no corner logo and no badge before its first picture", () => {
      mockFrame = undefined;
      const { tree } = render();
      expect(tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-tile-corner-logo")).toHaveLength(0);
      expect(tree.root.findAllByType("MultiviewFreshnessBadge" as never)).toHaveLength(0);
    });

    it("shows the channel's logo, never black, until a picture arrives", () => {
      mockFrame = undefined;
      expect(images(render().tree)).toEqual([LOGO]);
    });

    it("shows a TV glyph for a channel with no logo until a picture arrives", () => {
      mockFrame = undefined;
      mockLogo = undefined;
      const { tree } = render();
      expect(images(tree)).toHaveLength(0);
      expect(tree.root.findAllByType("Ionicons" as never).map((icon) => icon.props.name)).toEqual(["tv-outline"]);
    });
  });

  describe("a spot", () => {
    it("with no live session shows the channel's logo alone: no player, no still picture and no spinner", () => {
      const { tree, clip } = render({ spot: true });
      expect(clip).toBeUndefined();
      expect(images(tree)).toEqual([LOGO]);
      expect(logoCover(tree)).toHaveLength(1);
      expect(spinner(tree)).toHaveLength(0);
      expect(tree.root.findAllByType("MultiviewFreshnessBadge" as never)).toHaveLength(0);
    });

    it("shows the logo and a spinner until it first plays, then holds its picture through a rebuffer with no spinner", () => {
      const onPlaying = jest.fn();
      const { tree, clip } = render({ spot: true, main: true, liveUrl: URL, onPlaying });
      expect(onPlaying).not.toHaveBeenCalled();
      expect(clip).toMatchObject({ uri: URL, live: true });
      expect(images(tree)).toEqual([LOGO]);
      expect(spinner(tree)).toHaveLength(1);
      expect(tree.root.findByType(ActivityIndicator).props.color).toBe("#FFC312");
      act(() => clip!.onPlaying({ nativeEvent: { playing: true } }));
      expect(onPlaying).toHaveBeenCalledWith("c1", URL);
      expect(logoCover(tree)).toHaveLength(0);
      expect(spinner(tree)).toHaveLength(0);
      // The live edge dips out of playing: the picture stays, no spinner returns over a channel that already played.
      act(() => tree.root.findAllByType("LiveClipView" as never)[0].props.onPlaying({ nativeEvent: { playing: false } }));
      expect(logoCover(tree)).toHaveLength(0);
      expect(spinner(tree)).toHaveLength(0);
    });

    it("shows a spinner with the logo while its live session is on its way, and the note with no spinner once it cannot play", () => {
      const opening = render({ spot: true, main: true, opening: true });
      expect(logoCover(opening.tree)).toHaveLength(1);
      expect(spinner(opening.tree)).toHaveLength(1);
      const off = render({ spot: true, failed: true });
      expect(spinner(off.tree)).toHaveLength(0);
      expect(off.tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-tile-warn")).toHaveLength(1);
    });

    it("shows a TV glyph for a channel with no logo", () => {
      mockLogo = undefined;
      expect(
        render({ spot: true })
          .tree.root.findAllByType("Ionicons" as never)
          .map((icon) => icon.props.name),
      ).toEqual(["tv-outline"]);
    });

    it("played by the app's player opens no player of its own, and shows the logo only until that player plays", () => {
      const opening = render({ spot: true, main: true, liveUrl: URL, inPlayer: { playing: false } });
      expect(opening.clip).toBeUndefined();
      expect(images(opening.tree)).toEqual([LOGO]);
      const playing = render({ spot: true, main: true, liveUrl: URL, inPlayer: { playing: true } });
      expect(playing.clip).toBeUndefined();
      expect(images(playing.tree)).toHaveLength(0);
    });
  });

  it("shows a glass title pill on the focused spot: channel, programme and time left, one name when they match", () => {
    const names = (tree: TestRenderer.ReactTestRenderer) =>
      tree.root
        .findAllByType(Text)
        .map((node) => node.props.children)
        .filter((child) => typeof child === "string");
    expect(airingLine(program, NOW)).toBe("Evening News · 45m left");
    expect(airingLine(program, Date.parse("2026-11-05T21:00:00Z"))).toBeNull();
    expect(airingLine({ ...program, Name: "channel one" }, NOW, "Channel One")).toBe("45m left");
    // A satellite spot that has played draws the pill only once it is focused.
    const spot = render({ spot: true, liveUrl: URL, program });
    act(() => spot.clip!.onPlaying({ nativeEvent: { playing: true } }));
    expect(names(spot.tree)).toHaveLength(0);
    act(() => spot.tree.root.findByType(TouchableOpacity).props.onFocus());
    expect(names(spot.tree)).toEqual(["Channel One · Evening News · 45m left"]);
    expect(spot.tree.root.findByType(TouchableOpacity).props.accessibilityLabel).toBe("Channel One, Evening News · 45m left");
    // The programme shares the channel's name: one name on the pill.
    const same = render({ spot: true, liveUrl: URL, program: { ...program, Name: "Channel One" } });
    act(() => same.tree.root.findByType(TouchableOpacity).props.onFocus());
    expect(names(same.tree)).toEqual(["Channel One · 45m left"]);
    // A focused strip card names the channel alone; its freshness stays in the standalone badge.
    const strip = render({ program });
    act(() => strip.tree.root.findByType(TouchableOpacity).props.onFocus());
    expect(names(strip.tree)).toEqual(["Channel One"]);
    expect(strip.tree.root.findAllByType("MultiviewFreshnessBadge" as never)).toHaveLength(1);
  });

  it("fades the focused title pill out a short while after it takes focus", () => {
    const { tree } = render({ program });
    const named = () => tree.root.findAllByType(Text).some((node) => node.props.children === "Channel One");
    act(() => tree.root.findByType(TouchableOpacity).props.onFocus());
    expect(named()).toBe(true);
    act(() => jest.advanceTimersByTime(3500));
    expect(named()).toBe(false);
  });

  it("keeps the pill and spinner up while a focused spot is still opening", () => {
    const { tree } = render({ spot: true, liveUrl: URL });
    act(() => tree.root.findByType(TouchableOpacity).props.onFocus());
    expect(spinner(tree)).toHaveLength(1);
    act(() => jest.advanceTimersByTime(4000));
    expect(spinner(tree)).toHaveLength(1);
  });

  it("shows the name and spinner on any opening spot, even unfocused", () => {
    const { tree } = render({ spot: true, liveUrl: URL });
    expect(spinner(tree)).toHaveLength(1);
    expect(tree.root.findAllByType(Text).some((node) => node.props.children === "Channel One")).toBe(true);
  });

  it("takes no border space, so its picture meets the line, and draws focus as a ring over the picture", () => {
    const { tree } = render();
    const touch = tree.root.findByType(TouchableOpacity);
    expect(StyleSheet.flatten(touch.props.style).borderWidth).toBeUndefined();
    expect(tree.root.findAll((node) => node.type === View && StyleSheet.flatten(node.props.style)?.boxShadow !== undefined)).toHaveLength(1);
    const ring = () => tree.root.findAll((node) => node.type === View && StyleSheet.flatten(node.props.style)?.borderColor === "#FFC312" && StyleSheet.flatten(node.props.style)?.bottom === 0);
    expect(ring()).toHaveLength(0);
    act(() => touch.props.onFocus());
    expect(StyleSheet.flatten(tree.root.findByType(TouchableOpacity).props.style).borderWidth).toBeUndefined();
    expect(ring()).toHaveLength(1);
    expect(StyleSheet.flatten(ring()[0].props.style)).toMatchObject({ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderWidth: 4 });
  });

  it("on a touch screen gives the spot with the sound the accent box with no focus, and the others none", () => {
    const ring = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((node) => node.type === View && StyleSheet.flatten(node.props.style)?.borderColor === "#FFC312");
    expect(ring(render({ main: true }).tree)).toHaveLength(1);
    expect(ring(render().tree)).toHaveLength(0);
  });

  it("says softly over its picture that a channel that failed to open cannot play, and nothing while it plays live", () => {
    const warn = (props: Partial<React.ComponentProps<typeof MultiviewTile>>) => render(props).tree.root.findAll((node) => node.type === View && node.props.testID === "multiview-tile-warn").length;
    expect(warn({ main: true, failed: true })).toBe(1);
    expect(warn({ main: true })).toBe(0);
    expect(warn({ main: true, failed: true, liveUrl: URL })).toBe(0);
  });

  it("lets its player go while the screen is covered", () => {
    expect(render({ liveUrl: URL, visible: false }).clip).toBeUndefined();
    expect(render({ spot: true, liveUrl: URL, visible: false }).clip).toBeUndefined();
  });

  it("names its channel when its player fails, when selected and when held", () => {
    const onLongPress = jest.fn();
    const { tree, clip, onFailed, onSelect } = render({ liveUrl: URL, onLongPress });
    clip!.onFailed();
    expect(onFailed).toHaveBeenCalledWith("c1");
    act(() => tree.root.findByType(TouchableOpacity).props.onPress());
    expect(onSelect).toHaveBeenCalledWith("c1");
    act(() => tree.root.findByType(TouchableOpacity).props.onLongPress());
    expect(onLongPress).toHaveBeenCalledWith("c1");
  });

  it("drawn over the app's player, is clear with no picture of its own, and carries the ring and the buttons", () => {
    const actions = <View testID="spot-actions" />;
    const { tree, clip } = render({ main: true, overlay: { actions } });
    expect(clip).toBeUndefined();
    expect(images(tree)).toHaveLength(0);
    expect(StyleSheet.flatten(tree.root.findByType(TouchableOpacity).props.style).backgroundColor).toBe("transparent");
    expect(tree.root.findAll((node) => node.props.testID === "spot-actions")).not.toHaveLength(0);
    expect(tree.root.findByType(TouchableOpacity).findAllByProps({ testID: "spot-actions" })).toHaveLength(0);
    expect(spinner(tree)).toHaveLength(0);
  });

  it("drawn over the app's player, shows a spinner while that player is not playing, and none once it failed", () => {
    const overlay = { actions: <View /> };
    expect(spinner(render({ main: true, overlay, inPlayer: { playing: false } }).tree)).toHaveLength(1);
    expect(spinner(render({ main: true, overlay, inPlayer: { playing: true } }).tree)).toHaveLength(0);
    expect(spinner(render({ main: true, overlay, inPlayer: { playing: false }, failed: true }).tree)).toHaveLength(0);
  });
});
