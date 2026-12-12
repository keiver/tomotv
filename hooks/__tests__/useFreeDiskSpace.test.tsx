/** The storage bar's free figure is read again whenever the downloads change, the screen regains focus, or the app returns. */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { AppState, type AppStateStatus } from "react-native";

const mockDisk = { free: 100 };
jest.mock("expo-file-system", () => ({
  Paths: {
    get availableDiskSpace() {
      return mockDisk.free;
    },
  },
}));
let mockFocus: (() => void) | null = null;
jest.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void) => {
    mockFocus = effect;
  },
}));
jest.mock("@/services/playbackHold", () => ({ isPlaybackHeld: () => false }));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { useFreeDiskSpace } from "@/hooks/useFreeDiskSpace";

let appListener: ((state: AppStateStatus) => void) | null = null;
let read = 0;
const onRead = (value: number) => {
  read = value;
};

function Probe({ version, report = onRead }: { version: unknown; report?: (value: number) => void }) {
  report(useFreeDiskSpace(version));
  return null;
}

describe("useFreeDiskSpace", () => {
  beforeEach(() => {
    mockDisk.free = 100;
    jest.spyOn(AppState, "addEventListener").mockImplementation((_type, handler) => {
      appListener = handler as (state: AppStateStatus) => void;
      return { remove: jest.fn() } as unknown as ReturnType<typeof AppState.addEventListener>;
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it("reads free space again on each download change, focus and foreground", () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<Probe version={1} />);
    });
    expect(read).toBe(100);

    mockDisk.free = 80;
    act(() => tree.update(<Probe version={2} />));
    expect(read).toBe(80);

    mockDisk.free = 60;
    act(() => mockFocus?.());
    expect(read).toBe(60);

    mockDisk.free = 40;
    act(() => {
      appListener?.("background");
      appListener?.("active");
    });
    expect(read).toBe(40);
    act(() => tree.unmount());
  });
});
