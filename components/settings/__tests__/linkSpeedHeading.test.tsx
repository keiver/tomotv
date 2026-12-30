import { LinkSpeedHeading, linkRateOutcome } from "@/components/settings/LinkSpeedHeading";
import { COLORS } from "@/constants/colors";
import { t } from "@/services/i18n";
import React from "react";
import { StyleSheet, Text } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const figureColor = (tree: TestRenderer.ReactTestRenderer, figure: string) => StyleSheet.flatten(tree.root.findAllByType(Text).find((node) => node.props.children === figure)!.props.style).color;
const texts = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => node.props.children);

describe("LinkSpeedHeading", () => {
  it("marks a landed figure as approximate, on screen only", () => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={50_000_000} measuring={false} onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).toContain("~50 MBPS");
    expect(tree!.root.findAll((node) => String(node.props.accessibilityLabel ?? "").includes("~"))).toHaveLength(0);
  });

  it.each([
    [320_200_000, "~320 MBPS"],
    [4_260_000, "~4.3 MBPS"],
  ])("rounds %p to %p", (bps, expected) => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={bps} measuring={false} onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).toContain(expected);
  });

  it("shows no reading while the device has no network path", () => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={null} measuring={false} offline onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).not.toContain(t("settings.notMeasured").toUpperCase());
  });

  it("answers a failed tap in destructive ink", () => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={null} measuring={false} outcome="noReading" onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).toContain(t("settings.noReading").toUpperCase());
    expect(figureColor(tree!, t("settings.noReading").toUpperCase())).toBe(COLORS.DESTRUCTIVE);
  });

  it("names a busy link in header ink", () => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={null} measuring={false} outcome="linkBusy" onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).toContain(t("settings.linkBusy").toUpperCase());
    expect(figureColor(tree!, t("settings.linkBusy").toUpperCase())).toBe(COLORS.TEXT_PRIMARY);
  });

  it("shows the tap's answer over a landed figure", () => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={50_000_000} measuring={false} outcome="linkBusy" onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).toContain(t("settings.linkBusy").toUpperCase());
    expect(texts(tree!)).not.toContain("~50 MBPS");
  });

  it("lets a running check outrank the tap's answer", () => {
    let tree: TestRenderer.ReactTestRenderer | undefined;
    act(() => {
      tree = TestRenderer.create(<LinkSpeedHeading measuredBps={null} measuring outcome="linkBusy" onRemeasure={() => {}} />);
    });
    expect(texts(tree!)).toContain(t("settings.checking").toUpperCase());
  });
});

describe("linkRateOutcome", () => {
  it.each([
    [null, true, 0, "linkBusy"],
    [null, false, 1, "linkBusy"],
    [50_000_000, false, 2, "linkBusy"],
    [null, false, 0, "noReading"],
    [50_000_000, false, 0, null],
  ] as const)("bps %p held %p downloads %p -> %p", (bps, held, downloads, expected) => {
    expect(linkRateOutcome(bps, held, downloads)).toBe(expected);
  });
});
