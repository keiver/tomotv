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
let mockPath = "/";
jest.mock("expo-router", () => ({ usePathname: () => mockPath }));

import { MINI_PLAYER_INSET, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";

let inset = -1;
const onInset = (value: number) => {
  inset = value;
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
    mockPath = "/";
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
    mockPath = "/player";
    tree = render();
    expect(inset).toBe(0);
    act(() => tree.unmount());

    mockPath = "/";
    setTV(true);
    tree = render();
    expect(inset).toBe(0);
    act(() => tree.unmount());
  });
});
