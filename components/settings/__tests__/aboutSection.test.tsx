import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { AboutSection } from "@/components/settings/AboutSection";
import { ListRow } from "@/components/settings/ListRow";
import { t } from "@/services/i18n";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/components/settings/ListRow", () => ({ ListRow: () => null }));

function rows() {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<AboutSection />);
  });
  const found = tree.root.findAllByType(ListRow);
  const summary = found.map((row) => ({ title: row.props.title, isFirst: !!row.props.isFirst, isLast: !!row.props.isLast }));
  return { summary, found, unmount: () => act(() => tree.unmount()) };
}

describe("AboutSection", () => {
  beforeEach(() => mockPush.mockClear());

  it("lists the Credits row under About on any server, after Tomo TV and last", () => {
    const { summary, unmount } = rows();
    expect(summary).toEqual([
      { title: "Tomo TV", isFirst: true, isLast: false },
      { title: t("settings.credits"), isFirst: false, isLast: true },
    ]);
    unmount();
  });

  it("gives neither row a subtitle", () => {
    const { found, unmount } = rows();
    expect(found.map((row) => row.props.subtitle)).toEqual([undefined, undefined]);
    unmount();
  });

  it("opens the demo credits screen from the Credits row", () => {
    const { found, unmount } = rows();
    act(() => found[1].props.onPress());
    expect(mockPush).toHaveBeenCalledWith("/demo-credits");
    unmount();
  });
});
