import { AmbientBackground } from "@/components/ambient-background";
import { CardDragScroll } from "@/components/card-drag";
import { PAD_CARD_RADIUS, padFitWidth } from "@/components/pad-sheet";
import { SiblingPagerGesture } from "@/components/sibling-pager";

import { FocusableButton } from "@/components/FocusableButton";
import { InfoActionRow, InfoExtraAction } from "@/components/info-action-row";
import { InfoFocusRow } from "@/components/info-focus-row";
import { LoadingRow } from "@/components/loading-row";
import { ProgressButton } from "@/components/progress-button";
import { SectionFooter } from "@/components/settings/SectionFooter";
import { settingsStyles } from "@/components/settings/styles";
import {
  cancelTimer,
  clearResumePosition,
  deleteItem,
  fetchFolderMediaKinds,
  FolderMediaKinds,
  fetchItemDetails,
  fetchItemFolderPath,
  fetchLibraryRootCount,
  fetchVideoDetails,
  getBackdropUrl,
  getLogoUrl,
  getPersonImageUrl,
  hasPoster,
  isAudioItem,
  isFolder,
  isBook,
  isLiveChannel,
  isPhoto,
  notifyResumeChange,
  setVideoFavorite,
  setVideoPlayed,
  subscribeSubtitlesChanged,
} from "@/services/jellyfinApi";
import { COLORS } from "@/constants/colors";
import { RECESS_EDGE } from "@/constants/app";
import { useLoadingActions } from "@/contexts/LoadingContext";
import { containerKey, dismissNextUpContainer } from "@/services/nextUp";
import { FolderPlayKind, useFolderPlay } from "@/hooks/useFolderPlay";
import { useSubtitlePanel } from "@/hooks/useSubtitlePanel";
import { subscribeRemoteUserData } from "@/services/jellyfin/events";
import { getCachedConfig } from "@/services/jellyfin/session";
import { languageFor } from "@/services/subtitles/languages";
import { deviceSubtitles } from "@/services/subtitles/store";
import { useFolderPreviewState } from "@/hooks/useFolderPreview";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useItemPoster } from "@/hooks/useItemPoster";
import { PosterCollage } from "@/components/poster-collage";
import { ChannelGroupBand } from "@/components/live-tv/channel-group-band";
import { LiveClip } from "@/components/live-tv/live-clip";
import { useLiveClip, useLiveFrame, useLiveFrameSeenAt } from "@/hooks/useLiveFrame";
import { useChannelHealth } from "@/hooks/useChannelHealth";
import { useLiveTvPreferences } from "@/hooks/useLiveTvPreferences";
import { invalidateChannelListReads, withChannelEdits } from "@/services/jellyfin/channelEdits";
import { getLiveTvPreferences, hideChannel, renameChannel, updateLiveTvPreferences } from "@/services/liveTvPreferences";
import { usePlaybackHeld } from "@/hooks/usePlaybackHeld";
import { LIVE_FRAME_TRANSITION_MS } from "@/services/liveFrames";
import { folderPosterSource, heroArtBoxed, heroArtFrame, heroBoxFrame } from "@/services/itemArtwork";
import { useFolderDownload } from "@/hooks/useFolderDownload";
import { useItemDownload } from "@/hooks/useItemDownload";
import { downloadsSupported } from "@/services/downloads/paths";
import { useIsAdministrator } from "@/hooks/useIsAdministrator";
import { useShowInFolder, whenRootStateSettles } from "@/hooks/useShowInFolder";
import { CATEGORY_LABELS } from "@/utils/channelGroups";
import { useLiveTvManagement } from "@/hooks/useLiveTvManagement";
import { useRecordActions } from "@/hooks/useRecordActions";
import { useChannelHeld, useHeldRecording, useRecordingChecking } from "@/hooks/useRecordingStatus";
import { recordingInProgress } from "@/services/recordingHold";
import { EXTERNAL_GUIDE_PREFIX, formatClock, formatClockRange, formatDayLabel, isAiring, programCategory, programTimes } from "@/utils/guide";
import { readGuideProgram } from "@/utils/programInfo";
import { PlaybackLane, predictPlaybackLane } from "@/services/localRemux";
import { prewarmItemPage } from "@/services/vodPrewarm";
import { JellyfinItem, JellyfinMediaStream, JellyfinProgram } from "@/types/jellyfin";
import { cleanLabel } from "@/utils/cleanLabel";
import { formatDuration } from "@/utils/formatDuration";
import { logger } from "@/utils/logger";
import { buildDetailRows, formatBitrate, formatChannelNumber, formatFileSize, formatIndexLine, formatPixelSize, joinMeta, overviewParagraphs, streamDetailLine } from "@/utils/mediaInfo";
import { cardResumeProgress } from "@/utils/resumeProgress";
import { useOpenShelfItem } from "@/hooks/useOpenShelfItem";
import { sharePhoto } from "@/services/sharePhoto";
import { subscribe as subscribeSyncPlay } from "@/services/syncPlayManager";
import { itemGlyph } from "@/utils/itemGlyph";
import { Ionicons } from "@expo/vector-icons";
import { Image, type ImageRef } from "expo-image";

import { useNavigationContainerRef, useRouter } from "expo-router";
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, findNodeHandle, Platform, ScrollView, StyleSheet, Text, TVFocusGuideView, useWindowDimensions, View, type ViewInstance } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";

import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { t } from "@/services/i18n";
import { showToast } from "@/services/toast";

const IS_TV = Platform.isTV;
// iPad and Mac centre the panel's card and stack its CTAs content-sized; iPhone's card sits on the bottom edge.
const IS_PAD = !IS_TV && Platform.OS === "ios" && Platform.isPad;
// The touch card's side padding.
const CARD_PAD = 20;
// Added to the artwork hero's height, pushing the title and everything under it down.
const HERO_GROW = 35;
// TV: the title and CTA row rise this far onto the art, so the CTAs land on its foot.
const TV_CONTENT_RISE = 120;
// The kind glyph's box, shared by boxed art: clear of the hero's sides, the fade and on TV the risen title.
const HERO_BOX = { side: IS_TV ? 80 : 44, top: IS_TV ? 40 : 12, bottom: IS_TV ? 48 + TV_CONTENT_RISE : 20 };
const HERO_GLYPH_INK = "rgba(255, 255, 255, 0.45)";
// The fade's one colour, the surface under the hero (TV card SURFACE, touch card BACKGROUND), so it never dips darker than the card.
const HERO_FADE_RGB = IS_TV ? "rgba(44, 44, 46, " : "rgba(20, 20, 20, ";

/**
 * Video Info panel: everything the server knows about one item, plus its
 * actions: play CTAs (a container plays what it holds), show in folder, and
 * the favorite / watched / remove-progress links a leaf carries. Opened by long
 * press on any card; tap-to-play stays the primary gesture. Presented as a card sized to its content on iPhone, iPad and Mac, and as a floating card
 * over the item's backdrop on tvOS (root push; stack rule: no custom Menu
 * handlers, the CTAs hold focus so Menu pops natively).
 */
export interface VideoInfoPanelProps {
  videoId: string;
  name?: string;
  // inFolderId: the folder screen the press came from. fromResume: pressed on a Continue card.
  // timerId: opened from a Schedule row, so the panel's record state is that timer's.
  inFolderId?: string;
  inLibraryId?: string;
  fromResume?: string;
  timerId?: string;
  guideProgram?: string;
  /** False while the panel waits beside the shown one in the sibling pager. */
  active?: boolean;
  /** The panel has painted its details. */
  onReady?: (item: JellyfinItem) => void;
  /** Touch: the panel has its final height, or failed, so its card can show; the host draws the loading state until then. */
  onSettled?: () => void;
}

export function VideoInfoPanel(params: VideoInfoPanelProps) {
  const { active = true, onReady, onSettled } = params;
  const guideProgram = useMemo(() => readGuideProgram(params.guideProgram, params.videoId), [params.guideProgram, params.videoId]);
  const router = useRouter();
  const palette = useCardPalette();
  const insets = useSafeAreaInsets();
  // A horizontal drag that starts on the cast row scrolls the row: the sibling pager waits for it to fail.
  const pagerGesture = useContext(SiblingPagerGesture);
  const castGesture = useMemo(() => (pagerGesture ? Gesture.Native().blocksExternalGesture(pagerGesture) : null), [pagerGesture]);
  const openItem = useOpenShelfItem();
  const isAdmin = useIsAdministrator();
  const [inGroup, setInGroup] = useState(false);
  useEffect(() => subscribeSyncPlay((snap) => setInGroup(snap.group !== null)), []);
  const { showGlobalLoader } = useLoadingActions();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // Measured hero width → explicit clamped height. aspectRatio + maxHeight must never
  // meet on the hero: when Yoga clamps the height it re-derives the WIDTH from the
  // ratio, and the artwork covers only part of the header.
  // Seeded, not zero: the hero spans the card, so the first paint already has the final height
  // and onLayout only refines it.
  const [heroWidth, setHeroWidth] = useState(IS_TV ? Math.min(1100, windowWidth * 0.86) : padFitWidth(windowWidth, insets.left + insets.right, IS_PAD ? "center" : "bottom"));
  // Touch: the CTA row's width the last time it was laid out side by side. A row that wraps spans the card's
  // padded width, so the CTAs stack from that width down; one that fits is narrower and stays a row.
  const [ctaRowWidth, setCtaRowWidth] = useState<number | null>(null);
  const stackCtas = !IS_TV && ctaRowWidth != null && ctaRowWidth >= heroWidth - 2 * CARD_PAD - 0.5;
  // The last hero load's answer: its image, or null when it failed and the kind glyph stands in.
  const [heroLoad, setHeroLoad] = useState<{ uri: string; ref: ImageRef | null }>({ uri: "", ref: null });
  // Seeded heroWidth paints frame one; this says the measured one has landed, and the fade
  // must not start on a guess.
  const [heroMeasured, setHeroMeasured] = useState(false);
  const heroFade = useSharedValue(0);
  const reducedMotion = useReducedMotion();
  // One art area for every item and state, set by the hero's width alone: 16:9, and on a phone
  // never past 42% of the window. Art, collage or kind glyph, nothing that loads late resizes it.
  const heroArtArea = heroWidth > 0 ? (IS_TV ? (heroWidth * 9) / 16 : Math.min((heroWidth * 9) / 16, windowHeight * 0.42)) : 0;
  const heroHeight = heroArtArea > 0 ? heroArtArea + HERO_GROW : 0;
  const heroRise = IS_TV ? TV_CONTENT_RISE : 0;

  const [details, setDetails] = useState<JellyfinItem | null>(null);
  // The shown page warms the player's own read and its engine session; a channel's read opens a tuner, so never one.
  const warmId = active && details && !guideProgram && !isFolder(details) && !isLiveChannel(details) && !isBook(details) && !isPhoto(details) ? details.Id : null;
  useEffect(() => {
    if (!warmId) return;
    void fetchVideoDetails(warmId).catch(() => null);
    prewarmItemPage(warmId);
    return () => prewarmItemPage(null);
  }, [warmId]);
  // The clock at the moment details landed; render stays pure and the elapsed line is a snapshot.
  const [detailsAtMs, setDetailsAtMs] = useState(0);
  const [failed, setFailed] = useState(false);
  const [plan, setPlan] = useState<{ lane: PlaybackLane; smallFeedFirst: boolean } | null>(null);
  // Whether the lane question has been answered at all, prediction failures included, so a
  // reserved row never stays open on an item that will never fill it.
  const [isFavorite, setIsFavorite] = useState(false);
  const [isPlayed, setIsPlayed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // A pick landed for this item: reload the details so the new track is on the list.
  const [subtitleRev, setSubtitleRev] = useState(0);
  useEffect(
    () =>
      subscribeSubtitlesChanged((itemId) => {
        if (itemId === params.videoId) setSubtitleRev((rev) => rev + 1);
      }),
    [params.videoId],
  );
  // Clear Progress marks the removal, it does not perform one: leaving the panel is what
  // writes. Nothing is sent while the panel is open, so disarming costs nothing.
  const [clearArmed, setClearArmed] = useState(false);
  // Undefined for containers and photos, which hides the circle rather than disabling it.
  const { state: downloadState, toggle: toggleDownload } = useItemDownload(details);
  const pendingClearRef = useRef<{ id: string; container?: string } | null>(null);
  const clearInFlightRef = useRef<Promise<boolean> | null>(null);
  // The played toggle's unsent change; null while the circle matches what the server holds.
  const pendingPlayedRef = useRef<{ id: string; played: boolean; resumeTicks?: number } | null>(null);
  // The folder the item actually lives in. A library root lists items whose ParentId is the
  // PHYSICAL folder, never the CollectionFolder id the screen holds, so ParentId alone can't
  // tell "already here" from "lives elsewhere".
  const [folderLeafId, setFolderLeafId] = useState<string | null>(null);
  // Which play CTAs a container gets. null until resolved, and for every non-folder item.
  const [mediaKinds, setMediaKinds] = useState<FolderMediaKinds | null>(null);
  const showInFolder = useShowInFolder();
  const downloadFolder = useFolderDownload();
  const playFolder = useFolderPlay();

  // Fresh fetch on purpose: list-query UserData can arrive empty or stale
  // depending on the query shape that produced the card (see memories/api-reference.md).
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      // Resolved alongside the details so the CTA row paints once, with "Show in folder"
      // already decided. [] on failure, and [] for a library root, whose only ancestor is the
      // server root the app never browses; the link there could do nothing but alert.
      const pathPromise = guideProgram ? Promise.resolve([]) : fetchItemFolderPath(params.videoId).catch(() => []);
      let fetched: JellyfinItem | null = null;
      try {
        fetched = guideProgram ?? (await fetchItemDetails(params.videoId));
        if (cancelled) return;
        if (!fetched) throw new Error("Item details unavailable");
        const path = await pathPromise;
        // Same one-paint rule: the play CTAs state what the container actually holds.
        const root = fetched.Type === "CollectionFolder" || fetched.Type === "UserView";
        const [kinds, rootCount] = await Promise.all([
          isFolder(fetched) ? fetchFolderMediaKinds(fetched) : null,
          root ? fetchLibraryRootCount(fetched.Id, fetched.CollectionType).catch(() => undefined) : undefined,
        ]);
        if (cancelled) return;
        // A library root's ChildCount is a random 1-9; it shows the card badge's count or none.
        if (root) fetched = { ...fetched, ChildCount: undefined, RecursiveItemCount: rootCount };
        setFolderLeafId(path.length ? path[path.length - 1].id : null);
        setMediaKinds(kinds);
        setDetails(isLiveChannel(fetched) ? withChannelEdits(fetched) : fetched);
        setDetailsAtMs(Date.now());
        setIsFavorite(!!fetched.UserData?.IsFavorite);
        setIsPlayed(!!fetched.UserData?.Played);
        pendingPlayedRef.current = null;
      } catch (error) {
        logger.warn("Video info failed to load", error, { service: "VideoInfo", videoId: params.videoId });
        if (!cancelled) setFailed(true);
        return;
      }
      // No streams, no lane. canRemuxLocally declines anything without them, so
      // predicting would stamp "Transcoded by the server" on a photo, a series
      // folder, or an item whose sources simply failed to load: three things
      // that are not a transcode.
      if (!fetched.MediaStreams?.length || isLiveChannel(fetched)) return;
      // Separate from the load: the lane is one line of the panel, so a failed
      // prediction leaves that line off rather than blanking everything above it.
      try {
        const predicted = await predictPlaybackLane(fetched);
        if (!cancelled) setPlan(predicted);
      } catch (error) {
        logger.warn("Playback lane prediction failed", error, { service: "VideoInfo", videoId: params.videoId });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [params.videoId, guideProgram, attempt, subtitleRev]);

  // Another device played this item. An unsent played toggle keeps the viewer's choice.
  useEffect(
    () =>
      subscribeRemoteUserData((itemId, userData) => {
        if (itemId !== params.videoId) return;
        setDetails((current) => (current?.Id === itemId ? { ...current, UserData: { ...current.UserData, ...userData } } : current));
        const pending = pendingPlayedRef.current;
        if (!pending) setIsPlayed(!!userData.Played);
        else if (pending.resumeTicks !== undefined) pending.resumeTicks = userData.PlaybackPositionTicks ?? 0;
      }),
    [params.videoId],
  );

  // The played toggle's write, sent after any clear: a clear unmarks the item and zeroes its position.
  const commitPlayed = useCallback(async (cleared: boolean): Promise<void> => {
    const pending = pendingPlayedRef.current;
    if (!pending) return;
    pendingPlayedRef.current = null;
    if (cleared && !pending.played) return;
    try {
      await setVideoPlayed(pending.id, pending.played, pending.resumeTicks === undefined ? undefined : cleared ? 0 : pending.resumeTicks);
      setDetails((current) => (current?.Id === pending.id ? { ...current, UserData: { ...current.UserData, Played: pending.played } } : current));
      setIsPlayed(pending.played);
    } catch (error) {
      setIsPlayed(!pending.played);
      logger.warn("Failed to toggle played", error, { service: "VideoInfo", videoId: pending.id });
    }
  }, []);

  // Leaving the panel performs it. Ref-only and idempotent so the play paths can commit before
  // pushing (tvOS keeps this screen mounted under the player), with unmount as the backstop for
  // every other exit. Resolves true once the resume point is gone, so a play press can wait on it.
  const commitClearProgress = useCallback(async (): Promise<boolean> => {
    const pending = pendingClearRef.current;
    if (!pending) {
      await commitPlayed(false);
      // A drag away started the DELETE; a play press after the drag back waits on that one.
      return clearInFlightRef.current ?? false;
    }
    pendingClearRef.current = null;
    setClearArmed(false);
    if (pending.container) {
      dismissNextUpContainer(pending.container);
      notifyResumeChange();
      await commitPlayed(false);
      return true;
    }
    const clearing = clearResumePosition(pending.id)
      .then(
        () => {
          // The pager keeps this panel mounted, so a drag back plays from what the server holds.
          setDetails((current) => (current?.Id === pending.id ? { ...current, UserData: { ...current.UserData, PlaybackPositionTicks: 0, Played: false } } : current));
          // DELETE /UserPlayedItems unmarks the item too, so the watched toggle follows.
          setIsPlayed(false);
          return true;
        },
        (error: unknown) => {
          logger.warn("Failed to clear progress", error, { service: "VideoInfo", videoId: pending.id });
          return false;
        },
      )
      .then(async (cleared) => {
        await commitPlayed(cleared);
        return cleared;
      });
    clearInFlightRef.current = clearing;
    void clearing.then(() => {
      if (clearInFlightRef.current === clearing) clearInFlightRef.current = null;
    });
    return clearing;
  }, [commitPlayed]);

  useEffect(() => () => void commitClearProgress(), [commitClearProgress]);
  // Swiping to a sibling leaves this panel as surely as closing it.
  useEffect(() => {
    if (!active) void commitClearProgress();
  }, [active, commitClearProgress]);

  // Phone: REPLACE this sheet with the player; pushing on top of a presented
  // modal gets a zero-frame modal screen and the AVKit presentation crashes
  // (see useOpenShelfItem). TV is a regular push, so stacking is fine and back
  // returns to this card.
  const handlePlay = useCallback(async () => {
    if (!details) return;
    // A photo opens the viewer, not the player. The folder it lives in is the set the viewer
    // steps through: the folder the press came from, else the ancestor walk's leaf, else the
    // item's own ParentId.
    if (isPhoto(details)) {
      void commitClearProgress();
      const folderId = params.inFolderId ?? folderLeafId ?? details.ParentId;
      if (!IS_TV) router.back();
      router.push({ pathname: "/photo-viewer", params: { photoId: details.Id, ...(folderId ? { folderId } : {}), ...(params.inLibraryId ? { libraryId: params.inLibraryId } : {}) } });
      return;
    }
    // A book opens the reader the same way; the reader reads the resume ticks itself.
    if (isBook(details)) {
      void commitClearProgress();
      if (!IS_TV) router.back();
      router.push({ pathname: "/book-reader", params: { itemId: details.Id, name: details.Name } });
      return;
    }
    // The removal lands before the player opens: openItem reads the resume ticks off this
    // object, and a DELETE in flight would reset the position the player has begun reporting.
    if (pendingClearRef.current || clearInFlightRef.current) showGlobalLoader();
    const cleared = await commitClearProgress();
    const item = cleared ? { ...details, UserData: { ...details.UserData, PlaybackPositionTicks: 0, Played: false } } : details;
    openItem(item, { replace: !IS_TV });
  }, [commitClearProgress, details, folderLeafId, openItem, params.inFolderId, params.inLibraryId, router, showGlobalLoader]);

  // Long press on Resume plays from the beginning; the resume point stays until playback reports.
  const handleStartOver = useCallback(async () => {
    if (!details) return;
    if (pendingClearRef.current || clearInFlightRef.current) showGlobalLoader();
    await commitClearProgress();
    openItem(details, { replace: !IS_TV, fromStart: true });
  }, [commitClearProgress, details, openItem, showGlobalLoader]);

  const confirmStartOver = useCallback(() => {
    if (!details) return;
    Alert.alert(cleanLabel(details.Name), t("info.startOverConfirm"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("info.startOver"), onPress: () => void handleStartOver() },
    ]);
  }, [details, handleStartOver]);
  const onStartOverAction = useCallback(
    (event: { nativeEvent: { actionName: string } }) => {
      if (event.nativeEvent.actionName === "startOver") confirmStartOver();
    },
    [confirmStartOver],
  );

  // Play everything of one kind under a container. Same phone/TV rule as handlePlay.
  const handlePlayFolder = useCallback(
    (kind: FolderPlayKind) => {
      if (!details) return;
      void playFolder(details, kind, { replace: !IS_TV, libraryId: params.inLibraryId });
    },
    [details, playFolder, params.inLibraryId],
  );

  // Browse into a container that holds nothing playable. Dismiss first on both platforms,
  // for the reasons handleShowInFolder documents: the panel is a modal on phone, and a
  // "/[folderId]" push from this root screen forks a duplicate (tabs) stack on TV.
  const handleOpenFolder = useCallback(() => {
    if (!details) return;
    router.back();
    openItem(details);
  }, [details, openItem, router]);

  const toggleFavorite = useCallback(async (): Promise<boolean> => {
    const next = !isFavorite;
    setIsFavorite(next);
    try {
      await setVideoFavorite(params.videoId, next);
      return true;
    } catch (error) {
      setIsFavorite(!next);
      logger.warn("Failed to toggle favorite", error, { service: "VideoInfo", videoId: params.videoId });
      return false;
    }
  }, [isFavorite, params.videoId]);

  // Marks the change, it does not write one: leaving the panel does, as with Clear Progress.
  const toggleWatched = useCallback(async (): Promise<boolean> => {
    if (!details) return false;
    const next = !isPlayed;
    setIsPlayed(next);
    // An item keeps its resume point through the write; a folder's write covers what it holds.
    pendingPlayedRef.current =
      next === !!details.UserData?.Played ? null : { id: details.Id, played: next, resumeTicks: isFolder(details) ? undefined : (details.UserData?.PlaybackPositionTicks ?? 0) };
    return true;
  }, [isPlayed, details]);

  // The panel stays open: the confirmation states the total and the space left, and backing
  // out from under it would take the numbers away before they could be read.
  const handleDownloadFolder = useCallback(() => {
    if (!details) return;
    void downloadFolder(details);
  }, [details, downloadFolder]);

  // The sheet stays open: the share sheet presents over it, and dismissing first would take
  // the photo's own screen away behind the activity view.
  const [sharing, setSharing] = useState(false);
  const handleShare = useCallback(async () => {
    if (!details || sharing) return;
    setSharing(true);
    try {
      await sharePhoto(details);
    } catch (error) {
      logger.warn("Failed to share photo", error, { service: "VideoInfo", videoId: params.videoId });
      Alert.alert(t("info.shareUnavailable"), t("info.sharePrepareFailed"));
    } finally {
      setSharing(false);
    }
  }, [details, sharing, params.videoId]);

  // Admin-only, and irreversible on the server, so the press only opens the confirm.
  const [deleting, setDeleting] = useState(false);
  // The DELETE can outlast the panel: leaving through state means a panel already gone never pops what is on top.
  const [deleted, setDeleted] = useState(false);
  useEffect(() => {
    if (deleted) router.back();
  }, [deleted, router]);
  const handleDelete = useCallback(() => {
    if (!details || deleting) return;
    Alert.alert(cleanLabel(details.Name), t("info.deleteConfirm"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("common.delete"),
        style: "destructive",
        onPress: () => {
          setDeleting(true);
          deleteItem(details.Id)
            .then(() => setDeleted(true))
            .catch((error) => {
              logger.warn("Failed to delete item", error, { service: "VideoInfo", videoId: details.Id });
              Alert.alert(cleanLabel(details.Name), t("info.deleteFailed"));
            })
            .finally(() => setDeleting(false));
        },
      },
    ]);
  }, [deleting, details]);

  // The channel's name on every screen; the panel shows the saved name at once.
  const handleRenameChannel = useCallback(() => {
    if (!details) return;
    Alert.prompt(
      t("liveTv.renameChannel"),
      t("liveTv.renameChannelBody"),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("common.save"),
          onPress: (text?: string) => {
            renameChannel(details, text ?? "");
            invalidateChannelListReads();
            setDetails((current) => (current ? withChannelEdits(current) : current));
          },
        },
      ],
      "plain-text",
      cleanLabel(details.Name),
    );
  }, [details]);

  // A hidden channel leaves every list, so the panel that showed it closes with it.
  const handleHideChannel = useCallback(() => {
    if (!details) return;
    Alert.alert(cleanLabel(details.Name), t("liveTv.hideChannelBody"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("liveTv.hideChannel"),
        onPress: () => {
          hideChannel(details);
          invalidateChannelListReads();
          router.back();
        },
      },
    ]);
  }, [details, router]);

  // Stop an in-progress recording: deleting its timer is the stop, the file stays. The flip
  // is local (`stopped`) because the item's own Status lags the timer delete server-side.
  const [stopped, setStopped] = useState(false);
  const handleStopRecording = useCallback(async (): Promise<boolean> => {
    if (!details?.TimerId) return false;
    try {
      await cancelTimer(details.TimerId, details.Id);
      setStopped(true);
      return true;
    } catch (error) {
      logger.warn("Failed to stop recording", error, { service: "VideoInfo", videoId: details.Id });
      return false;
    }
  }, [details]);

  // dismissFirst, not a router.back() here: the panel is a ROOT route and the folder levels
  // live in the tabs' own stack, so the pushes have to be QUEUED after the dismissal reaches
  // the navigation state. The hook owns that wait (see whenRootStateSettles).
  const handleShowInFolder = useCallback(() => {
    if (!details) return;
    void showInFolder(details, { dismissFirst: true });
  }, [details, showInFolder]);

  // Multiview opens with this channel on the main stage, pushed once the panel's dismissal has landed.
  const navigationRef = useNavigationContainerRef();
  const handleWatchInMultiview = useCallback(async () => {
    if (!details) return;
    const before = navigationRef.isReady() ? navigationRef.getRootState() : undefined;
    router.back();
    await whenRootStateSettles(navigationRef, before);
    router.push({ pathname: "/multiview", params: { channelId: details.Id, channelName: details.Name ?? "" } });
  }, [details, router, navigationRef]);

  const subtitlePanel = useSubtitlePanel(details?.Id ?? "", null);
  const handleFindSubtitles = useCallback(() => {
    if (!details) return;
    subtitlePanel.open();
  }, [details, subtitlePanel]);

  // Arm or disarm the removal. Which write it will be is decided here, while details are in
  // hand: a started item clears its server resume point, a next-up card has nothing started
  // server-side and its removal is the session-local container dismissal.
  const toggleClearProgress = useCallback((): boolean => {
    if (!details) return false;
    if (pendingClearRef.current) {
      pendingClearRef.current = null;
      setClearArmed(false);
      return true;
    }
    const started = (details.UserData?.PlaybackPositionTicks ?? 0) > 0;
    const container = started ? undefined : containerKey(details);
    if (!started && !container) return false;
    pendingClearRef.current = { id: details.Id, container };
    setClearArmed(true);
    return true;
  }, [details]);

  const title = cleanLabel(details?.Name ?? params.name);
  const audio = details ? isAudioItem(details) : false;
  const photo = details ? isPhoto(details) : false;
  const book = details ? isBook(details) : false;
  // The Resume label's own condition: a long press on it starts over.
  const startOver = !photo && !book && !inGroup && !!details?.UserData?.PlaybackPositionTicks;
  const isContainer = details ? isFolder(details) : false;
  const watchableFolder = details?.Type === "Series" || details?.Type === "Season";
  // Audio, video or any mix of the two. Gated on what the container actually holds, so a
  // photo album never offers to download a set the downloads screen could not play.
  const canDownloadFolder = isContainer && downloadsSupported() && !!mediaKinds && (mediaKinds.video || mediaKinds.audio);
  // Admins only; a channel is a tuner's listing, not a library file the server could delete.
  // A guide programme or a channel: the panel tunes the channel and records instead.
  const liveProgram = details?.Type === "Program" ? (details as unknown as JellyfinProgram) : null;
  const externalProgram = !!liveProgram?.Id?.startsWith(EXTERNAL_GUIDE_PREFIX);
  const liveTimes = liveProgram ? programTimes(liveProgram) : null;
  const timedProgram = !!liveTimes && Number.isFinite(liveTimes.startMs) && Number.isFinite(liveTimes.endMs) && liveTimes.endMs > liveTimes.startMs;
  const liveSlot = timedProgram && liveTimes ? formatClockRange(liveTimes.startMs, liveTimes.endMs) : null;
  const liveChannel = !!details && isLiveChannel(details);
  const live = !!liveProgram || liveChannel;
  // A single video: never a folder, series, season, channel, programme, song, photo or book.
  const canFindSubtitles = !!details && !isContainer && !live && !audio && !photo && !book && subtitlePanel.available;
  const liveChannelId = (liveProgram ? details?.ChannelId : liveChannel ? details?.Id : undefined) ?? "";
  const liveChannelName = cleanLabel(liveProgram ? details?.ChannelName : liveChannel ? details?.Name : undefined);
  const canManage = useLiveTvManagement(live);
  // A channel the server has not ingested has no item a timer could name.
  const pendingChannel = details?.playlistPending === true;
  const recording = useRecordActions(
    live && canManage && liveChannelId && !pendingChannel && (!externalProgram || timedProgram)
      ? { programId: liveProgram && !externalProgram ? details?.Id : undefined, channelId: liveChannelId, channelName: liveChannelName, program: liveProgram, timerId: params.timerId }
      : null,
  );
  const recordTimer = recording.timer;
  const programAiring = !!liveProgram && detailsAtMs > 0 && isAiring(liveProgram, detailsAtMs);
  const programEnded = !!liveProgram && detailsAtMs > 0 && programTimes(liveProgram).endMs <= detailsAtMs;
  // A programme still to come can be queued to take Multiview's sound spot when it starts.
  const programUpcoming = !!liveProgram && !!liveChannelId && !!liveTimes && detailsAtMs > 0 && liveTimes.startMs > detailsAtMs;
  const handleMultiviewWhenStarts = () => {
    if (!liveProgram || !liveTimes) return;
    const entry = { channelId: liveChannelId, name: liveProgram.Name ?? "", startMs: liveTimes.startMs, endMs: liveTimes.endMs };
    const others = getLiveTvPreferences().multiviewQueue.filter((queued) => !(queued.channelId === entry.channelId && queued.startMs === entry.startMs));
    updateLiveTvPreferences({ multiviewQueue: [...others, entry] });
    showToast(t("liveTv.multiviewQueued"));
  };
  const watchable = !!liveChannelId && (liveChannel || programAiring);
  // While the channel airs, its last grabbed picture and preview clip outrank its art.
  const liveArtChannel = watchable ? liveChannelId : "";
  const liveFrame = useLiveFrame(liveArtChannel);
  const liveClip = useLiveClip(liveArtChannel);
  const liveSeenAt = useLiveFrameSeenAt(liveArtChannel);
  const seenLine = liveFrame && liveSeenAt > 0 ? t("liveTv.lastSeen").replace("{time}", formatClock(liveSeenAt)) : "";
  // A frame on screen outranks any verdict, as on the guide card.
  const channelOffline = useChannelHealth(liveArtChannel) === "down" && !liveFrame;
  const { autoUpdate } = useLiveTvPreferences();
  const playbackHeld = usePlaybackHeld();
  const clipShown = !!liveFrame && !!liveClip && active && autoUpdate && !playbackHeld;
  // At one connection a recording holds the provider: Watch plays the recording instead, once it has the stream.
  const channelHeld = useChannelHeld();
  const providerHeld = watchable && channelHeld(liveChannelId);
  const holdingTimer = useHeldRecording(liveChannelId, providerHeld);
  const recordingChecking = useRecordingChecking(liveChannelId, providerHeld);
  const watchesRecording = providerHeld && holdingTimer?.Status === "InProgress" && !recordingChecking;
  const handleWatch = useCallback(async () => {
    if (!liveChannelId) return;
    let destination = { pathname: "/player" as const, params: { videoId: liveChannelId, videoName: liveChannelName, live: "1" } as Record<string, string> };
    if (watchesRecording && holdingTimer) {
      const item = await recordingInProgress(holdingTimer).catch((err) => {
        logger.warn("Recording read failed", err, { service: "VideoInfo" });
        return null;
      });
      if (!item) return;
      destination = { pathname: "/player" as const, params: { videoId: item.Id, videoName: item.Name } };
    }
    if (IS_TV) router.push(destination);
    else router.replace(destination);
  }, [liveChannelId, liveChannelName, router, watchesRecording, holdingTimer]);
  const groupChannel = useMemo(
    () => (liveChannel && details ? { Id: details.Id, Name: details.Name, ChannelNumber: details.ChannelNumber, playlistPending: details.playlistPending } : null),
    [liveChannel, details],
  );
  const canDelete = isAdmin && details?.CanDelete === true && !live;

  // A container's CTAs follow what it holds. Holding one kind, the button says "Play all";
  // holding several, each one names its own set. A folder with nothing playable keeps the
  // browse action instead, so the row is never empty.
  const kindsHeld = mediaKinds ? [mediaKinds.video, mediaKinds.audio, mediaKinds.photo].filter(Boolean).length : 0;
  const musical = !!details && (details.Type === "MusicAlbum" || details.Type === "MusicArtist" || details.CollectionType === "music");
  const folderCtas: { kind: FolderPlayKind; title: string; icon: keyof typeof Ionicons.glyphMap }[] = !mediaKinds
    ? []
    : [
        ...(mediaKinds.video ? [{ kind: "video" as const, title: kindsHeld > 1 ? t("info.playVideos") : t("info.playAll"), icon: "play" as const }] : []),
        ...(mediaKinds.audio ? [{ kind: "audio" as const, title: kindsHeld > 1 ? (musical ? t("info.playMusic") : t("info.playAudio")) : t("info.playAll"), icon: "musical-notes" as const }] : []),
        ...(mediaKinds.photo ? [{ kind: "photo" as const, title: t("info.slideshow"), icon: "images-outline" as const }] : []),
      ];
  // A photo's album is the folder holding it, which is the same "where does this
  // sit" line the artist/album pair gives an audio item.
  //
  // The index tail is the same string on both branches, and the same call the cards
  // badge from: an episode's "S01E05", a song's "Disc 2 · Track 5".
  const indexLine = details ? formatIndexLine(details) : "";
  const contextLine = liveProgram
    ? cleanLabel(liveProgram.EpisodeTitle)
    : details
      ? cleanLabel(photo ? (details.Album ?? "") : audio ? joinMeta([details.Artists?.join(", "), details.Album, indexLine]) : joinMeta([details.SeriesName, indexLine]))
      : "";
  const year = details?.ProductionYear ? String(details.ProductionYear) : "";
  const genresLine = details?.Genres?.length ? details.Genres.join(" · ") : "";
  const recordingNow = details?.Type === "Recording" && details.Status === "InProgress" && !stopped;
  // An in-progress recording has no RunTimeTicks; its length so far is the time
  // since the server began writing the file.
  const recordingTicks = recordingNow && !details.RunTimeTicks && details.StartDate && detailsAtMs > 0 ? Math.max(0, detailsAtMs - Date.parse(details.StartDate)) * 10000 : 0;
  // A photo has none of the fields the meta line is built from. Its pixel count
  // is the one headline fact it does have, so it takes the runtime's place; the
  // dates and the rest live in the Details table.
  const liveCategory = liveProgram ? programCategory(liveProgram) : null;
  const metaLine = !details
    ? ""
    : liveProgram && liveTimes
      ? joinMeta([
          liveChannelName,
          seenLine,
          liveSlot
            ? `${formatDayLabel(liveTimes.startMs, detailsAtMs, { today: t("liveTv.today"), tomorrow: t("liveTv.tomorrow") })} ${t("liveTv.timeRange").replace("{start}", liveSlot.start).replace("{end}", liveSlot.end)}`
            : "",
          liveCategory ? CATEGORY_LABELS[liveCategory]() : "",
          genresLine,
          details.OfficialRating,
        ])
      : photo
        ? formatPixelSize(details.Width, details.Height)
        : joinMeta([
            formatChannelNumber(details),
            seenLine,
            genresLine,
            year,
            // A book's RunTimeTicks is its page count in the server's ticks encoding, not a duration.
            details.RunTimeTicks && !book ? formatDuration(details.RunTimeTicks) : recordingTicks ? formatDuration(recordingTicks) : "",
            details.OfficialRating,
            details.CommunityRating ? `★ ${details.CommunityRating.toFixed(1)}` : "",
            details.CriticRating ? t("info.percentCritics").replace("{percent}", String(Math.round(details.CriticRating))) : "",
          ]);
  const tagline = cleanLabel(details?.Taglines?.[0]) || undefined;
  const studiosLine = details?.Studios?.length ? details.Studios.map((studio) => cleanLabel(studio.Name)).join(" · ") : "";
  const people = details?.People?.slice(0, IS_TV ? 6 : 15) ?? [];
  const source = details?.MediaSources?.[0];
  const fileName = details?.Path?.split("/").pop() ?? "";
  // Kinds with no media source (photos) carry the container at the top level, or
  // name it in the path.
  const container = (source?.Container || details?.Container)?.toUpperCase() || (fileName.includes(".") ? (fileName.split(".").pop()?.toUpperCase() ?? "") : "");
  const fileLine = joinMeta([container, formatFileSize(source?.Size), formatBitrate(source?.Bitrate)]);

  const streamsOf = (type: string): JellyfinMediaStream[] => details?.MediaStreams?.filter((stream) => stream.Type === type) ?? [];
  // Subtitle copies kept on this device; details is refetched on every subtitles-changed event, so a fresh pick lands here.
  const deviceCopies = useMemo(() => (details ? deviceSubtitles(getCachedConfig().server, details.Id) : []), [details]);
  // The complete readout: whatever the server holds that the sections above do
  // not already show. A photo and a series folder have no streams, so this is
  // the only place their metadata appears.
  const detailRows = details ? buildDetailRows(details, { dimensionsShownElsewhere: photo || streamsOf("Video").length > 0 }) : [];
  // The axis that matters is server involvement, so the two engine lanes carry
  // the same "no server work" tail and the ecosystem's own term for untouched
  // streams (Direct Play). On a link measured below the file, the session opens
  // on the smaller server-fed rung: "no server work" would be false there, so
  // the tail says what actually happens.
  // Simulator captures: the sims have no hardware decoder, so a file every device copies
  // reads as a re-encode there. Swap in the second line while shooting, then swap back.
  const lane = plan?.lane ?? null;
  // const lane = __DEV__ && plan?.lane === "deviceTranscode" ? "copy" : (plan?.lane ?? null);
  const engineTail = plan?.smallFeedFirst ? t("info.laneSmallerFeed") : t("info.laneNoServerWork");
  const laneLabel =
    lane === null
      ? ""
      : lane === "server"
        ? t("info.laneServer")
        : lane === "unplayable"
          ? t("info.laneUnplayable")
          : lane === "deviceTranscode"
            ? `${t("info.laneDevice")} · ${engineTail}`
            : `Direct Play · ${engineTail}`;
  const laneColor = lane === "server" ? COLORS.TEXT_SECONDARY : lane === "unplayable" ? COLORS.DESTRUCTIVE_SOFT : lane === "deviceTranscode" ? COLORS.ACCENT : COLORS.SUCCESS;

  const logoUri = details?.ImageTags?.Logo ? getLogoUrl(details.Id, 200, details.ImageTags.Logo) : "";
  const poster = useItemPoster(details, IS_TV ? 600 : 300);
  // A season without its own poster draws the series poster, as its card does.
  const folderPoster = isContainer && details ? folderPosterSource(details, IS_TV ? 600 : 300) : undefined;
  const backdropUri = details?.BackdropImageTags?.length ? getBackdropUrl(details.Id) : "";
  // Hero: real backdrop preferred, sharp Primary cover-cropped otherwise. The keyframe's path
  // repeats across servers, so its cache key travels with it.
  const heroSource: { uri: string; cacheKey?: string } | undefined = backdropUri ? { uri: backdropUri } : (poster ?? folderPoster);
  const heroUri = heroSource?.uri ?? "";
  // A folder the server has no picture for wears the same collage its card does.
  const { items: preview, settled: previewSettled } = useFolderPreviewState(isContainer ? details : null, !heroUri);
  const showCollage = preview.length > 0;

  // Loaded before the panel shows, so the art is in place on its first paint. Each load answers
  // for its own URI: an earlier source's failure never blanks the art that replaced it.
  const heroCacheKey = heroSource?.cacheKey;
  useEffect(() => {
    if (!heroSource) return;
    let current = true;
    const uri = heroSource.uri;
    Image.loadAsync(heroSource).then(
      (ref) => current && setHeroLoad({ uri, ref }),
      () => current && setHeroLoad({ uri, ref: null }),
    );
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heroUri, heroCacheKey]);
  const heroRef = heroLoad.uri === heroUri ? heroLoad.ref : null;
  const heroFailed = !!heroUri && heroLoad.uri === heroUri && !heroLoad.ref;
  const heroAspect = heroRef && heroRef.height > 0 && !heroFailed ? heroRef.width / heroRef.height : null;
  // Full width in the fixed area; a portrait's foot runs under the fade and content.
  // A channel, or a programme wearing its channel's art, shows a logo: never cropped.
  const heroIsLogo = liveChannel || (!!liveProgram && !!details && !hasPoster(details));
  const heroBoxed = !!heroRef && heroArtBoxed(heroWidth, heroArtArea, heroRef.width, heroRef.height, heroIsLogo);
  const heroBoxHeight = heroHeight - HERO_BOX.top - HERO_BOX.bottom;
  const heroArt =
    heroSource && heroRef && heroArtArea > 0 && heroAspect != null
      ? heroBoxed
        ? heroBoxFrame(heroWidth - 2 * HERO_BOX.side, heroBoxHeight, heroRef.width, heroRef.height)
        : heroArtFrame(heroWidth, heroArtArea, heroRef.width, heroRef.height)
      : null;
  // The fade is opaque by the art area's foot, so the picture's bottom edge never shows.
  const footPct = heroHeight > 0 ? (heroArtArea / heroHeight) * 100 : 100;
  const footScrim = {
    experimental_backgroundImage: `linear-gradient(to bottom, ${HERO_FADE_RGB}0) ${footPct * 0.2}%, ${HERO_FADE_RGB}0.45) ${footPct * 0.55}%, ${HERO_FADE_RGB}0.85) ${footPct * 0.8}%, ${HERO_FADE_RGB}1) ${footPct}%)`,
  };
  // The card's width less the wrap's gutters (48pt on TV, 20pt on touch); the card already clears the safe area.
  const logoWidth = Math.max(0, heroWidth - (IS_TV ? 96 : 40));
  const heroCropStyle = heroArt
    ? {
        position: "absolute" as const,
        top: heroBoxed ? HERO_BOX.top + (heroBoxHeight - heroArt.height) / 2 : Math.max(0, (heroArtArea - heroArt.height) / 2),
        left: (heroWidth - heroArt.width) / 2,
        width: heroArt.width,
        height: heroArt.height,
      }
    : StyleSheet.absoluteFill;
  // The panel opens once the hero, the collage and the live CTAs have all answered, so it paints once.
  const liveSettled = !live || !liveChannelId || pendingChannel || (externalProgram && !timedProgram) || canManage === false || (canManage === true && recording.settled);
  const heroSettled = heroSource ? heroAspect != null || heroFailed : previewSettled;
  const ready = !!details && heroSettled && liveSettled;
  // Touch lays the content out unseen first: the card shows once the hero and the scroll content have measured,
  // at the height it keeps, never growing in front of the viewer.
  const [contentSized, setContentSized] = useState(false);
  const shown = ready && (IS_TV || (heroMeasured && contentSized && ctaRowWidth != null));
  // Before paint, so the route's card appears in the same frame as the content.
  useLayoutEffect(() => {
    if (shown && details) onReady?.(details);
  }, [shown, details, onReady]);
  useLayoutEffect(() => {
    if (shown || failed) onSettled?.();
  }, [shown, failed, onSettled]);

  // The artwork is transparent until its crop frame is final, so the first painted frame
  // already sits where it belongs and the fade stands in for the shift. Honors Reduce Motion.
  useEffect(() => {
    if (heroAspect == null || !heroMeasured) return;
    heroFade.value = reducedMotion ? 1 : withTiming(1, { duration: 260, easing: Easing.out(Easing.quad) });
  }, [heroAspect, heroMeasured, heroFade, reducedMotion]);
  const heroFadeStyle = useAnimatedStyle(() => ({ opacity: heroFade.value }));

  const renderStreamSection = (heading: string, streams: JellyfinMediaStream[]) => {
    if (streams.length === 0) return null;
    return (
      <>
        <Text style={styles.sectionHeading}>{heading}</Text>
        {streams.map((stream, index) => (
          <InfoFocusRow key={`${heading}-${stream.Index ?? index}`} style={styles.streamRow}>
            <Text style={styles.streamTitle}>{stream.DisplayTitle || stream.Title || stream.Codec?.toUpperCase() || t("common.unknown")}</Text>
            {!!streamDetailLine(stream) && <Text style={styles.streamDetail}>{streamDetailLine(stream)}</Text>}
          </InfoFocusRow>
        ))}
      </>
    );
  };

  // The CTA row holds two buttons, three on live items; every further action is a circle in the row below.
  const inShownFolder = !!params.inFolderId && (params.inFolderId === folderLeafId || params.inFolderId === details?.ParentId);
  const showFolderCta = !live && !!folderLeafId && !inShownFolder;
  const shareable = photo && !IS_TV;
  const folderInRow = showFolderCta && (!isContainer || folderCtas.length < 2);
  const seriesSet = !!recording.seriesTimerId;
  const extras: InfoExtraAction[] = [
    ...(isContainer
      ? folderCtas.slice(2).map((cta) => ({
          key: cta.kind,
          icon: cta.icon,
          label: cta.kind === "photo" ? t("info.playSlideshow") : cta.title,
          onPress: () => handlePlayFolder(cta.kind),
        }))
      : []),
    ...(showFolderCta && !folderInRow ? [{ key: "folder", icon: "folder-outline" as const, label: t("info.showInFolder"), onPress: handleShowInFolder }] : []),
    ...(shareable && folderInRow ? [{ key: "share", icon: "share-outline" as const, label: t("info.sharePhoto"), onPress: () => void handleShare() }] : []),
    ...(canDownloadFolder ? [{ key: "downloadAll", icon: "arrow-down" as const, label: t("info.downloadAll"), onPress: handleDownloadFolder }] : []),
    ...(canFindSubtitles ? [{ key: "subtitles", icon: "text-outline" as const, label: t("info.findSubtitles"), onPress: handleFindSubtitles }] : []),
    ...(programUpcoming ? [{ key: "multiviewQueue", icon: "alarm-outline" as const, label: t("liveTv.multiviewWhenStarts"), onPress: handleMultiviewWhenStarts }] : []),
    ...(liveChannel
      ? [
          { key: "multiview", symbol: "rectangle.3.group", label: t("liveTv.watchInMultiview"), onPress: () => void handleWatchInMultiview() },
          { key: "rename", icon: "pencil-outline" as const, label: t("liveTv.renameChannel"), onPress: handleRenameChannel },
          { key: "hide", icon: "eye-off-outline" as const, label: t("liveTv.hideChannel"), onPress: handleHideChannel },
        ]
      : []),
    ...(canDelete ? [{ key: "delete", icon: "trash-outline" as const, label: isContainer ? t("info.deleteFolder") : t("info.deleteFile"), destructive: true, onPress: handleDelete }] : []),
  ];

  const recordShown = recordTimer !== undefined && (!!recordTimer || !programEnded);
  const seriesShown = recordTimer !== undefined && !!liveProgram?.IsSeries && !externalProgram;
  // A stacked phone keeps Watch and Record side by side, as the TV row does, splitting the gutter width.
  // A lone button, and iPad's stack, stay content-sized like every other CTA.
  const livePaired = stackCtas && !IS_PAD && watchable && recordShown;
  // TV: the row's first live CTA, where Up from the groups bar's + lands.
  const [leadCtaHandle, setLeadCtaHandle] = useState<number>();
  const leadCtaRef = useCallback((node: ViewInstance | null) => {
    if (IS_TV) setLeadCtaHandle(node ? (findNodeHandle(node) ?? undefined) : undefined);
  }, []);
  const pairButton = livePaired ? styles.livePairButton : undefined;
  const livePair = (
    <>
      {watchable && (
        <FocusableButton
          ref={leadCtaRef}
          title={watchesRecording ? t("liveTv.watchRecording") : t("liveTv.watch")}
          variant="primary"
          hasTVPreferredFocus
          style={pairButton}
          icon={<Ionicons name="play" size={IS_TV ? 34 : 22} color={palette.onAccent} />}
          onPress={() => void handleWatch()}
        />
      )}
      {!recordShown ? null : recordTimer ? (
        <FocusableButton
          ref={watchable ? undefined : leadCtaRef}
          title={recordTimer.Status === "InProgress" ? t("liveTv.stopRecording") : t("liveTv.cancelRecording")}
          variant="record"
          style={pairButton}
          hasTVPreferredFocus={!watchable}
          isLoading={recording.busy === "cancel"}
          disabled={recording.busy !== null}
          icon={<Ionicons name={recordTimer.Status === "InProgress" ? "stop-circle-outline" : "close-circle-outline"} size={IS_TV ? 34 : 22} color={COLORS.DESTRUCTIVE} />}
          onPress={recording.cancel}
        />
      ) : recording.busy === "waiting" ? (
        <FocusableButton
          ref={watchable ? undefined : leadCtaRef}
          title={t("liveTv.waitingForConnection")}
          variant="record"
          style={pairButton}
          hasTVPreferredFocus={!watchable}
          icon={<Ionicons name="close-circle-outline" size={IS_TV ? 34 : 22} color={COLORS.DESTRUCTIVE} />}
          onPress={recording.cancelWaiting}
        />
      ) : (
        <FocusableButton
          ref={watchable ? undefined : leadCtaRef}
          title={t("liveTv.record")}
          variant="record"
          style={pairButton}
          hasTVPreferredFocus={!watchable}
          isLoading={recording.busy === "record"}
          disabled={recording.busy !== null}
          icon={<Ionicons name="radio-button-on" size={IS_TV ? 34 : 22} color={COLORS.DESTRUCTIVE} />}
          onPress={recording.record}
        />
      )}
    </>
  );

  const castRow = (
    <ScrollView horizontal={!IS_TV} scrollEnabled={!IS_TV} showsHorizontalScrollIndicator={false} contentContainerStyle={styles.castRow}>
      {people.map((person, index) => (
        <View key={`${person.Id}-${index}`} style={styles.castEntry}>
          {person.PrimaryImageTag ? (
            <Image source={{ uri: getPersonImageUrl(person.Id) }} style={styles.castPhoto} contentFit="cover" transition={200} accessible accessibilityLabel={cleanLabel(person.Name)} />
          ) : (
            <View style={[styles.castPhoto, styles.castPhotoEmpty]}>
              <Ionicons name="person" size={IS_TV ? 40 : 26} color={COLORS.TEXT_SECONDARY} />
            </View>
          )}
          <Text style={styles.castName} numberOfLines={1}>
            {cleanLabel(person.Name)}
          </Text>
          {!!(person.Role || person.Type) && (
            <Text style={styles.castRole} numberOfLines={1}>
              {person.Role || person.Type}
            </Text>
          )}
        </View>
      ))}
    </ScrollView>
  );

  // CTA row through File: one fragment, hosted by both platform layouts.
  const sections = details ? (
    <>
      <View
        style={[styles.ctaRow, stackCtas && styles.ctaColumn, livePaired && styles.ctaColumnFull]}
        onLayout={IS_TV || stackCtas ? undefined : (event) => setCtaRowWidth(event.nativeEvent.layout.width)}>
        {isContainer ? (
          folderCtas.length > 0 ? (
            folderCtas
              .slice(0, 2)
              .map((cta, index) => (
                <FocusableButton
                  key={cta.kind}
                  title={cta.title}
                  variant={index === 0 ? "primary" : "secondary"}
                  hasTVPreferredFocus={index === 0}
                  icon={<Ionicons name={cta.icon} size={IS_TV ? 34 : 22} color={index === 0 ? palette.onAccent : palette.accent} />}
                  onPress={() => handlePlayFolder(cta.kind)}
                />
              ))
          ) : (
            <FocusableButton
              title={t("common.open")}
              variant="primary"
              hasTVPreferredFocus
              icon={<Ionicons name="folder-open-outline" size={IS_TV ? 34 : 22} color={palette.onAccent} />}
              onPress={handleOpenFolder}
            />
          )
        ) : live ? (
          <>
            {stackCtas ? <View style={styles.livePair}>{livePair}</View> : livePair}
            {seriesShown && (
              <FocusableButton
                title={seriesSet ? t("liveTv.cancelSeries") : t("liveTv.recordSeries")}
                variant="record"
                hasTVPreferredFocus={!watchable && !recordShown}
                isLoading={recording.busy === "series" || recording.busy === "cancelSeries"}
                disabled={recording.busy !== null}
                icon={<Ionicons name="repeat" size={IS_TV ? 34 : 22} color={COLORS.DESTRUCTIVE} />}
                onPress={seriesSet ? recording.cancelSeries : recording.recordSeries}
              />
            )}
          </>
        ) : (
          <ProgressButton
            title={
              photo
                ? t("common.open")
                : book
                  ? details.UserData?.PlaybackPositionTicks
                    ? t("reader.continueReading")
                    : t("reader.read")
                  : inGroup
                    ? t("info.playForGroup")
                    : details.UserData?.PlaybackPositionTicks
                      ? t("info.resume")
                      : t("info.play")
            }
            variant="primary"
            hasTVPreferredFocus
            icon={<Ionicons name={photo ? "expand" : book ? "book-outline" : "play"} size={IS_TV ? 34 : 22} color={palette.onAccent} />}
            onPress={handlePlay}
            onLongPress={startOver ? confirmStartOver : undefined}
            accessibilityActions={startOver ? [{ name: "startOver", label: t("info.startOver") }] : undefined}
            onAccessibilityAction={startOver ? onStartOverAction : undefined}
            accessibilityHint={startOver ? t("info.startOverHint") : undefined}
            progress={cardResumeProgress(details)}
          />
        )}
        {/* Photos only, and never on tvOS: React Native compiles the share module out there. */}
        {shareable && !folderInRow && (
          <FocusableButton
            title={t("common.share")}
            variant="secondary"
            icon={<Ionicons name="share-outline" size={IS_TV ? 34 : 22} color={palette.accent} />}
            onPress={handleShare}
            isLoading={sharing}
          />
        )}
        {folderInRow && (
          <FocusableButton title={t("info.showInFolder")} variant="secondary" icon={<Ionicons name="folder-outline" size={IS_TV ? 34 : 22} color={palette.accent} />} onPress={handleShowInFolder} />
        )}
      </View>

      {/* Playable leaves only: a photo carries no watched state, and no favorite of one is
          readable. A container's favorite is written but never readable either: the favorite-id
          sweep is a MediaTypes flatten, which no folder is in, and a favorited library is
          absent even from the unfiltered recursive query (measured, 10.11.11). Its "Watched"
          is not a flag either: Folder.MarkPlayed sweeps every descendant and resets each
          resume position, so only a series or season offers it, whose card fill states it. */}
      {!isContainer && !photo && !live ? (
        <View style={styles.actionRow}>
          <InfoActionRow
            isFavorite={isFavorite}
            isPlayed={isPlayed}
            read={book}
            cleared={clearArmed}
            onToggleFavorite={toggleFavorite}
            onToggleWatched={toggleWatched}
            // Any item with progress can clear it; fromResume also covers next-up cards
            // (zero progress, where removal is the session-local container dismissal).
            onToggleProgress={!!params.fromResume || (details.UserData?.PlaybackPositionTicks ?? 0) > 0 ? toggleClearProgress : undefined}
            downloadState={book ? undefined : downloadState}
            onToggleDownload={book ? undefined : toggleDownload}
            onStopRecording={recordingNow && details.TimerId ? handleStopRecording : undefined}
            extras={extras}
          />
        </View>
      ) : (
        (watchableFolder || extras.length > 0) && (
          <View style={styles.actionRow}>
            <InfoActionRow isPlayed={isPlayed} onToggleWatched={watchableFolder ? toggleWatched : undefined} extras={extras} />
          </View>
        )
      )}

      {/* A channel carries no description or streams worth a section; its groups say the rest. */}
      {!groupChannel && (
        <>
          {!!tagline && <Text style={styles.tagline}>{tagline}</Text>}
          {!!details.Overview && (
            <InfoFocusRow style={styles.overviewBlock}>
              {overviewParagraphs(details.Overview).map((paragraph, index) => (
                <Text key={index} style={[styles.overview, index > 0 && styles.overviewNext]}>
                  {paragraph}
                </Text>
              ))}
            </InfoFocusRow>
          )}
          {!!studiosLine && <Text style={styles.studios}>{studiosLine}</Text>}

          {people.length > 0 && (
            <>
              <Text style={styles.sectionHeading}>{t("info.castAndCrew")}</Text>
              {castGesture ? <GestureDetector gesture={castGesture}>{castRow}</GestureDetector> : castRow}
            </>
          )}

          {renderStreamSection(t("info.video"), streamsOf("Video"))}
          {renderStreamSection(t("info.audio"), streamsOf("Audio"))}
          {renderStreamSection(t("info.subtitles"), streamsOf("Subtitle"))}
          {deviceCopies.length > 0 && (
            <>
              {streamsOf("Subtitle").length === 0 && <Text style={styles.sectionHeading}>{t("info.subtitles")}</Text>}
              {deviceCopies.map((copy) => (
                <InfoFocusRow key={`device-subtitle-${copy.ordinal}`} style={styles.streamRow}>
                  <Text style={styles.streamTitle}>{copy.name}</Text>
                  <Text style={styles.streamDetail}>{joinMeta([languageFor(copy.language)?.native ?? copy.language, t("info.onThisDevice")])}</Text>
                </InfoFocusRow>
              ))}
            </>
          )}

          {detailRows.length > 0 && (
            <>
              <Text style={styles.sectionHeading}>{t("info.details")}</Text>
              {/* One focus stop for the whole table: a stream row per stream is a
              handful, but a landing per fact would be fifteen presses to cross. */}
              <InfoFocusRow style={styles.detailTable}>
                {detailRows.map((row) => (
                  <View key={row.label} style={styles.detailRow}>
                    <Text style={styles.detailLabel} numberOfLines={1}>
                      {row.label}
                    </Text>
                    <Text style={styles.detailValue}>{row.value}</Text>
                  </View>
                ))}
              </InfoFocusRow>
            </>
          )}

          {!!(fileName || fileLine) && (
            <>
              {/* Series, seasons and albums are directories on disk, not files. */}
              <Text style={styles.sectionHeading}>{isFolder(details) ? t("info.folder") : t("info.file")}</Text>
              <InfoFocusRow style={styles.streamRow}>
                {!!fileName && <Text style={styles.streamTitle}>{fileName}</Text>}
                {!!fileLine && <Text style={styles.streamDetail}>{fileLine}</Text>}
                {!!details.Path && <Text style={styles.filePath}>{details.Path}</Text>}
              </InfoFocusRow>
            </>
          )}

          {/* Last, so a lane that differs per file and connection never moves the header. */}
          {!!laneLabel && (
            <>
              <Text style={styles.sectionHeading}>{t("info.playback")}</Text>
              <InfoFocusRow style={styles.streamRow}>
                <View style={styles.playbackRow}>
                  <View style={[styles.laneDot, { backgroundColor: laneColor }]} />
                  <Text style={[styles.streamTitle, styles.playbackText]}>{laneLabel}</Text>
                </View>
              </InfoFocusRow>
            </>
          )}
        </>
      )}
    </>
  ) : null;

  const body = failed ? (
    <View style={[styles.stateWrap, !IS_TV && styles.padState]}>
      <Text style={styles.errorText}>{t("info.couldNotLoadDetails").replace("{title}", title || t("common.thisItem"))}</Text>
      <FocusableButton
        title={t("common.retry")}
        variant="retry"
        hasTVPreferredFocus
        onPress={() => {
          setFailed(false);
          setAttempt((n) => n + 1);
        }}
      />
    </View>
  ) : !ready ? (
    // The spinner is a focus stop on purpose: presenting a screen with nothing focusable on it
    // leaves focus outside the panel until the fetch resolves and a CTA claims it. Touch's first load
    // shows the host's centred spinner instead; a retry inside the shown card keeps this one.
    IS_TV || attempt > 0 ? (
      <View style={[styles.stateWrap, !IS_TV && styles.padState]}>
        <InfoFocusRow hasTVPreferredFocus unhighlighted>
          <LoadingRow label={t("info.loadingDetails").replace("{title}", title || t("common.thisItem"))} />
        </InfoFocusRow>
      </View>
    ) : null
  ) : (
    <View style={IS_TV ? styles.flex : styles.padBody}>
      {/* The artwork holds still behind the scroll; the scrim and the content's fill ride up over it.
          Artless items keep the same hero with their kind's glyph centered in it, the cards' no-poster mark. */}
      <View pointerEvents="none" style={[styles.heroArt, heroHeight > 0 && { height: heroHeight }, !shown && styles.unseen]}>
        {liveFrame ? (
          <View pointerEvents="none" style={[styles.liveArt, { height: heroArtArea }]}>
            <Image
              source={liveFrame}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              transition={LIVE_FRAME_TRANSITION_MS}
              cachePolicy="none"
              accessible
              accessibilityLabel={t("a11y.artwork").replace("{title}", title)}
            />
            {clipShown && liveClip ? <LiveClip clip={liveClip} /> : null}
          </View>
        ) : heroRef && heroArt ? (
          heroBoxed ? null : (
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, heroFadeStyle]}>
              <Image key={heroUri} source={heroRef} style={heroCropStyle} contentFit="cover" transition={0} accessible accessibilityLabel={t("a11y.artwork").replace("{title}", title)} />
            </Animated.View>
          )
        ) : showCollage ? (
          <View style={StyleSheet.absoluteFill} accessible accessibilityLabel={t("a11y.artwork").replace("{title}", title)}>
            <PosterCollage items={preview} height={IS_TV ? 600 : 300} />
          </View>
        ) : (
          <View style={styles.heroGlyph} accessible accessibilityLabel={t("a11y.artwork").replace("{title}", title)}>
            <Ionicons name={live ? "tv-outline" : isContainer ? "folder-outline" : itemGlyph(details)} size={IS_TV ? 140 : 88} color={HERO_GLYPH_INK} />
          </View>
        )}
      </View>
      <CardDragScroll
        active={active}
        pointerEvents={shown ? "auto" : "none"}
        onContentSizeChange={() => setContentSized(true)}
        style={[IS_TV ? styles.scroll : styles.padScroll, !shown && styles.unseen]}
        contentContainerStyle={IS_TV ? [styles.footedContent, !groupChannel && styles.tvContentPad] : groupChannel ? styles.footedContent : styles.cardContentPad}
        showsVerticalScrollIndicator={false}>
        {/* Opaque from the hero's foot down, under every focusable, so the content covers the artwork as it scrolls. */}
        <View pointerEvents="none" style={[styles.contentFill, { top: heroHeight }]} />
        <View
          pointerEvents="none"
          style={[styles.hero, heroHeight > 0 && { height: heroHeight }, heroRise > 0 && { marginBottom: -heroRise }]}
          onLayout={(event) => {
            setHeroWidth(event.nativeEvent.layout.width);
            setHeroMeasured(true);
          }}>
          <View style={[StyleSheet.absoluteFill, styles.heroScrim, footScrim]} />
          {/* Above the fade: a box has edges of its own to show. */}
          {!liveFrame && heroRef && heroArt && heroBoxed ? (
            <Animated.View pointerEvents="none" style={[heroCropStyle, heroFadeStyle]}>
              <Image key={heroUri} source={heroRef} style={StyleSheet.absoluteFill} contentFit="contain" transition={0} accessible accessibilityLabel={t("a11y.artwork").replace("{title}", title)} />
            </Animated.View>
          ) : null}
        </View>
        {/* The card's own lip and rim, re-painted above the opaque artwork and down to the card's foot.
          Outside the hero, whose clip would end it there; mounted before the title, CTAs and footer so it
          sits under every focusable. */}
        {IS_TV && <View pointerEvents="none" style={styles.heroEdge} />}
        {/* Title sits below the hero; on TV it and the CTAs ride up onto its foot (heroRise). */}
        <View style={[styles.heroTitleWrap, logoUri ? styles.heroLogoBelow : styles.heroTitleBelow, !IS_TV && styles.cardPad]}>
          {logoUri ? (
            <Image source={{ uri: logoUri }} style={[styles.heroLogo, { width: logoWidth }]} contentFit="contain" transition={200} accessible accessibilityLabel={title} />
          ) : (
            <Text style={styles.heroTitle} numberOfLines={2}>
              {title}
            </Text>
          )}
          {!!contextLine && <Text style={styles.heroContext}>{contextLine}</Text>}
        </View>
        <View style={IS_TV ? styles.tvPad : styles.cardPad}>
          {!!metaLine && <Text style={[styles.metaLine, styles.metaBlock]}>{metaLine}</Text>}
          {channelOffline && (
            <View style={[styles.laneRow, metaLine ? styles.laneBlock : styles.metaBlock]}>
              <Ionicons name="cloud-offline" size={IS_TV ? 24 : 15} color={COLORS.TEXT_SECONDARY} />
              <Text style={styles.metaLine}>{t("liveTv.offline")}</Text>
            </View>
          )}
          {(recordingNow || recordTimer?.Status === "InProgress" || !!recordTimer?.SeriesTimerId) && (
            <View style={[styles.laneRow, styles.laneBlock]}>
              <View style={[styles.laneDot, { backgroundColor: COLORS.DESTRUCTIVE }]} />
              <Text style={styles.recordingNowText}>{recordingNow || recordTimer?.Status === "InProgress" ? t("liveTv.recordingNow") : t("liveTv.seriesRules")}</Text>
            </View>
          )}
          {sections}
        </View>
        {/* The guide's groups bar in the card's footer. */}
        {details && groupChannel && (
          <>
            {/* Pushes the footer to the card's foot when the content is short. */}
            <View style={styles.footerGap} />
            <SectionFooter focusable>
              <View style={styles.groupFooter}>
                <ChannelGroupBand channel={groupChannel} nextFocusUp={leadCtaHandle} cornerRadius={IS_TV ? undefined : PAD_CARD_RADIUS} />
              </View>
            </SectionFooter>
          </>
        )}
      </CardDragScroll>
    </View>
  );

  // The route owns the touch chrome (backdrop, card frame, close button): it stays put while the pages slide.
  if (!IS_TV) return body;

  return (
    <TVFocusGuideView style={styles.flex} trapFocusUp autoFocus>
      <View style={styles.tvRoot}>
        {/* The app's own ambient canvas, not the item's artwork; the art belongs to the card's hero. */}
        <AmbientBackground />
        {/* The card IS a sunken section: radius, background and inset shadow all inherited. */}
        <View style={[settingsStyles.section, styles.card]}>{body}</View>
      </View>
    </TVFocusGuideView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  tvRoot: {
    flex: 1,
    backgroundColor: COLORS.BACKGROUND_DEEP,
    alignItems: "center",
  },
  // Sizing overrides on top of settingsStyles.section; look and radius come from there.
  card: {
    flex: 1,
    width: 1100,
    maxWidth: "86%",
    marginVertical: 56,
  },
  stateWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: IS_TV ? 28 : 18,
    padding: 32,
  },
  errorText: {
    fontSize: IS_TV ? 26 : 16,
    color: COLORS.TEXT_SECONDARY,
    textAlign: "center",
  },
  scroll: {
    flex: 1,
  },
  // The touch card fits its content: flexGrow 0 keeps the scroll content-sized until the card's max height.
  padScroll: {
    flexGrow: 0,
  },
  // Hidden by the card's clip, never by opacity: the action circles are glass.
  unseen: {
    transform: [{ translateY: 10000 }],
  },
  cardContentPad: {
    paddingBottom: 28,
  },
  // The fitted card has no height of its own; this keeps loading and error from collapsing it.
  padState: {
    flex: 0,
    minHeight: 320,
  },
  // Full-bleed artwork heading; the title sits in its bottom-left corner.
  // NO aspectRatio here, ever: Yoga recomputes the WIDTH from it (even against
  // width 100% or an explicit height) and the artwork stops covering the header.
  // Height only; the measured inline value refines this default (see heroWidth).
  hero: {
    width: "100%",
    height: IS_TV ? 460 : 240,
    justifyContent: "flex-end",
    overflow: "hidden",
  },
  // The touch card fits its content up to its max height; the scroll inside shrinks to it.
  padBody: {
    flexShrink: 1,
  },
  // The still artwork layer behind the scroll, the hero's size.
  heroArt: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: IS_TV ? 460 : 240,
    backgroundColor: COLORS.SURFACE,
    // The top-anchored crop overhangs the foot of the hero.
    overflow: "hidden",
  },
  contentFill: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: `${HERO_FADE_RGB}1)`,
  },
  // Bottom stop matches the surface under the hero: the section bg on TV, the sheet on phone.
  heroScrim: {
    experimental_backgroundImage: `linear-gradient(to bottom, ${HERO_FADE_RGB}0) 15%, ${HERO_FADE_RGB}0.3) 50%, ${HERO_FADE_RGB}0.7) 80%, ${HERO_FADE_RGB}1) 100%)`,
  },
  // The art area itself, which the fade covers by its foot; the clip fills it as the picture does.
  liveArt: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
  heroEdge: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    boxShadow: `${RECESS_EDGE.LIP_TOP}, ${RECESS_EDGE.RIM}`,
  },
  heroGlyph: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: "center",
    alignItems: "center",
    marginHorizontal: HERO_BOX.side,
    marginTop: HERO_BOX.top,
    marginBottom: HERO_BOX.bottom,
  },
  // Centred on the same axis as the CTA rows below, so the panel reads as one column.
  // Everything from the overview down stays flush left.
  // No alignItems: the two Texts centre themselves with textAlign, and centring here would
  // stop heroLogo stretching, leaving its percentage width nothing to resolve against.
  heroTitleWrap: {
    paddingBottom: IS_TV ? 14 : 10,
    paddingHorizontal: IS_TV ? 48 : 0,
  },
  heroTitleBelow: {
    marginTop: IS_TV ? 5 : 16,
  },
  // A logo rides up into the foot of the artwork on TV, where the scrim has already faded it to
  // the surface; the phone's hero is too short to give any of it away.
  heroLogoBelow: {
    marginTop: IS_TV ? -100 : 10,
  },
  heroTitle: {
    fontSize: IS_TV ? 44 : 30,
    fontWeight: "700",
    color: COLORS.TEXT_PRIMARY,
    textAlign: "center",
  },
  heroContext: {
    fontSize: IS_TV ? 24 : 15,
    fontWeight: "500",
    color: "rgba(255, 255, 255, 0.9)",
    marginTop: IS_TV ? 8 : 4,
    textAlign: "center",
  },
  // Full width, or "contain" centres the art inside a 60% box that starts after the wrap's
  // left padding, off the card's axis. Height is what actually binds a wide logo's size.
  // Width comes measured, not as a percentage: contain then binds on width for a wide mark,
  // and the default centre position needs no string that could parse to an edge.
  heroLogo: {
    height: IS_TV ? 190 : 84,
  },
  // Interior padding for everything below the hero, on TV and inside the touch card.
  tvPad: {
    paddingHorizontal: 48,
  },
  cardPad: {
    paddingHorizontal: CARD_PAD,
  },
  metaBlock: {
    marginTop: IS_TV ? 18 : 12,
  },
  laneBlock: {
    marginTop: 8,
  },
  metaLine: {
    fontSize: IS_TV ? 22 : 14,
    color: COLORS.TEXT_SECONDARY,
    textAlign: "center",
  },
  laneRow: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "center",
    gap: IS_TV ? 10 : 6,
  },
  playbackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: IS_TV ? 10 : 6,
  },
  playbackText: {
    flexShrink: 1,
  },
  laneDot: {
    width: IS_TV ? 10 : 7,
    height: IS_TV ? 10 : 7,
    borderRadius: 999,
  },
  // The live-recording tag on the lane-row frame.
  recordingNowText: {
    fontSize: IS_TV ? 21 : 13,
    fontWeight: "700",
    color: COLORS.DESTRUCTIVE_SOFT,
  },
  // Content-sized buttons (FocusableButton's own min width), centered in the panel. A
  // container can carry four (videos, audio, slideshow, show in folder), past the width of
  // the 1100pt TV card and of a landscape phone, so the row wraps.
  ctaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignSelf: "center",
    justifyContent: "center",
    gap: IS_TV ? 28 : 16,
    marginTop: IS_TV ? 28 : 22,
  },
  // The stack, when the row does not fit: one width for the whole stack, taken from the widest button. Hierarchy
  // is fill against outline, never button size.
  ctaColumn: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 22,
  },
  ctaColumnFull: {
    alignSelf: "stretch",
  },
  livePair: {
    flexDirection: "row",
    gap: 16,
  },
  // Content grows to the card so a channel's groups footer sits at its foot (and on TV the re-painted rim, heroEdge, ends there).
  footedContent: {
    flexGrow: 1,
  },
  tvContentPad: {
    paddingBottom: 48,
  },
  footerGap: {
    flex: 1,
    minHeight: IS_TV ? 52 : 34,
  },
  // The settings note's sunken band, with the groups bar run edge to edge across it.
  groupFooter: {
    backgroundColor: COLORS.SURFACE_SUNKEN,
  },
  // Content-proportional widths so a long label ("Cancel recording") keeps one line.
  livePairButton: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    paddingHorizontal: 12,
  },
  actionRow: {
    marginTop: IS_TV ? 52 : 34,
  },
  tagline: {
    fontSize: IS_TV ? 25 : 15,
    fontStyle: "italic",
    color: COLORS.TEXT_SECONDARY,
    marginTop: IS_TV ? 28 : 18,
  },
  overviewBlock: {
    marginTop: IS_TV ? 16 : 12,
  },
  // No maxWidth: the focus block behind it spans the column, so a capped measure leaves a
  // gap inside the highlight. Leading carries the readability instead.
  overview: {
    fontSize: IS_TV ? 22 : 15,
    lineHeight: IS_TV ? 34 : 23,
    color: "rgba(255, 255, 255, 0.94)",
  },
  overviewNext: {
    marginTop: IS_TV ? 18 : 12,
  },
  studios: {
    fontSize: IS_TV ? 21 : 13,
    color: COLORS.TEXT_SECONDARY,
    marginTop: IS_TV ? 8 : 5,
  },
  sectionHeading: {
    fontSize: IS_TV ? 22 : 13,
    fontWeight: "600",
    color: COLORS.TEXT_TERTIARY,
    textTransform: "uppercase",
    letterSpacing: 1.5,
    marginTop: IS_TV ? 36 : 24,
    marginBottom: IS_TV ? 14 : 8,
  },
  castRow: {
    flexDirection: "row",
    gap: IS_TV ? 24 : 14,
  },
  castEntry: {
    width: IS_TV ? 120 : 76,
    alignItems: "center",
    gap: IS_TV ? 8 : 4,
  },
  castPhoto: {
    width: IS_TV ? 100 : 64,
    height: IS_TV ? 100 : 64,
    borderRadius: 999,
    backgroundColor: COLORS.SURFACE,
  },
  castPhotoEmpty: {
    alignItems: "center",
    justifyContent: "center",
  },
  castName: {
    fontSize: IS_TV ? 17 : 12,
    fontWeight: "600",
    color: COLORS.TEXT_PRIMARY,
    textAlign: "center",
  },
  castRole: {
    fontSize: IS_TV ? 15 : 11,
    color: COLORS.TEXT_SECONDARY,
    textAlign: "center",
  },
  streamRow: {
    marginBottom: IS_TV ? 14 : 10,
  },
  streamTitle: {
    fontSize: IS_TV ? 23 : 15,
    fontWeight: "600",
    color: COLORS.TEXT_PRIMARY,
  },
  streamDetail: {
    fontSize: IS_TV ? 21 : 13,
    color: COLORS.TEXT_SECONDARY,
    marginTop: 2,
  },
  // The path is the longest thing on the panel and the least urgent; it wraps
  // rather than truncating, so a file can always be located from what is shown.
  filePath: {
    fontSize: IS_TV ? 18 : 12,
    color: COLORS.TEXT_TERTIARY,
    marginTop: 4,
  },
  detailTable: {
    marginBottom: IS_TV ? 8 : 4,
  },
  // Label and value on one line, label fixed so the values stack into a column.
  detailRow: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: IS_TV ? 16 : 10,
    marginBottom: IS_TV ? 10 : 7,
  },
  detailLabel: {
    width: IS_TV ? 200 : 122,
    fontSize: IS_TV ? 21 : 13,
    color: COLORS.TEXT_TERTIARY,
  },
  detailValue: {
    flex: 1,
    fontSize: IS_TV ? 23 : 15,
    color: COLORS.TEXT_PRIMARY,
  },
});
