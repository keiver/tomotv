import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { ListRow } from "@/components/settings/ListRow";
import { UiSection } from "@/components/settings/UiSection";
import { t } from "@/services/i18n";

jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/components/settings/ListRow", () => ({ ListRow: () => null }));

describe("UiSection", () => {
  it("shows Language and Appearance, Appearance last", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<UiSection />);
    });
    expect(tree.root.findAllByType(ListRow).map((row) => ({ title: row.props.title, isLast: !!row.props.isLast }))).toEqual([
      { title: t("settings.language"), isLast: false },
      { title: t("settings.appearance"), isLast: true },
    ]);
    act(() => tree.unmount());
  });
});
