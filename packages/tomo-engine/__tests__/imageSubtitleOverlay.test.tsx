import { Image } from "expo-image";
import React from "react";
import { useWindowDimensions } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

import { ImageSubtitleOverlay } from "../src/imageSubtitleOverlay";
import { engineEmitter, engineModule, isLocalRemuxAvailable, nativeEmits } from "../src/native";
import { fetchImageSubtitleTrack, type ImageSubtitleTrack } from "../src/subtitles";

jest.mock("expo-image", () => ({ Image: "Image" }));
jest.mock("expo-file-system", () => ({}));
jest.mock("react-native", () => ({ View: "View", StyleSheet: {}, useWindowDimensions: jest.fn() }));
jest.mock("../src/native", () => ({ engineEmitter: jest.fn(), engineModule: jest.fn(), isLocalRemuxAvailable: jest.fn(), nativeEmits: jest.fn() }));
jest.mock("../src/subtitles", () => ({ ...jest.requireActual("../src/subtitles"), fetchImageSubtitleTrack: jest.fn() }));

async function renderPage(scale: number, isTeletext?: boolean, width = 1920, height = 1080, fills = false, controlsBottom: number | null = null) {
  jest.mocked(useWindowDimensions).mockReturnValue({ width, height, scale, fontScale: 1 });
  jest.mocked(fetchImageSubtitleTrack).mockResolvedValue({
    streamIndex: 3,
    isTeletext,
    canvasWidth: 492,
    canvasHeight: 250,
    complete: true,
    demuxedUpTo: 5,
    events: [{ time: 0, images: [{ x: 0, y: 10, width: 492, height: 240, file: "pgs3-0.png" }] }],
  });
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <ImageSubtitleOverlay
        sessionUrl="http://localhost/master.m3u8"
        streamIndex={3}
        currentTimeRef={{ current: 1 }}
        videoWidth={1920}
        videoHeight={1080}
        fills={fills}
        controlsVisible={controlsBottom !== null}
        unobscuredBottom={controlsBottom}
      />,
    );
  });
  const style = tree.root.findByType(Image).props.style;
  act(() => tree.unmount());
  return style;
}

it.each([
  [1920, 1080, 1],
  [1920, 1080, 2],
  [3840, 2160, 1],
  [1280, 720, 1],
])("scales the teletext grid to %ix%i at density %i", async (width, height, density) => {
  const style = await renderPage(density, true, width, height);
  expect(style.width / style.height).toBeCloseTo(492 / 240);
  expect(style.height / 24).toBeCloseTo(height * 0.024);
  expect(style.left + style.width / 2).toBeCloseTo(width / 2);
  expect(style.top + style.height).toBeCloseTo(height * 0.96);
});

it("keeps the page inside letterbox, zoom and transport bounds", async () => {
  const fit = await renderPage(2, true, 1280, 1024);
  expect(fit.top + fit.height).toBeCloseTo((1024 + 720) / 2 - 720 * 0.04);
  const zoom = await renderPage(2, true, 1280, 1024, true);
  expect(zoom.width).toBeCloseTo(1280 * 0.9);
  expect(zoom.top + zoom.height).toBeCloseTo(1024 * 0.96);
  const lifted = await renderPage(2, true, 1920, 1080, false, 780);
  expect(lifted.top + lifted.height).toBeCloseTo(780);
  expect(lifted.top).toBeGreaterThan(0);
});

it.each([false, undefined])("preserves video-relative sizing for other and legacy tracks (%s)", async (flag) => {
  const style = await renderPage(2, flag);
  expect(style.width).toBeCloseTo(1920);
  expect(style.height).toBeCloseTo((1080 * 240) / 250);
});

describe("image manifest refresh", () => {
  const fetchTrack = jest.mocked(fetchImageSubtitleTrack);
  const watch = jest.fn();
  const remove = jest.fn();
  let notify: (change: { token: string; streamIndex: number }) => void;
  let tree: TestRenderer.ReactTestRenderer;
  const currentTimeRef = { current: 1 };
  const page = (file: string, revision?: number, decoderId = "a"): ImageSubtitleTrack => ({
    streamIndex: 3,
    decoderId: revision === undefined ? undefined : decoderId,
    revision,
    canvasWidth: 492,
    canvasHeight: 250,
    complete: false,
    demuxedUpTo: 5,
    events: [{ time: 0, images: file ? [{ x: 0, y: 0, width: 492, height: 250, file }] : [] }],
  });
  const overlay = (token = "session", index = 3) => (
    <ImageSubtitleOverlay
      sessionUrl={`http://localhost/${token}/master.m3u8`}
      streamIndex={index}
      currentTimeRef={currentTimeRef}
      videoWidth={1920}
      videoHeight={1080}
      controlsVisible={false}
      unobscuredBottom={null}
    />
  );
  const mount = async () => {
    await act(async () => {
      tree = TestRenderer.create(overlay());
    });
  };
  const changed = async (token = "session", streamIndex = 3) => {
    await act(async () => notify({ token, streamIndex }));
  };
  const uri = () => tree.root.findAllByType(Image)[0]?.props.source.uri;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    fetchTrack.mockReset();
    jest.mocked(useWindowDimensions).mockReturnValue({ width: 1920, height: 1080, scale: 1, fontScale: 1 });
    jest.mocked(isLocalRemuxAvailable).mockReturnValue(true);
    jest.mocked(nativeEmits).mockReturnValue(true);
    jest.mocked(engineModule).mockReturnValue({ watchImageSubtitles: watch });
    jest.mocked(engineEmitter).mockReturnValue({
      addListener: jest.fn((name, listener) => {
        expect(name).toBe("onEngineImageSubtitlesChanged");
        notify = listener;
        return { remove };
      }),
    } as unknown as ReturnType<typeof engineEmitter>);
  });
  afterEach(() => {
    act(() => tree?.unmount());
    jest.useRealTimers();
  });

  it("updates same-count pages and clears immediately and accepts a replacement decoder", async () => {
    fetchTrack.mockResolvedValue({ ...page("first.png", 2), complete: true });
    await mount();
    expect(watch).toHaveBeenCalledWith("session", 3, true);
    await changed("other");
    await changed("session", 4);
    expect(fetchTrack).toHaveBeenCalledTimes(1);
    fetchTrack.mockResolvedValue(page("second.png", 3));
    await changed();
    expect(uri()).toContain("second.png");
    fetchTrack.mockResolvedValue(page("stale.png", 2));
    await changed();
    expect(uri()).toContain("second.png");
    fetchTrack.mockResolvedValue(page("", 4));
    await changed();
    expect(uri()).toBeUndefined();
    fetchTrack.mockResolvedValue(page("replacement.png", 1, "b"));
    await changed();
    expect(uri()).toContain("replacement.png");
  });

  it("serializes notifications during a fetch and coalesces them into one follow-up", async () => {
    let finish!: (track: ImageSubtitleTrack) => void;
    fetchTrack
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValue(page("new.png", 2));
    await mount();
    await changed();
    await changed();
    expect(fetchTrack).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ...page("first.png", 1), complete: true }));
    expect(fetchTrack).toHaveBeenCalledTimes(2);
    expect(uri()).toContain("new.png");
  });

  it("unsubscribes and ignores a late response after switching sessions", async () => {
    let finish!: (track: ImageSubtitleTrack) => void;
    fetchTrack
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValue(page("new.png", 1));
    await mount();
    await act(async () => tree.update(overlay("next")));
    expect(watch).toHaveBeenCalledWith("session", 3, false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(fetchTrack.mock.calls[0][2]?.aborted).toBe(true);
    await act(async () => finish(page("old.png", 100)));
    expect(uri()).toContain("/next/new.png");
  });

  it("recovers by polling without notifications and compares legacy content and layout", async () => {
    jest.mocked(nativeEmits).mockReturnValue(false);
    fetchTrack.mockResolvedValue(page("first.png"));
    await mount();
    expect(watch).not.toHaveBeenCalled();
    fetchTrack.mockResolvedValue(page("second.png"));
    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(uri()).toContain("second.png");
    fetchTrack.mockResolvedValue({ ...page("second.png"), canvasWidth: 984 });
    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(tree.root.findByType(Image).props.style.width).toBe(960);
    fetchTrack.mockResolvedValue(page(""));
    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(uri()).toBeUndefined();
  });
});
