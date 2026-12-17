/** The account's home sections start from the copy kept on the device, and each read of the server is stored. */
import { useHomeSetup } from "@/hooks/useHomeSetup";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

const STORED = { sections: ["nextup", "resume"], latestExcludes: [] };
const SERVER = { sections: ["resume", "nextup"], latestExcludes: ["lib-2"] };
let mockStored: { setup: typeof STORED | null } | null = null;
const mockSave = jest.fn();
const mockFetch = jest.fn();

jest.mock("expo-router", () => ({ useIsFocused: () => true }));
jest.mock("@/hooks/useAuthSession", () => ({ useAuthSession: () => 0 }));
jest.mock("@/services/homeSnapshot", () => ({ readHomeSnapshot: () => mockStored, saveHomeSetup: (...args: unknown[]) => mockSave(...args) }));
jest.mock("@/services/jellyfinApi", () => ({ fetchHomeSetup: (...args: unknown[]) => mockFetch(...args) }));

let seen: unknown[] = [];
function Probe({ enabled }: { enabled: boolean }) {
  seen.push(useHomeSetup(enabled));
  return null;
}

beforeEach(() => {
  seen = [];
  mockStored = null;
  mockSave.mockClear();
  mockFetch.mockReset();
});

it("answers the stored sections on its first render, then the server's, and stores those", async () => {
  mockStored = { setup: STORED };
  let answer!: (value: typeof SERVER) => void;
  mockFetch.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<Probe enabled />);
  });
  expect(seen[0]).toEqual(STORED);
  expect(mockFetch).toHaveBeenCalledWith(STORED);

  await act(async () => answer(SERVER));
  expect(seen.at(-1)).toEqual(SERVER);
  expect(mockSave).toHaveBeenCalledWith("jellyfin", SERVER);
  act(() => tree.unmount());
});

it("answers nothing until the server does when nothing is stored, and never reads while not asked for", async () => {
  mockFetch.mockResolvedValue(SERVER);
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<Probe enabled />);
  });
  expect(seen[0]).toBeNull();
  expect(seen.at(-1)).toEqual(SERVER);
  act(() => tree.unmount());

  mockFetch.mockClear();
  mockStored = { setup: STORED };
  seen = [];
  await act(async () => {
    tree = TestRenderer.create(<Probe enabled={false} />);
  });
  expect(seen).toEqual([null]);
  expect(mockFetch).not.toHaveBeenCalled();
  act(() => tree.unmount());
});
