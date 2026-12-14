import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { ListRow } from "@/components/settings/ListRow";
import { PlaybackSection } from "@/components/settings/PlaybackSection";
import { t } from "@/services/i18n";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/components/settings/ListRow", () => ({ ListRow: () => null }));

describe("PlaybackSection", () => {
  it("shows the skip, lyrics, subtitles and live TV rows, each opening its own page", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<PlaybackSection />);
    });
    const rows = tree.root.findAllByType(ListRow);
    expect(rows.map((row) => ({ title: row.props.title, isFirst: !!row.props.isFirst, isLast: !!row.props.isLast }))).toEqual([
      { title: t("settings.skipAutomatically"), isFirst: true, isLast: false },
      { title: t("detail.lyrics"), isFirst: false, isLast: false },
      { title: t("subtitles.settingsTitle"), isFirst: false, isLast: false },
      { title: t("liveTv.title"), isFirst: false, isLast: true },
    ]);
    rows.forEach((row) => row.props.onPress());
    expect(mockPush.mock.calls).toEqual([["/skip-settings"], ["/lyrics-settings"], ["/subtitle-settings"], [{ pathname: "/channel-settings", params: { from: "settings" } }]]);
    act(() => tree.unmount());
  });

  it("hides Subtitles and Live TV signed out", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<PlaybackSection signedIn={false} />);
    });
    const rows = tree.root.findAllByType(ListRow);
    expect(rows.map((row) => ({ title: row.props.title, isFirst: !!row.props.isFirst, isLast: !!row.props.isLast }))).toEqual([
      { title: t("settings.skipAutomatically"), isFirst: true, isLast: false },
      { title: t("detail.lyrics"), isFirst: false, isLast: true },
    ]);
    act(() => tree.unmount());
  });
});
