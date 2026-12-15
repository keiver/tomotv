/** The info panel's Stop circle outlives its recording while it holds focus, so tvOS focus never falls off the row. */
import { fittedSlot, InfoActionRow, sharesOneLine, twoLines } from "@/components/info-action-row";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("@/components/FocusableButton", () => ({ FocusableButton: () => null, BUTTON_BORDER_WIDTH: 3 }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));

const mounted: TestRenderer.ReactTestRenderer[] = [];
const create = (element: React.ReactElement) => {
  const renderer = TestRenderer.create(element);
  mounted.push(renderer);
  return renderer;
};
afterEach(() => act(() => mounted.splice(0).forEach((renderer) => renderer.unmount())));

const { FocusableButton } = jest.requireMock("@/components/FocusableButton") as { FocusableButton: React.ComponentType };
type CircleProps = { accessibilityLabel: string; onFocus: () => void; onBlur: () => void; onPress?: () => void };
const stopCircle = (renderer: TestRenderer.ReactTestRenderer) =>
  renderer.root.findAllByType(FocusableButton).find((node) => (node.props as CircleProps).accessibilityLabel === "liveTv.stopRecording")?.props as CircleProps | undefined;

describe("InfoActionRow stop circle", () => {
  it("stays, spent, while focused after the recording stops, and leaves with focus", async () => {
    const stop = jest.fn(async () => true);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow onStopRecording={stop} />);
    });
    await act(async () => stopCircle(renderer)!.onFocus());
    await act(async () => renderer.update(<InfoActionRow />));
    const spent = stopCircle(renderer);
    expect(spent).toBeDefined();
    expect(spent!.onPress).toBeUndefined();
    await act(async () => spent!.onBlur());
    expect(stopCircle(renderer)).toBeUndefined();
  });

  it("goes at once when the recording stops without focus on it", async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow onStopRecording={jest.fn(async () => true)} />);
    });
    await act(async () => renderer.update(<InfoActionRow />));
    expect(stopCircle(renderer)).toBeUndefined();
  });
});

describe("InfoActionRow played toggle wording", () => {
  const labels = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findAllByType(FocusableButton).map((node) => (node.props as CircleProps).accessibilityLabel);
  const words = (renderer: TestRenderer.ReactTestRenderer) => {
    const { Text } = jest.requireActual("react-native");
    return renderer.root.findAllByType(Text).map((node: TestRenderer.ReactTestInstance) => node.props.children);
  };

  it("says read for a book and watched for everything else", async () => {
    const toggle = jest.fn(async () => true);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow read onToggleWatched={toggle} />);
    });
    expect(labels(renderer)).toEqual(["info.markRead"]);
    expect(words(renderer)).toContain("info.markRead");
    await act(async () => renderer.update(<InfoActionRow read isPlayed onToggleWatched={toggle} />));
    expect(labels(renderer)).toEqual(["info.markUnread"]);
    expect(words(renderer)).toContain("info.markUnread");
    await act(async () => renderer.update(<InfoActionRow onToggleWatched={toggle} />));
    expect(labels(renderer)).toEqual(["info.markWatched"]);
    expect(words(renderer)).toContain("info.markWatched");
    await act(async () => renderer.update(<InfoActionRow isPlayed onToggleWatched={toggle} />));
    expect(words(renderer)).toContain("info.markUnwatched");
  });

  it("names the next press under the favorite and progress toggles, on two lines", async () => {
    const { Text } = jest.requireActual("react-native");
    const props = { onToggleFavorite: jest.fn(async () => true), onToggleProgress: jest.fn(() => true) };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow {...props} />);
    });
    expect(words(renderer).slice(0, 2)).toEqual(["info.addFavorite", "info.clearProgress"]);
    expect(renderer.root.findAllByType(Text)[0].props.numberOfLines).toBe(2);
    const { StyleSheet } = jest.requireActual("react-native");
    expect(StyleSheet.flatten(renderer.root.findAllByType(Text)[0].props.style).maxWidth).toBe(68);
    await act(async () => renderer.update(<InfoActionRow {...props} isFavorite cleared />));
    expect(words(renderer).slice(0, 2)).toEqual(["info.removeFavorite", "info.restoreProgress"]);
  });

  it("never shrinks a label's font to fit", async () => {
    const { Text } = jest.requireActual("react-native");
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow isFavorite onToggleFavorite={jest.fn(async () => true)} />);
    });
    const label = renderer.root.findAllByType(Text)[0].props;
    expect(label.adjustsFontSizeToFit).toBeUndefined();
    expect(label.minimumFontScale).toBeUndefined();
  });

  it("widens each slot and its label when the row has room to spare", async () => {
    const { StyleSheet, Text, View } = jest.requireActual("react-native");
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow onToggleFavorite={jest.fn(async () => true)} onToggleProgress={jest.fn(() => true)} />);
    });
    await act(async () => renderer.root.findAllByType(View)[0].props.onLayout({ nativeEvent: { layout: { width: 400 } } }));
    expect(StyleSheet.flatten(renderer.root.findAllByType(FocusableButton)[0].parent!.props.style).width).toBe(84);
    expect(StyleSheet.flatten(renderer.root.findAllByType(Text)[0].props.style).maxWidth).toBe(76);
  });

  it("breaks a label at the space nearest its middle and leaves a one-word label whole", () => {
    expect(twoLines("Remove from favorites")).toBe("Remove from\nfavorites");
    expect(twoLines("Mark as unwatched")).toBe("Mark as\nunwatched");
    expect(twoLines("Clear progress")).toBe("Clear\nprogress");
    expect(twoLines("Find subtitles")).toBe("Find\nsubtitles");
    expect(twoLines("Download")).toBe("Download");
  });

  it("draws a two-word label on two lines and keeps the spoken label unbroken", async () => {
    const { Text } = jest.requireActual("react-native");
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow extras={[{ key: "subtitles", icon: "text-outline", label: "Find subtitles", onPress: jest.fn() }]} />);
    });
    expect(renderer.root.findAllByType(Text)[0].props.children).toBe("Find\nsubtitles");
    expect((renderer.root.findByType(FocusableButton).props as CircleProps).accessibilityLabel).toBe("Find subtitles");
  });

  it("reports a book marked as read after the write lands", async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow read onToggleWatched={jest.fn(async () => true)} />);
    });
    await act(async () => (renderer.root.findByType(FocusableButton).props as CircleProps).onPress!());
    expect(words(renderer)).toContain("info.markedRead");
  });
});

describe("InfoActionRow layout", () => {
  it("wraps its circles inside the panel's width instead of overflowing it", async () => {
    const { StyleSheet, View } = jest.requireActual("react-native");
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow onToggleFavorite={jest.fn(async () => true)} onToggleWatched={jest.fn(async () => true)} />);
    });
    const [wrap, row] = renderer.root.findAllByType(View).map((node: TestRenderer.ReactTestInstance) => StyleSheet.flatten(node.props.style));
    expect(wrap).toMatchObject({ alignSelf: "stretch", maxWidth: "100%" });
    expect(row).toMatchObject({ flexDirection: "row", flexWrap: "wrap", justifyContent: "center" });
  });

  it("narrows the touch slots so five circles share a 375pt iPhone's 319pt card, keeps full size when that would go under 56pt, and widens them up to 84pt when there is room", () => {
    expect(fittedSlot(319, 5)).toEqual({ slot: 63, circle: 59 });
    expect(fittedSlot(400, 4)).toEqual({ slot: 84, circle: 66 });
    expect(fittedSlot(320, 4)).toEqual({ slot: 80, circle: 66 });
    expect(fittedSlot(319, 6)).toEqual({ slot: 76, circle: 66 });
    expect(fittedSlot(0, 5)).toEqual({ slot: 76, circle: 66 });
  });

  it("says toggles and actions share one line when every circle fits at full size with the gap between them: four on a 393pt iPhone's 337pt card, seven on a landscape iPhone's 560pt and an iPad's 600pt", () => {
    expect(sharesOneLine(337, 4)).toBe(true);
    expect(sharesOneLine(337, 5)).toBe(false);
    expect(sharesOneLine(560, 7)).toBe(true);
    expect(sharesOneLine(600, 7)).toBe(true);
    expect(sharesOneLine(600, 8)).toBe(false);
    expect(sharesOneLine(0, 2)).toBe(false);
  });
});

describe("InfoActionRow toggles and actions", () => {
  const mountRow = async (props: React.ComponentProps<typeof InfoActionRow>) => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = create(<InfoActionRow {...props} />);
    });
    return renderer;
  };

  it("renders every control as its own circle, toggles first then actions", async () => {
    const renderer = await mountRow({
      onToggleFavorite: jest.fn(async () => true),
      onToggleWatched: jest.fn(async () => true),
      onToggleProgress: jest.fn(() => true),
      onToggleDownload: jest.fn(async () => true),
      downloadState: "none",
      extras: [{ key: "delete", icon: "trash-outline", label: "common.delete", destructive: true, onPress: jest.fn() }],
    });
    expect(renderer.root.findAllByType(FocusableButton).map((node) => (node.props as CircleProps).accessibilityLabel)).toEqual([
      "info.addFavorite",
      "info.markWatched",
      "info.clearProgress",
      "info.download",
      "common.delete",
    ]);
  });

  type Circle = { style: { backgroundColor: string }; icon: React.ReactElement<{ name: string; color: string }>; onFocus: () => void };
  const circles = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findAllByType(FocusableButton).map((node) => node.props as Circle);

  it("draws an action given an SF Symbol with that symbol, and one given an Ionicon with the Ionicon", async () => {
    const { SfSymbolIcon } = jest.requireActual("@/components/sf-symbol-icon");
    const { Ionicons } = jest.requireMock("@expo/vector-icons");
    const renderer = await mountRow({
      extras: [
        { key: "multiview", symbol: "rectangle.3.group", label: "liveTv.watchInMultiview", onPress: jest.fn() },
        { key: "subtitles", icon: "text-outline", label: "info.findSubtitles", onPress: jest.fn() },
      ],
    });
    const [multiview, subtitles] = circles(renderer);
    expect(multiview.icon.type).toBe(SfSymbolIcon);
    expect(multiview.icon.props.name).toBe("rectangle.3.group");
    expect(subtitles.icon.type).toBe(Ionicons);
    expect(subtitles.icon.props.name).toBe("text-outline");
  });

  it("gives a toggle that is on and one that is off the same circle, fills the icon of a toggle that is on and strikes a line through the outline icon of one that is off", async () => {
    const both = { onToggleFavorite: jest.fn(async () => true), onToggleWatched: jest.fn(async () => true), onToggleProgress: jest.fn(() => true) };
    const on = circles(await mountRow({ ...both, isFavorite: true, isPlayed: true, cleared: false }));
    const off = circles(await mountRow({ ...both, isFavorite: false, isPlayed: false, cleared: true }));
    expect(on[0].style.backgroundColor).toBe(off[0].style.backgroundColor);
    expect(on.map((circle) => circle.icon.props.name)).toEqual(["heart.fill", "eye.fill", "bookmark.fill"]);
    expect(off.map((circle) => circle.icon.props.name)).toEqual(["heart.slash", "eye.slash", "bookmark.slash"]);
  });

  it("draws a toggle that is off in the same accent as the download circle", async () => {
    const renderer = await mountRow({ isFavorite: false, onToggleFavorite: jest.fn(async () => true), onToggleDownload: jest.fn(async () => true), downloadState: "none" });
    const [favorite, download] = circles(renderer);
    expect(favorite.icon.props.color).toBe(download.icon.props.color);
  });

  it("fills only the focused circle and switches its icon to the ink that sits on the fill", async () => {
    const renderer = await mountRow({ isFavorite: true, onToggleFavorite: jest.fn(async () => true), onToggleWatched: jest.fn(async () => true) });
    const [rest] = circles(renderer);
    await act(async () => circles(renderer)[1].onFocus());
    const [favorite, watched] = circles(renderer);
    expect(favorite.style.backgroundColor).toBe(rest.style.backgroundColor);
    expect(watched.style.backgroundColor).not.toBe(rest.style.backgroundColor);
    expect(watched.icon.props.color).not.toBe(favorite.icon.props.color);
  });

  it("borders the action circles with the pill CTA's border width and leaves the toggles bare", async () => {
    const { BUTTON_BORDER_WIDTH } = jest.requireMock("@/components/FocusableButton") as { BUTTON_BORDER_WIDTH: number };
    const renderer = await mountRow({
      onToggleFavorite: jest.fn(async () => true),
      onToggleDownload: jest.fn(async () => true),
      downloadState: "none",
      extras: [{ key: "subtitles", icon: "text-outline", label: "info.findSubtitles", onPress: jest.fn() }],
    });
    const borders = renderer.root.findAllByType(FocusableButton).map((node) => (node.props as { style: { borderWidth: number } }).style.borderWidth);
    expect(borders).toEqual([0, BUTTON_BORDER_WIDTH, BUTTON_BORDER_WIDTH]);
  });

  it("puts the toggles and the actions in two groups that wrap as wholes, with a gap between them on a shared line and between the two lines, and keeps an actions-only set on one row", async () => {
    const { StyleSheet, View } = jest.requireActual("react-native");
    const extras = [{ key: "subtitles", icon: "text-outline" as const, label: "info.findSubtitles", onPress: jest.fn() }];
    const leftMargins = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findAllByType(FocusableButton).map((node) => StyleSheet.flatten(node.parent!.props.style).marginLeft ?? 0);
    const styleOf = (node: TestRenderer.ReactTestInstance) => StyleSheet.flatten(node.props.style) ?? {};
    const groupBoxes = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findAllByType(View).filter((node: TestRenderer.ReactTestInstance) => styleOf(node).rowGap !== undefined);
    const mixed = await mountRow({ onToggleFavorite: jest.fn(async () => true), onToggleDownload: jest.fn(async () => true), downloadState: "none", extras });
    const [box] = groupBoxes(mixed);
    expect(groupBoxes(mixed)).toHaveLength(1);
    expect(styleOf(box)).toMatchObject({ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", columnGap: 14, rowGap: 22 });
    const groups = box.findAllByType(View).filter((node: TestRenderer.ReactTestInstance) => styleOf(node).flexWrap === "wrap" && styleOf(node).rowGap === undefined);
    expect(groups.map((group: TestRenderer.ReactTestInstance) => group.findAllByType(FocusableButton).map((node) => (node.props as CircleProps).accessibilityLabel))).toEqual([
      ["info.addFavorite"],
      ["info.download", "info.findSubtitles"],
    ]);
    expect(leftMargins(mixed)).toEqual([0, 0, 0]);
    const actionsOnly = await mountRow({ extras });
    expect(groupBoxes(actionsOnly)).toHaveLength(0);
    expect(leftMargins(actionsOnly)).toEqual([0]);
  });

  it("sizes the circles for one shared line when the toggles and actions fit it, and for each group's own line when they do not", async () => {
    const { StyleSheet, View } = jest.requireActual("react-native");
    const extras = [{ key: "subtitles", icon: "text-outline" as const, label: "info.findSubtitles", onPress: jest.fn() }];
    const four = { onToggleFavorite: jest.fn(async () => true), onToggleWatched: jest.fn(async () => true), onToggleDownload: jest.fn(async () => true), downloadState: "none" as const, extras };
    const slotWidths = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findAllByType(FocusableButton).map((node) => StyleSheet.flatten(node.parent!.props.style).width);
    const layOut = (renderer: TestRenderer.ReactTestRenderer, width: number) => act(async () => renderer.root.findAllByType(View)[0].props.onLayout({ nativeEvent: { layout: { width } } }));
    const portrait = await mountRow(four);
    await layOut(portrait, 337);
    expect(slotWidths(portrait)).toEqual([80, 80, 80, 80]);
    await layOut(portrait, 560);
    expect(slotWidths(portrait)).toEqual([84, 84, 84, 84]);
    const five = await mountRow({ ...four, onToggleProgress: jest.fn(() => true) });
    await layOut(five, 337);
    expect(slotWidths(five)).toEqual([84, 84, 84, 84, 84]);
  });

  it("puts what the press does under every circle and leaves the caption empty while a circle is focused", async () => {
    const { Text } = jest.requireActual("react-native");
    const renderer = await mountRow({
      onToggleFavorite: jest.fn(async () => true),
      onToggleWatched: jest.fn(async () => true),
      onStopRecording: jest.fn(async () => true),
      onToggleDownload: jest.fn(async () => true),
      downloadState: "failed",
      extras: [{ key: "delete", icon: "trash-outline", label: "common.delete", destructive: true, onPress: jest.fn() }],
    });
    await act(async () => circles(renderer)[0].onFocus());
    const texts = renderer.root.findAllByType(Text).map((node: TestRenderer.ReactTestInstance) => node.props.children);
    expect(texts).toEqual(["info.addFavorite", "info.markWatched", "liveTv.stopRecording", "info.retryDownload", "common.delete", undefined]);
  });
});
