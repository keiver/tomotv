/** The picker's list: a page of items at a time, a picture already listed never listed again, a failed page retried, a new session starting over. */
import { useLibraryPictures } from "@/hooks/useLibraryPictures";
import { fetchLibraryPictures } from "@/services/jellyfinApi";
import React, { forwardRef, useImperativeHandle } from "react";
import TestRenderer, { act } from "react-test-renderer";

let mockAuthChanged: (() => void) | null = null;
jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/services/jellyfinApi", () => ({
  fetchLibraryPictures: jest.fn(),
  picturesOf: jest.requireActual("@/services/jellyfin/pictures").picturesOf,
  subscribeAuthChange: (listener: () => void) => {
    mockAuthChanged = listener;
    return () => {};
  },
}));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const mockFetch = fetchLibraryPictures as jest.Mock;
const PAGE = 200;
/** A full page of items, each with one poster tagged `${prefix}${n}`. */
const page = (prefix: string) => Array.from({ length: PAGE }, (_, n) => ({ Id: `${prefix}${n}`, Name: `${prefix}${n}`, ImageTags: { Primary: `${prefix}${n}` } }));

type Handle = { get: () => ReturnType<typeof useLibraryPictures> };
const Probe = forwardRef<Handle>((_, ref) => {
  const value = useLibraryPictures();
  useImperativeHandle(ref, () => ({ get: () => value }), [value]);
  return null;
});
Probe.displayName = "Probe";

async function mount() {
  const ref = React.createRef<Handle>();
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<Probe ref={ref} />);
  });
  return { get: () => ref.current!.get(), unmount: () => act(() => tree.unmount()) };
}

describe("useLibraryPictures", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetch.mockImplementation(async ({ startIndex }: { startIndex: number }) => ({ items: page(`p${startIndex}-`), total: 1000 }));
  });

  it("lists the first page's pictures and says there are more", async () => {
    const hook = await mount();

    expect(mockFetch).toHaveBeenCalledWith({ startIndex: 0, limit: PAGE });
    expect(hook.get().pictures).toHaveLength(PAGE);
    expect(hook.get().isLoading).toBe(false);
    expect(hook.get().hasMore).toBe(true);
    hook.unmount();
  });

  it("adds the next page after the first, and stops asking at the server's total", async () => {
    mockFetch.mockImplementation(async ({ startIndex }: { startIndex: number }) => ({ items: page(`p${startIndex}-`), total: 400 }));
    const hook = await mount();
    await act(async () => hook.get().loadMore());

    expect(mockFetch).toHaveBeenLastCalledWith({ startIndex: PAGE, limit: PAGE });
    expect(hook.get().pictures).toHaveLength(PAGE * 2);
    expect(hook.get().hasMore).toBe(false);
    await act(async () => hook.get().loadMore());
    expect(mockFetch).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it("goes on to the next page when a page holds only pictures already listed", async () => {
    mockFetch.mockImplementation(async ({ startIndex }: { startIndex: number }) => ({ items: page(startIndex === 400 ? "new-" : "same-"), total: 1000 }));
    const hook = await mount();
    await act(async () => hook.get().loadMore());

    expect(mockFetch.mock.calls.map(([query]) => query.startIndex)).toEqual([0, 200, 400]);
    expect(hook.get().pictures).toHaveLength(PAGE * 2);
    hook.unmount();
  });

  it("reports a failed page and loads it on retry", async () => {
    mockFetch.mockRejectedValueOnce(new Error("Network request failed"));
    const hook = await mount();
    expect(hook.get().error).toBe("Network request failed");
    expect(hook.get().isLoading).toBe(false);

    await act(async () => hook.get().retry());

    expect(hook.get().error).toBeNull();
    expect(hook.get().pictures).toHaveLength(PAGE);
    hook.unmount();
  });

  it("starts over from the first page when the session changes", async () => {
    const hook = await mount();
    await act(async () => hook.get().loadMore());
    expect(hook.get().pictures).toHaveLength(PAGE * 2);

    await act(async () => mockAuthChanged?.());

    expect(mockFetch).toHaveBeenLastCalledWith({ startIndex: 0, limit: PAGE });
    expect(hook.get().pictures).toHaveLength(PAGE);
    hook.unmount();
  });
});
