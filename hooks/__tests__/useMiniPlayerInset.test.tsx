/** Screens leave room at their foot for the mini player only while it is drawn. */
import React from "react";
import { Platform } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const mockState = { active: true, uiVisible: false };
let mockListener: (() => void) | null = null;
jest.mock("@/services/audioPlayerManager", () => ({
  audioPlayerManager: {
    getUIState: () => ({ ...mockState }),
    subscribe: (listener: () => void) => {
      mockListener = listener;
      return () => {
        mockListener = null;
      };
    },
  },
}));
let mockRouteReads = 0;
jest.mock("expo-router", () => ({
  usePathname: () => {
    mockRouteReads += 1;
    return "/";
  },
}));

import { BAR_HEIGHT, PARK_CLEARANCE } from "@/components/audio-mini-player";
import { NOTCH_HEIGHT } from "@/components/draggable-toolbar";
import { MINI_PLAYER_INSET, miniPlayerPadding, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";

let inset = -1;
let renders = 0;
const onInset = (value: number) => {
  inset = value;
  renders += 1;
};
function Probe({ report = onInset }: { report?: (value: number) => void }) {
  report(useMiniPlayerInset());
  return null;
}

function render() {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<Probe />);
  });
  return tree;
}

const setTV = (value: boolean) => Object.defineProperty(Platform, "isTV", { value, configurable: true });

describe("useMiniPlayerInset", () => {
  beforeEach(() => {
    mockState.active = true;
    mockState.uiVisible = false;
    mockListener = null;
    mockRouteReads = 0;
    renders = 0;
    setTV(false);
  });
  afterAll(() => setTV(false));

  it("gives room while the mini player shows", () => {
    const tree = render();
    expect(inset).toBe(MINI_PLAYER_INSET);
    mockState.active = false;
    act(() => mockListener?.());
    expect(inset).toBe(0);
    act(() => tree.unmount());
  });

  it("gives none on tvOS or while the full player is up", () => {
    mockState.uiVisible = true;
    let tree = render();
    expect(inset).toBe(0);
    act(() => tree.unmount());

    mockState.uiVisible = false;
    setTV(true);
    tree = render();
    expect(inset).toBe(0);
    act(() => tree.unmount());
  });

  it("never reads the route, so a navigation re-renders no screen through it", () => {
    const tree = render();
    expect(mockRouteReads).toBe(0);
    act(() => tree.unmount());
  });

  it("re-renders its screen only when the room changes, not on each player update", () => {
    const tree = render();
    const before = renders;
    act(() => mockListener?.());
    act(() => mockListener?.());
    expect(renders).toBe(before);
    act(() => tree.unmount());
  });

  it("listens to nothing on tvOS", () => {
    setTV(true);
    const tree = render();
    expect(mockListener).toBeNull();
    act(() => tree.unmount());
  });
});

describe("miniPlayerPadding", () => {
  // The parked box sits PARK_CLEARANCE above the safe area with the bar centred in it.
  const barTop = (windowHeight: number, safeBottom: number) => {
    const box = Math.max(BAR_HEIGHT, NOTCH_HEIGHT);
    return windowHeight - (safeBottom + PARK_CLEARANCE) - box + (box - BAR_HEIGHT) / 2;
  };

  it("ends an iPad screen's content 12pt above the bar parked at the bottom", () => {
    const contentEnd = 1000 - miniPlayerPadding(40 + 20, MINI_PLAYER_INSET, 20);
    expect(barTop(1000, 20) - contentEnd).toBe(12);
  });

  it("keeps a screen's own padding when it already clears the parked bar", () => {
    expect(miniPlayerPadding(200, MINI_PLAYER_INSET, 34)).toBe(200);
  });

  it("adds nothing while the bar is hidden", () => {
    expect(miniPlayerPadding(40, 0, 34)).toBe(40);
  });
});
