import { MediaShelf } from "@/components/media-shelf";
import { VideoGridItem } from "@/components/video-grid-item";
import { ArtworkSlotShape, itemSlotShape } from "@/constants/app";
import { queueableWith } from "@/hooks/useDownloadPlayback";
import { useOpenShelfItem } from "@/hooks/useOpenShelfItem";
import { subscribeRemoteUserData } from "@/services/jellyfin/events";
import { fetchResumeItems, fetchVideoDetails, subscribeResumeChange } from "@/services/jellyfinApi";
import { groupDownloads, queueScopeOf } from "@/services/downloads/grouping";
import { manifestEntries, type DownloadEntry } from "@/services/downloads/manifest";
import { byLastPlayed, containerKey, resolveNextUp } from "@/services/nextUp";
import { syncShelfFrames } from "@/services/topShelfFrames";
import { JellyfinVideoItem } from "@/types/jellyfin";
import { logger } from "@/utils/logger";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { t } from "@/services/i18n";

const IS_TV = Platform.isTV;

export interface ResumeItem {
  video: JellyfinVideoItem;
  progressPercent: number; // 0–1
  /** A next-up card's rank: when the item before it was finished. Resume cards rank by their own play. */
  playedAt?: string;
}

/** The card pressed or long-pressed on the way out: its item, its show, its slot. */
export interface FocusAnchor {
  id: string;
  container: string | undefined;
  index: number;
  /** Its card was kept through one reload the server's list left it out of. */
  held?: boolean;
}

/**
 * The pressed card, to keep painted, when the reload on the way back comes without it: the resume
 * list can leave out the item just played until its stop report is written. Once per press.
 */
export function cardToHold<T extends { video: { Id: string } }>(anchor: FocusAnchor | null, fetchedIds: string[], painted: T[], fromFocus: boolean): T | undefined {
  if (!fromFocus || !anchor || anchor.held || fetchedIds.includes(anchor.id)) return undefined;
  return painted.find((card) => card.video.Id === anchor.id);
}

/**
 * Where focus goes on the way back: the same card, else the same show's card (a finished episode
 * comes back as its next one), else the card now in its slot (the show is done). A card still in
 * its slot needs no claim: UIKit restores onto it. The anchor outlives an unsettled paint, whose
 * tail is the previous resolution.
 */
export function resolveFocusAnchor(anchor: FocusAnchor | null, painted: { id: string; container: string | undefined }[], settled: boolean): { claimIndex: number | null; keepAnchor: boolean } {
  if (!anchor || painted.length === 0) return { claimIndex: null, keepAnchor: !!anchor && !settled };
  let index = painted.findIndex((card) => card.id === anchor.id);
  if (index < 0 && anchor.container) index = painted.findIndex((card) => card.container === anchor.container);
  // The anchor's own index can be -1 (a press on a card the painted list never held).
  if (index < 0) index = Math.max(0, Math.min(anchor.index, painted.length - 1));
  return { claimIndex: painted[index].id === anchor.id && index === anchor.index ? null : index, keepAnchor: !settled };
}

/** A card's watched fraction from its own runtime, else the server's percentage. */
function progressOf(video: JellyfinVideoItem, ticks = video.UserData?.PlaybackPositionTicks ?? 0): number {
  return video.RunTimeTicks && video.RunTimeTicks > 0 ? ticks / video.RunTimeTicks : (video.UserData?.PlayedPercentage ?? 0) / 100;
}

/**
 * The row's cards with the device's downloads folded in. With no resume list (null) the started,
 * unwatched downloads stand in, unless the server filled the row on screen, which is kept (null back).
 * With one, a download's position still waiting to sync replaces the server's.
 */
export function localResumeCards(entries: DownloadEntry[], serverItems: JellyfinVideoItem[] | null, serverRowShown: boolean): ResumeItem[] | null {
  if (serverItems === null) {
    if (serverRowShown) return null;
    const started = entries.filter((entry) => entry.state === "ready" && !entry.item.UserData?.Played && (entry.item.UserData?.PlaybackPositionTicks ?? 0) > 0);
    return byLastPlayed(started.map((entry) => ({ video: entry.item, progressPercent: progressOf(entry.item) })));
  }
  const pending = new Map(entries.filter((entry) => entry.pendingProgress && !entry.pendingProgress.played).map((entry) => [entry.itemId, entry.pendingProgress!.ticks]));
  return serverItems.map((video) => ({ video, progressPercent: progressOf(video, pending.get(video.Id)) }));
}

interface ContinueWatchingRowProps {
  /**
   * Focus handler for the shelf's cards, supplied by the host screen: the same one its own
   * cards get. It drives the poster backdrop, and that belongs to the screen, not to this row.
   */
  onItemFocus?: (video: JellyfinVideoItem, index: number) => void;
  /** The resume list's media types. */
  mediaTypes?: string;
  /** Next-up cards join the resume cards. */
  nextUp?: boolean;
  /** The loaded cards stay undrawn. */
  hidden?: boolean;
  /** The first card takes focus as it mounts. */
  claimsFocus?: boolean;
  /** Each paint's answer: whether the row holds cards. */
  onSettled?: (hasCards: boolean) => void;
  /** Cards to paint at mount, ahead of the first load. */
  initialItems?: ResumeItem[];
  /** Each paint of the server's list, with its cards. */
  onLoaded?: (items: ResumeItem[]) => void;
}

/**
 * The Continue shelf: what you were watching, resumable from the server's resume list.
 * Self-contained: loads on focus and renders nothing when empty. Resume positions are
 * server-side UserData (synced by playback reporting), so the row matches every other
 * Jellyfin client.
 *
 * The resume list alone can't carry a binge: an item leaves it as soon as the server marks
 * it played, so finishing an episode used to take the whole series off the row. Next-up
 * cards (services/nextUp.ts) fill that gap, ranked with the resumable ones by last play.
 */
export function ContinueWatchingRow({ onItemFocus, mediaTypes = "Video,Audio", nextUp = true, hidden = false, claimsFocus = false, onSettled, initialItems, onLoaded }: ContinueWatchingRowProps) {
  const router = useRouter();
  const openItem = useOpenShelfItem();
  const [hasItems, setHasItems] = useState(() => (initialItems?.length ?? 0) > 0);
  const [items, setItems] = useState<ResumeItem[]>(() => initialItems ?? []);
  // The next-up tail, held outside state so a reload can rebuild the full list in one pass
  // (resume cards + tail) instead of reading `items` back inside an updater.
  const nextUpRef = useRef<ResumeItem[]>([]);

  const isScreenFocused = useIsFocused();

  // The painted list, the card the viewer left through, and the pending focus claim's slot.
  const itemsRef = useRef<ResumeItem[]>(initialItems ?? []);
  const filledByServer = useRef(false);
  const fetchFailed = useRef(false);
  const anchorRef = useRef<FocusAnchor | null>(null);
  const [claimIndex, setClaimIndex] = useState<number | null>(null);
  const claimRef = useRef(false);
  const claimTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const retireClaim = useCallback(() => {
    if (claimTimerRef.current) clearTimeout(claimTimerRef.current);
    claimTimerRef.current = null;
    if (!claimRef.current) return;
    claimRef.current = false;
    setClaimIndex(null);
  }, []);
  useEffect(() => () => retireClaim(), [retireClaim]);

  /**
   * A focused card that re-ranked or was replaced dies under UIKit's restoration, and focus falls
   * elsewhere in the row. The target card claims focus, re-raised on every layout pass until it lands.
   */
  const claimCard = useCallback(
    (index: number) => {
      claimRef.current = true;
      setClaimIndex(index);
      if (claimTimerRef.current) clearTimeout(claimTimerRef.current);
      claimTimerRef.current = setTimeout(retireClaim, 1500);
    },
    [retireClaim],
  );

  // Retires the claim the moment focus is anywhere in the row.
  const handleItemFocus = useCallback(
    (video: JellyfinVideoItem, index: number) => {
      if (IS_TV) retireClaim();
      // The player's own read, warmed before Play: it answers from the request cache.
      if (video.Type !== "TvChannel") void fetchVideoDetails(video.Id).catch(() => null);
      onItemFocus?.(video, index);
    },
    [onItemFocus, retireClaim],
  );

  const show = useCallback(
    (incoming: ResumeItem[], settled: boolean) => {
      itemsRef.current = incoming;
      setItems(incoming);
      setHasItems(incoming.length > 0);
      onSettled?.(incoming.length > 0);
      if (filledByServer.current) onLoaded?.(incoming);
      const painted = incoming.map((entry) => ({ id: entry.video.Id, container: containerKey(entry.video) }));
      const { claimIndex: target, keepAnchor } = resolveFocusAnchor(anchorRef.current, painted, settled);
      if (!keepAnchor) anchorRef.current = null;
      if (IS_TV && target !== null) claimCard(target);
    },
    [claimCard, onSettled, onLoaded],
  );

  // Reload each time the Library tab regains focus (e.g. after returning from the player),
  // and again whenever the resume state is rewritten while this screen stays focused. The
  // focus-time fetch can race the reporter's session-closing writes (a Resume query the
  // server answers DURING Sessions/Stopped processing transiently omits the just-played item),
  // so the write-completion signal (subscribeResumeChange) schedules a refetch that always
  // runs after the last write landed. Trailing debounce: a back-out fires Stopped + persist
  // ~100ms apart; only the final signal of the burst should hit the network.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      let reloadTimer: ReturnType<typeof setTimeout> | null = null;
      // A focus and a write-completion signal can overlap, and each load spans two awaits
      // (resume list, then next-up resolution). Only the newest load may write, or a slow
      // earlier one lands its stale list on top of the fresh one.
      let latestLoad = 0;
      if (itemsRef.current.length > 0) onSettled?.(true);

      const load = async (fromFocus: boolean) => {
        const loadId = ++latestLoad;
        const superseded = () => cancelled || loadId !== latestLoad;

        // null = transient failure, which must not hide a row that was showing items;
        // only a genuinely empty resume list collapses it.
        const resumeItems = await fetchResumeItems(20, mediaTypes);
        if (resumeItems === null) {
          logger.debug("CW row fetch null, keeping previous items", { service: "ContinueWatching" });
        } else {
          logger.debug("CW row fetch", { service: "ContinueWatching", count: resumeItems.length });
        }
        if (superseded()) return;
        fetchFailed.current = resumeItems === null;
        if (resumeItems === null) {
          const local = localResumeCards(manifestEntries(), null, filledByServer.current && itemsRef.current.length > 0);
          if (local) {
            filledByServer.current = false;
            show(local, true);
          } else {
            onSettled?.(itemsRef.current.length > 0);
          }
          return;
        }
        if (IS_TV) void syncShelfFrames(resumeItems);

        filledByServer.current = true;
        const fetched = localResumeCards(manifestEntries(), resumeItems, true) ?? [];
        const held = cardToHold(
          anchorRef.current,
          resumeItems.map((video) => video.Id),
          itemsRef.current,
          fromFocus,
        );
        if (held && anchorRef.current) anchorRef.current.held = true;
        const merged = held ? [...fetched, held] : fetched;

        // Paint the resume cards first, keeping the previous next-up cards in place so the row
        // doesn't flash while it re-resolves. A container that just became resumable drops its
        // stale next-up card immediately: the resume card supersedes it.
        const resumeContainers = new Set(resumeItems.map(containerKey).filter((key): key is string => !!key));
        nextUpRef.current = nextUpRef.current.filter((entry) => !resumeContainers.has(containerKey(entry.video) ?? ""));
        if (!nextUp) {
          nextUpRef.current = [];
          show(byLastPlayed(merged), !held);
          return;
        }
        show(byLastPlayed([...merged, ...nextUpRef.current]), false);

        const picks = await resolveNextUp(resumeItems);
        if (superseded()) return;

        nextUpRef.current = picks.map<ResumeItem>(({ video, playedAt }) => ({ video, progressPercent: 0, playedAt }));
        show(byLastPlayed([...merged, ...nextUpRef.current]), !held);
      };

      const scheduleReload = () => {
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          if (!cancelled) load(false);
        }, 250);
      };

      // Focus regain happens mid pop-transition (returning from the player), so the fetch
      // kick-off is deferred a tick to keep its setState out of that commit.
      const interaction = setImmediate(() => {
        if (!cancelled) load(true);
      });
      const unsubscribe = subscribeResumeChange(scheduleReload);
      const unsubscribeRemote = subscribeRemoteUserData((itemId, userData) => {
        // Zero is a start, a finish or a clear: the reload shows those.
        if (!userData.PlaybackPositionTicks) return;
        const index = itemsRef.current.findIndex((entry) => entry.video.Id === itemId);
        if (index < 0) return;
        const next = [...itemsRef.current];
        const video = { ...next[index].video, UserData: { ...next[index].video.UserData, ...userData } };
        next[index] = { ...next[index], video, progressPercent: progressOf(video) };
        itemsRef.current = next;
        setItems(next);
      });

      return () => {
        cancelled = true;
        clearImmediate(interaction);
        unsubscribe();
        unsubscribeRemote();
        if (reloadTimer) clearTimeout(reloadTimer);
      };
    }, [show, mediaTypes, nextUp, onSettled]),
  );

  // A press or long-press is the way out, so it marks the card the reload on the way back anchors on.
  const markAnchor = useCallback((video: JellyfinVideoItem) => {
    anchorRef.current = { id: video.Id, container: containerKey(video), index: itemsRef.current.findIndex((entry) => entry.video.Id === video.Id) };
  }, []);

  const handlePress = useCallback(
    (video: JellyfinVideoItem) => {
      markAnchor(video);
      // With no answer from the server a finished download queues the downloads Downloads would queue behind it.
      const found = fetchFailed.current ? queueScopeOf(groupDownloads(manifestEntries()), video.Id) : null;
      if (found?.entry.state !== "ready") {
        openItem(video);
        return;
      }
      openItem(video, { held: { items: queueableWith(found.scope, found.entry), sourceId: found.group?.id ?? "downloads", sourceName: found.group?.name ?? t("downloads.title") } });
    },
    [markAnchor, openItem],
  );

  // fromResume adds the panel's "Remove Progress" action; the row refetches on the
  // resume-change signal the removal fires, so no local removal is needed here.
  const handleLongPress = useCallback(
    (video: JellyfinVideoItem) => {
      markAnchor(video);
      router.push({ pathname: "/video-info", params: { videoId: video.Id, name: video.Name, fromResume: "1" } });
    },
    [markAnchor, router],
  );

  const renderItem = useCallback(
    // Mixed shapes on one row height: episode thumbs stay wide, a movie's resume card is its
    // poster, album art is square, never letterboxed (fitArtwork).
    (item: ResumeItem, index: number, cardHeight: number) => (
      <VideoGridItem
        video={item.video}
        onPress={handlePress}
        onLongPress={handleLongPress}
        onItemFocus={handleItemFocus}
        hasTVPreferredFocus={(index === claimIndex || (claimsFocus && claimIndex === null && index === 0)) && isScreenFocused}
        index={index}
        cardHeight={cardHeight}
        fitArtwork
        progressPercent={item.progressPercent}
        slotOrientation="landscape"
      />
    ),
    [handlePress, handleLongPress, handleItemFocus, claimIndex, isScreenFocused, claimsFocus],
  );

  const keyExtractor = useCallback((item: ResumeItem) => item.video.Id, []);

  // Same mapping the cards render with (square no-art fallback), see itemSlotShape.
  const slotShapeFor = useCallback((item: ResumeItem): ArtworkSlotShape => itemSlotShape(item.video.PrimaryImageAspectRatio), []);

  if (!hasItems || hidden) {
    return null;
  }

  return <MediaShelf title={t("library.continue")} data={items} slotShapeFor={slotShapeFor} renderItem={renderItem} keyExtractor={keyExtractor} />;
}
