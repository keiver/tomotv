import { FocusableButton } from "@/components/FocusableButton";
import { GlassSurface } from "@/components/glass-surface";
import { INFO_PILL_RADIUS, PageViewer, pageViewerStyles, type PageViewerHandle } from "@/components/page-viewer";
import { RemoteHintPill } from "@/components/remote-hint-pill";
import { TextSizePill } from "@/components/text-size-pill";
import { COLORS } from "@/constants/colors";
import { closeBook, isBookRendererAvailable, openBook, relayoutBook, renderPage, type BookLayout, type BookPosition, type OpenedBook } from "@/services/bookRenderer";
import { ensureBookFile } from "@/services/books/file";
import { bookKind } from "@/services/books/kinds";
import { ReadingProgress, pageForTicks } from "@/services/books/progress";
import { t } from "@/services/i18n";
import { fetchItemDetails } from "@/services/jellyfinApi";
import type { JellyfinVideoItem } from "@/types/jellyfin";
import { cleanLabel } from "@/utils/cleanLabel";
import { getLoadErrorMessage } from "@/utils/errorClassification";
import { logger } from "@/utils/logger";
import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, PixelRatio, Platform, StyleSheet, Text, View, useWindowDimensions } from "react-native";

/** Body sizes in points; the middle one is the default. */
const FONT_SIZES = Platform.isTV ? [30, 36, 42, 48] : [16, 19, 22, 26];
const DEFAULT_FONT_STEP = 1;
/** Pages rendered ahead and behind the one on screen. */
const PRERENDER_WINDOW = 2;
/** A tap inside this fraction of the width at either edge turns the page. */
const EDGE_TAP_FRACTION = 0.1;
/** Darker than the photo viewer's material: book pages are white paper, and the pill has to read on them. */
const READER_CHROME_TINT = "rgba(18, 18, 20, 0.55)";

type PageUris = Record<number, Partial<Record<number, string>>>;

/**
 * Full-screen reader for Jellyfin Book items: the file comes down to Caches, the native
 * renderer turns it into page images, the page viewer steps and zooms them. Fixed layouts
 * (pdf, comics) zoom by re-rendering at the settled level; text books (epub, mobi, azw3)
 * step their font size instead and relayout on rotation. The place is written back as the
 * server's own ticks encoding, so the web client resumes at the same spot.
 */
export default function BookReaderScreen() {
  const params = useLocalSearchParams<{ itemId: string; name?: string }>();
  const router = useRouter();
  const { width: viewportWidth, height: viewportHeight } = useWindowDimensions();
  const scale = PixelRatio.get();

  const [details, setDetails] = useState<JellyfinVideoItem | null>(null);
  const [book, setBook] = useState<OpenedBook | null>(null);
  const [startIndex, setStartIndex] = useState(0);
  const [index, setIndex] = useState(0);
  const [pages, setPages] = useState(0);
  const [uris, setUris] = useState<PageUris>({});
  const [fontStep, setFontStep] = useState(DEFAULT_FONT_STEP);
  const [error, setError] = useState<string | null>(null);
  const [relaying, setRelaying] = useState(false);

  const viewerRef = useRef<PageViewerHandle>(null);
  const positionRef = useRef<BookPosition | undefined>(undefined);
  const currentPageRef = useRef(0);
  const applyingLandingRef = useRef(false);
  const fontStepRef = useRef(DEFAULT_FONT_STEP);
  const bookRef = useRef<OpenedBook | null>(null);
  const progressRef = useRef<ReadingProgress | null>(null);
  const zoomRef = useRef(1);
  // Keyed by gen:page:zoom; the promise lets a page stepped onto mid-render commit alone.
  const inFlight = useRef(new Map<string, Promise<readonly [number, string] | null>>());
  // Bumped by a relayout, a fixed book's rotation and leaving: a render begun before lands nothing.
  const generationRef = useRef(0);
  const layoutRef = useRef<BookLayout>({ pageWidth: viewportWidth, pageHeight: viewportHeight, scale, fontSize: FONT_SIZES[DEFAULT_FONT_STEP] });

  const layout = useMemo<BookLayout>(() => ({ pageWidth: viewportWidth, pageHeight: viewportHeight, scale, fontSize: FONT_SIZES[fontStep] }), [viewportWidth, viewportHeight, scale, fontStep]);
  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  /** One render per (page, zoom), the result kept by page. */
  const render = useCallback(async (at: number, zoom: number) => {
    const opened = bookRef.current;
    if (!opened || at < 0) return;
    const generation = generationRef.current;
    const key = `${generation}:${at}:${zoom}`;
    if (inFlight.current.has(key)) return;
    const job = renderPage(opened.token, at, zoom, layoutRef.current)
      .then((page) => [at, page.uri] as const)
      .catch((err) => {
        logger.warn("Book page render failed", err, { service: "BookReader", page: at, zoom });
        return null;
      })
      .finally(() => inFlight.current.delete(key));
    inFlight.current.set(key, job);
    const result = await job;
    if (!result || generationRef.current !== generation) return;
    setUris((prev) => (prev[at]?.[zoom] === result[1] ? prev : { ...prev, [at]: { ...prev[at], [zoom]: result[1] } }));
  }, []);

  /** The window around a page at zoom 1, all asked at once: the page on screen commits as it lands,
   *  its neighbours together after. */
  const prerender = useCallback((around: number, total: number) => {
    const opened = bookRef.current;
    if (!opened) return;
    const generation = generationRef.current;
    const keyOf = (at: number) => `${generation}:${at}:1`;
    const wanted: number[] = [];
    for (let offset = 0; offset <= PRERENDER_WINDOW; offset++) {
      for (const at of offset === 0 ? [around] : [around + offset, around - offset]) {
        if (at >= 0 && at < total && !inFlight.current.has(keyOf(at))) wanted.push(at);
      }
    }
    const renders = wanted.map((at) => {
      const key = keyOf(at);
      const job = renderPage(opened.token, at, 1, layoutRef.current)
        .then((page) => [at, page.uri] as const)
        .catch((err) => {
          logger.warn("Book page render failed", err, { service: "BookReader", page: at, zoom: 1 });
          return null;
        })
        .finally(() => inFlight.current.delete(key));
      inFlight.current.set(key, job);
      return job;
    });
    const commit = (results: (readonly [number, string] | null)[]) => {
      if (bookRef.current !== opened || generationRef.current !== generation) return;
      setUris((prev) => {
        let next = prev;
        for (const result of results) {
          if (!result) continue;
          const [at, uri] = result;
          if (next[at]?.[1] === uri) continue;
          if (next === prev) next = { ...prev };
          next[at] = { ...next[at], 1: uri };
        }
        return next;
      });
    };
    const shown = wanted.indexOf(around);
    if (shown >= 0) void renders[shown].then((result) => commit([result]));
    // The page stepped onto can already be in flight from an earlier window; it commits alone
    // when it lands instead of waiting out that window's batch.
    else {
      const flying = inFlight.current.get(keyOf(around));
      if (flying) void flying.then((result) => commit([result]));
    }
    void Promise.all(renders.filter((_render, index) => index !== shown)).then(commit);
  }, []);

  // Open: details, file, native book, resume page.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!isBookRendererAvailable()) throw new Error(t("reader.notInBuild"));
        // fetchItemDetails, not fetchVideoDetails: /Items/{id}/PlaybackInfo answers 500 for a Book.
        const item = await fetchItemDetails(params.itemId);
        if (cancelled) return;
        if (!item) throw new Error(t("reader.noLongerOnServer"));
        const kind = bookKind(item);
        if (!kind) throw new Error(t("reader.noReaderFor").replace("{ext}", item.Path?.split(".").pop() ?? "this"));
        setDetails(item);
        const path = await ensureBookFile(item);
        if (cancelled) return;
        const opened = await openBook(path, layoutRef.current);
        if (cancelled) {
          void closeBook(opened.token);
          return;
        }
        bookRef.current = opened;
        progressRef.current = new ReadingProgress(item.Id, opened.kind);
        const resume = pageForTicks(opened.kind, item.UserData?.PlaybackPositionTicks, opened.pages);
        currentPageRef.current = resume;
        positionRef.current = opened.positions?.[resume];
        setPages(opened.pages);
        setStartIndex(resume);
        setIndex(resume);
        setBook(opened);
        progressRef.current.start(resume, opened.pages);
        prerender(resume, opened.pages);
      } catch (err) {
        if (cancelled) return;
        const message = (err as { code?: string })?.code === "locked" ? t("reader.locked") : getLoadErrorMessage(err);
        setError(message);
        logger.error("Error opening book", err, { service: "BookReader", itemId: params.itemId });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params.itemId, prerender]);

  // Leave: the last place written, the native book closed.
  useEffect(() => {
    return () => {
      void progressRef.current?.flush();
      const opened = bookRef.current;
      bookRef.current = null;
      generationRef.current += 1;
      if (opened) void closeBook(opened.token);
    };
  }, []);

  const handleIndexChange = useCallback(
    (next: number) => {
      // goTo also announces its page. A repagination landing is the same passage,
      // so it must not replace its anchor or write a new reading-progress event.
      if (applyingLandingRef.current) return;
      currentPageRef.current = next;
      positionRef.current = bookRef.current?.positions?.[next];
      setIndex(next);
      const total = bookRef.current?.pages ?? 0;
      progressRef.current?.note(next, total);
      prerender(next, total);
    },
    [prerender],
  );

  // A zoom that settled above 1 gets a sharper render of the page on screen.
  const handleZoomSettled = useCallback(
    (level: number) => {
      zoomRef.current = level;
      if (level > 1 && bookRef.current?.kind === "fixed") void render(viewerRef.current?.index() ?? index, level);
    },
    [render, index],
  );

  // Text books repaginate one at a time, always around the last real page turn's text anchor.
  const relayoutQueueRef = useRef<Promise<void>>(Promise.resolve());
  const queuedRelayoutsRef = useRef(0);
  const [landing, setLanding] = useState<{ page: number; id: number } | null>(null);
  const landingIdRef = useRef(0);
  useEffect(() => {
    if (!landing) return;
    applyingLandingRef.current = true;
    try {
      viewerRef.current?.goTo(landing.page, 1, "fade");
    } finally {
      applyingLandingRef.current = false;
    }
  }, [landing]);
  const relayout = useCallback(
    (next: BookLayout) => {
      queuedRelayoutsRef.current += 1;
      setRelaying(true);
      const run = async () => {
        try {
          const opened = bookRef.current;
          if (!opened || opened.kind !== "text") return;
          const result = await relayoutBook(opened.token, currentPageRef.current, next, positionRef.current);
          // The screen can close while native repaginates; landing now would resurrect the book.
          if (bookRef.current?.token !== opened.token) return;
          currentPageRef.current = result.page;
          // The returned position is the retained anchor, not the new page's beginning.
          positionRef.current = result.position ?? positionRef.current;
          bookRef.current = { ...opened, pages: result.pages, positions: result.positions };
          generationRef.current += 1;
          setBook(bookRef.current);
          setUris({});
          setPages(result.pages);
          setIndex(result.page);
          // The viewer bounds a step by the page count it last rendered: the landing waits for that render.
          setLanding({ page: result.page, id: landingIdRef.current++ });
          prerender(result.page, result.pages);
        } catch (err) {
          logger.warn("Book relayout failed", err, { service: "BookReader" });
        } finally {
          queuedRelayoutsRef.current -= 1;
          if (queuedRelayoutsRef.current === 0) {
            setRelaying(false);
          }
        }
      };
      relayoutQueueRef.current = relayoutQueueRef.current.then(run);
      return relayoutQueueRef.current;
    },
    [prerender],
  );

  const stepFont = useCallback(
    (delta: 1 | -1) => {
      const next = Math.min(Math.max(fontStepRef.current + delta, 0), FONT_SIZES.length - 1);
      if (next === fontStepRef.current) return;
      fontStepRef.current = next;
      setFontStep(next);
      void relayout({ ...layoutRef.current, fontSize: FONT_SIZES[next] });
    },
    [relayout],
  );

  const cycleFont = useCallback(() => {
    const next = (fontStepRef.current + 1) % FONT_SIZES.length;
    fontStepRef.current = next;
    setFontStep(next);
    void relayout({ ...layoutRef.current, fontSize: FONT_SIZES[next] });
  }, [relayout]);

  // Rotation: a text book keeps its font at the new page size; a fixed book rasterises again.
  const lastViewport = useRef({ width: viewportWidth, height: viewportHeight });
  useEffect(() => {
    if (lastViewport.current.width === viewportWidth && lastViewport.current.height === viewportHeight) return;
    lastViewport.current = { width: viewportWidth, height: viewportHeight };
    const opened = bookRef.current;
    if (!opened) return;
    if (opened.kind === "text") {
      void relayout({ ...layoutRef.current, pageWidth: viewportWidth, pageHeight: viewportHeight });
      return;
    }
    const current = viewerRef.current?.index() ?? 0;
    generationRef.current += 1;
    setUris({});
    prerender(current, opened.pages);
    if (zoomRef.current > 1) void render(current, zoomRef.current);
  }, [viewportWidth, viewportHeight, relayout, prerender, render]);

  const leave = useCallback(() => router.back(), [router]);
  const nextPage = useCallback(() => viewerRef.current?.step(1), []);

  // Handle Android TV back button
  useEffect(() => {
    if (Platform.OS === "android") {
      const backHandler = BackHandler.addEventListener("hardwareBackPress", () => {
        router.back();
        return true;
      });
      return () => backHandler.remove();
    }
  }, [router]);

  // The sharpest render at or below the settled zoom, the base render otherwise.
  const uriAt = useCallback(
    (at: number) => {
      const levels = uris[at];
      if (!levels) return "";
      for (let level = zoomRef.current; level >= 1; level--) {
        const uri = levels[level];
        if (uri) return uri;
      }
      return "";
    },
    [uris],
  );

  const title = cleanLabel(book?.title || details?.Name || params.name);

  if (error) {
    return (
      <View style={pageViewerStyles.errorContainer}>
        <Ionicons name="alert-circle-outline" size={64} color={COLORS.DESTRUCTIVE} />
        <Text style={pageViewerStyles.errorTitle}>{t("reader.unableToLoad")}</Text>
        <Text style={pageViewerStyles.errorText}>{error}</Text>
        <FocusableButton title={t("common.goBack")} onPress={leave} variant="secondary" style={pageViewerStyles.button} hasTVPreferredFocus={true} />
      </View>
    );
  }

  if (!book) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" color={COLORS.TEXT_PRIMARY} />
        {!!title && <Text style={styles.loadingTitle}>{title}</Text>}
      </View>
    );
  }

  const isText = book.kind === "text";
  const overlay = (
    <GlassSurface style={[pageViewerStyles.infoPill, Platform.isTV && styles.tvPill]} radius={INFO_PILL_RADIUS} tintColor={READER_CHROME_TINT} pointerEvents="none">
      {relaying && <ActivityIndicator size="small" color={COLORS.TEXT_SECONDARY} />}
      <Text style={pageViewerStyles.infoName} numberOfLines={1}>
        {title}
      </Text>
      <Text style={pageViewerStyles.infoCounter}>{`${index + 1} / ${pages}`}</Text>
    </GlassSurface>
  );

  return (
    <PageViewer
      ref={viewerRef}
      pages={pages}
      uriAt={uriAt}
      initialIndex={startIndex}
      onIndexChange={handleIndexChange}
      onLeave={leave}
      onSelect={nextPage}
      onPlayPause={isText ? cycleFont : undefined}
      topRight={
        isText ? (
          <TextSizePill
            smallerLabel={t("reader.smallerText")}
            biggerLabel={t("reader.biggerText")}
            canSmaller={fontStep > 0}
            canBigger={fontStep < FONT_SIZES.length - 1}
            onSmaller={() => stepFont(-1)}
            onBigger={() => stepFont(1)}
          />
        ) : undefined
      }
      holdChrome={relaying}
      navigationDisabled={relaying}
      showPageControls
      edgeTapFraction={EDGE_TAP_FRACTION}
      triggerLabel={t("reader.bookActions")}
      overlay={overlay}
      tvHint={
        Platform.isTV && isText ? <RemoteHintPill symbol="playpause.fill" label={t("reader.textSize")} value={`${fontStep + 1} / ${FONT_SIZES.length}`} tintColor={READER_CHROME_TINT} /> : undefined
      }
      zoomMode="image"
      onZoomSettled={handleZoomSettled}
      accessibilityLabel={t("reader.bookName").replace("{title}", title)}
      accessibilityHint={t("reader.next")}
      previousLabel={t("reader.previous")}
      nextLabel={t("reader.next")}
      keyOwner="book-reader"
    />
  );
}

const styles = StyleSheet.create({
  // Inside a text page's 7% bottom margin.
  tvPill: {
    bottom: 16,
  },
  loading: {
    flex: 1,
    backgroundColor: COLORS.MEDIA_BACKGROUND,
    justifyContent: "center",
    alignItems: "center",
    gap: 20,
  },
  loadingTitle: {
    fontSize: Platform.isTV ? 24 : 16,
    color: COLORS.TEXT_SECONDARY,
  },
});
