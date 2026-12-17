import { Image } from "expo-image";
import React, { useEffect, useMemo, useState } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";

import { engineLog } from "./config";
import { subscribeImageSubtitles } from "./events";
import { localRemuxToken } from "./session";
import { fetchImageSubtitleTrack, imageSubtitleUrl, imagesAt, type ImageSubtitleImage, type ImageSubtitleTrack } from "./subtitles";

/**
 * Draws bitmap subtitles (PGS, DVD/VobSub, DVB, teletext, XSUB) over the video, since
 * AVPlayer has no renderer for them.
 *
 * Rendered as a CHILD of <Video>, which react-native-video inserts into the
 * AVPlayerViewController's contentOverlayView (RCTVideo.insertReactSubview).
 * Apple documents that layer as holding views "between the video content and
 * the controls", but a bitmap has been photographed drawing across the
 * transport bar on tvOS 26, so the z-order is not settled either way.
 *
 * It does not need to be. While the controls are up the images are kept inside
 * AVKit's unobscuredContentGuide, which is the supported answer to "where will
 * the chrome not cover me" and is what AVKit does with its own captions. The
 * guide arrives on onControlsVisibilityChange.
 */

type Props = {
  /** Loopback master URL of the running engine session, or null. */
  sessionUrl: string | null;
  /** Source stream index the viewer selected, or null when subtitles are off. */
  streamIndex: number | null;
  /**
   * Live playback position, sampled rather than passed as a changing prop.
   *
   * Feeding the clock down as state re-rendered the entire player screen four
   * times a second, which on a real Apple TV competed with H.264 decode, FLAC
   * encode and the loopback server for the main thread. This component polls
   * the ref instead and only re-renders when the visible images change.
   */
  currentTimeRef: React.RefObject<number>;
  /** Video's intrinsic size, for the letterbox maths. */
  videoWidth: number;
  videoHeight: number;
  /** True while the video is aspect-FILL, so the cue rect is cropped rather than letterboxed. */
  fills?: boolean;
  /** AVKit's transport controls are on screen; lift images clear of them. */
  controlsVisible: boolean;
  /**
   * Bottom edge of AVPlayerViewController.unobscuredContentGuide, in this
   * view's coordinates: the lowest point AVKit says its fixed-position controls
   * will not cover. Null off tvOS, and null if AVKit reports nothing usable.
   */
  unobscuredBottom: number | null;
};

// Notifications drive live changes. Polling covers dropped notifications and older engines.
const MANIFEST_REFRESH_MS = 3_000;

/**
 * Once the engine reports the track final, ask this rarely rather than stopping.
 *
 * Complete means the read loop reached EOF, which is NOT the same as having read
 * the whole file: a resume starts the pipeline mid-item, so the first generation
 * can reach the end having never seen the head of it. Seeking back there decodes
 * display sets for the first time, and a poll that had stopped for good would
 * never collect them.
 */
const COMPLETE_REFRESH_MS = 60_000;

/** Clock sample rate. Only a change in the visible set costs a render. */
const IMAGE_TICK_MS = 250;
const EMPTY_IMAGES: ImageSubtitleImage[] = [];

/**
 * Fallback for the lowest an image may sit while the controls are up, as a
 * fraction of view height, used only when AVKit reports no
 * `unobscuredContentGuide`: off tvOS, or if the guide comes back empty.
 *
 * It is a guess, which is why the guide is preferred whenever it exists: the
 * real chrome height is Apple's to change and has no fixed relationship to the
 * screen.
 */
const CONTROLS_SAFE_BOTTOM = 0.74;

export function ImageSubtitleOverlay(props: Props) {
  const { sessionUrl, streamIndex } = props;
  if (!sessionUrl || streamIndex === null) return null;
  // A new selection gets its own clock, request queue and visible images, even
  // when the viewer switches off and then reselects the same track.
  return <SelectedImageSubtitleOverlay key={`${sessionUrl}#${streamIndex}`} {...props} sessionUrl={sessionUrl} streamIndex={streamIndex} />;
}

type Selection = Props & { sessionUrl: string; streamIndex: number };

function SelectedImageSubtitleOverlay({ sessionUrl, streamIndex, currentTimeRef, videoWidth, videoHeight, fills = false, controlsVisible, unobscuredBottom }: Selection) {
  const [visible, setVisible] = useState<{ track: ImageSubtitleTrack; images: ImageSubtitleImage[] } | null>(null);
  const track = visible?.track;
  const images = visible?.images ?? EMPTY_IMAGES;
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  useEffect(() => {
    let cancelled = false;
    let current: ImageSubtitleTrack | null = null;
    let legacySignature = "";
    let shown: ImageSubtitleImage[] | null = null;
    let inFlight: AbortController | null = null;
    let pending = false;
    let lastFetchAt = 0;

    const tick = () => {
      if (!current || cancelled) return;
      const now = currentTimeRef.current ?? 0;
      const next = imagesAt(current.events, now);
      if (next === shown || (shown?.length === 0 && next.length === 0)) return;
      shown = next;
      engineLog().debug("Image subtitle set changed", {
        service: "ImageSubtitles",
        position: Number(now.toFixed(2)),
        showing: next.length,
        files: next.map((image) => image.file).join(","),
      });
      setVisible({ track: current, images: next });
    };

    const accept = (next: ImageSubtitleTrack) => {
      if (next.decoderId && typeof next.revision === "number") {
        if (current?.decoderId === next.decoderId && current.revision !== undefined && next.revision <= current.revision) return;
        legacySignature = "";
      } else {
        // Old downloads and native builds have no revision. Compare the actual
        // display data, including same-count edits and geometry changes.
        const signature = JSON.stringify([next.canvasWidth, next.canvasHeight, next.isTeletext, next.complete, next.events]);
        if (signature === legacySignature) return;
        legacySignature = signature;
      }
      current = next;
      engineLog().debug("Image subtitle sets", {
        service: "ImageSubtitles",
        streamIndex,
        position: Number((currentTimeRef.current ?? 0).toFixed(2)),
        sets: next.events.length,
        readUpTo: Number(next.demuxedUpTo.toFixed(2)),
        complete: next.complete,
        canvas: `${next.canvasWidth}x${next.canvasHeight}`,
        revision: next.revision,
      });
      tick();
    };

    // A change during a fetch needs one trailing fetch, even if this request
    // reports EOF. Native notifications always bypass the slower EOF poll.
    const refresh = async () => {
      if (cancelled) return;
      if (inFlight) {
        pending = true;
        return;
      }
      const request = new AbortController();
      inFlight = request;
      lastFetchAt = Date.now();
      const deadline = setTimeout(() => request.abort(), MANIFEST_REFRESH_MS);
      try {
        const next = await fetchImageSubtitleTrack(sessionUrl, streamIndex, request.signal);
        if (!cancelled && !request.signal.aborted && next) accept(next);
      } finally {
        clearTimeout(deadline);
        inFlight = null;
        if (pending && !cancelled) {
          pending = false;
          void refresh();
        }
      }
    };

    const token = sessionUrl.startsWith("file://") ? null : localRemuxToken(sessionUrl);
    const unsubscribe = token ? subscribeImageSubtitles(token, streamIndex, refresh) : null;
    void refresh();
    const poll = setInterval(() => {
      if (!current?.complete || Date.now() - lastFetchAt >= COMPLETE_REFRESH_MS) void refresh();
    }, MANIFEST_REFRESH_MS);
    const timer = setInterval(tick, IMAGE_TICK_MS);
    return () => {
      cancelled = true;
      unsubscribe?.();
      inFlight?.abort();
      clearInterval(poll);
      clearInterval(timer);
    };
  }, [sessionUrl, streamIndex, currentTimeRef]);

  // PGS coordinates are absolute in the SUBTITLE canvas, which is not always
  // the video's size: T43 declares a 1280x720 canvas over a 720x480 picture.
  // Map canvas -> displayed video rect, matching whichever gravity the player is on: one
  // uniform scale, then centre. Fitting takes the smaller ratio and centres a letterbox;
  // filling takes the larger and the offsets go negative, which centres the crop.
  const layout = useMemo(() => {
    if (!track || track.canvasWidth <= 0 || track.canvasHeight <= 0) return null;
    const intrinsicWidth = videoWidth > 0 ? videoWidth : track.canvasWidth;
    const intrinsicHeight = videoHeight > 0 ? videoHeight : track.canvasHeight;

    const fitScale = windowWidth / intrinsicWidth;
    const otherScale = windowHeight / intrinsicHeight;
    const videoScale = fills ? Math.max(fitScale, otherScale) : Math.min(fitScale, otherScale);
    const displayedWidth = intrinsicWidth * videoScale;
    const displayedHeight = intrinsicHeight * videoScale;

    if (track.isTeletext) {
      // The decoder rasterizes a 25-row page. Size a normal row to 2.4% of
      // the visible picture (4.8% for double height), preserving the grid.
      const visibleWidth = Math.min(windowWidth, displayedWidth);
      const visibleHeight = Math.min(windowHeight, displayedHeight);
      const scale = Math.min((visibleHeight * 0.6) / track.canvasHeight, (visibleWidth * 0.9) / track.canvasWidth);
      const bottom = (windowHeight + visibleHeight) / 2 - visibleHeight * 0.04;
      return {
        scaleX: scale,
        scaleY: scale,
        offsetX: (windowWidth - track.canvasWidth * scale) / 2,
        offsetY: bottom - track.canvasHeight * scale,
      };
    }

    return {
      scaleX: displayedWidth / track.canvasWidth,
      scaleY: displayedHeight / track.canvasHeight,
      offsetX: (windowWidth - displayedWidth) / 2,
      offsetY: (windowHeight - displayedHeight) / 2,
    };
  }, [track, videoWidth, videoHeight, fills, windowWidth, windowHeight]);

  // With the controls up, lift by however much the lowest image overlaps them,
  // and no further. Shifting every image by the same amount keeps a multi-rect
  // display set (dialogue plus a sign) in its original relative arrangement.
  //
  // Applied to each image's `top`, NOT as a transform on the container.
  // RCTVideo.layoutSubviews forces every subview of contentOverlayView back to
  // `bounds` on every layout pass, and setting a view's frame recomputes its
  // centre through the current transform, so a translate is cancelled almost
  // as soon as it is applied. Positioning cannot be clobbered that way.
  const lift = useMemo(() => {
    if (!controlsVisible || !layout || images.length === 0) return 0;
    const safeBottom = unobscuredBottom !== null && unobscuredBottom > 0 ? unobscuredBottom : windowHeight * CONTROLS_SAFE_BOTTOM;
    const lowestBottom = Math.max(...images.map((image) => layout.offsetY + (image.y + image.height) * layout.scaleY));
    return Math.max(0, lowestBottom - safeBottom);
  }, [controlsVisible, layout, images, windowHeight, unobscuredBottom]);

  useEffect(() => {
    if (!layout || images.length === 0) return;
    engineLog().debug("Image subtitle layout", {
      service: "ImageSubtitles",
      controlsVisible,
      // Which geometry the lift used. "guide" is AVKit's own answer; "fallback"
      // means the guide never arrived and the guessed fraction is in play,
      // which is worth seeing in a device log rather than inferring.
      source: unobscuredBottom !== null && unobscuredBottom > 0 ? "guide" : "fallback",
      unobscuredBottom: unobscuredBottom === null ? null : Math.round(unobscuredBottom),
      lift: Math.round(lift),
      showing: images.length,
    });
  }, [controlsVisible, lift, layout, images.length, unobscuredBottom]);

  if (!track || !layout || images.length === 0) return null;

  return (
    // pointerEvents="none" and nothing focusable: on tvOS a view above a
    // focusable occludes it for the focus engine, and AVKit's transport
    // controls share this layer.
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {images.map((image) => {
        const uri = imageSubtitleUrl(sessionUrl, image.file);
        if (!uri) return null;
        return (
          <Image
            key={image.file}
            source={{ uri }}
            style={{
              position: "absolute",
              left: layout.offsetX + image.x * layout.scaleX,
              top: layout.offsetY + image.y * layout.scaleY - lift,
              width: image.width * layout.scaleX,
              height: image.height * layout.scaleY,
            }}
            contentFit="fill"
            // Bitmaps are already the right pixels; caching them by URL avoids
            // refetching the same image when the display set is revisited.
            cachePolicy="memory"
            transition={0}
          />
        );
      })}
    </View>
  );
}
