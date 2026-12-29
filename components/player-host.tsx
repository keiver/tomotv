import { DismissPan } from "@/components/dismiss-pan";
import { ImageSubtitleOverlay } from "@/components/image-subtitle-overlay";
import { COLORS } from "@/constants/colors";
import { t } from "@/services/i18n";
import { usePlayerSessionHost, type HostMode, type InlineFrame, type PlayerHostBridge, type PlayerTvConfig } from "@/contexts/PlayerSessionContext";
import { MULTIVIEW_PLAYBACK_OWNER, setPlaybackHold } from "@/services/playbackHold";
import { setToastPlayerOnScreen } from "@/services/toast";
import { onScreenAppeared } from "@/services/screenAppeared";
import { channelOnOneConnection, isHotChannel } from "@/services/liveRing";
import { useVideoPlayback } from "@/hooks/useVideoPlayback";
import { stageReason, stageStatus, stageStopped, usePlaybackStage } from "@/hooks/usePlaybackStage";
import { useItemPoster } from "@/hooks/useItemPoster";
import { chapterFrameUrl } from "@/services/localRemux";
import { fetchNextEpisodeAutoPlay, getChapterImageUrl, isLiveChannel, JELLYFIN_TIME } from "@/services/jellyfinApi";
import { playQueueManager } from "@/services/playQueueManager";
import { isJoined as syncPlayIsJoined } from "@/services/syncPlayManager";
import { cleanLabel } from "@/utils/cleanLabel";
import { playerInfoTags, playerTitleLines } from "@/utils/seasonEpisode";
import { logger } from "@/utils/logger";
import { router } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, TVEventControl, useTVEventHandler, View } from "react-native";
import Video from "react-native-video";
import type { OnLoadData, OnPictureInPictureStatusChangedData, OnVideoErrorData } from "react-native-video";
import type { JellyfinVideoItem } from "@/types/jellyfin";

/**
 * The app's one video player, mounted above the navigator so a PiP window can
 * outlive /player. Parks off screen whenever the route has something focusable,
 * since a view above a focusable strands tvOS focus.
 */

/** How far after a PiP restore the completion flag is re-armed, in ms. */
const RESTORE_REARM_MS = 1000;
/** How long channel swipes must stop before the channel they land on opens, in ms. */
const LIVE_FLIP_SETTLE_MS = 500;
/** The same wait when the channel's provider is set to one connection: a swipe that opens it takes the only slot. */
const ONE_CONNECTION_FLIP_SETTLE_MS = 3000;

const ignore = () => {};

/** iPhone, iPad and Mac playback runs inside AVKit's presented player; tvOS never presents. */
const PRESENTS_NATIVE_FULLSCREEN = Platform.OS === "ios" && !Platform.isTV;
/** How long a requested presentation has to confirm before a waiting teardown stops waiting, in ms. */
const PRESENT_CONFIRM_TIMEOUT_MS = 1500;
/** Same, for a requested dismissal. The native backstop covers the teardown that goes ahead anyway. */
const DISMISS_CONFIRM_TIMEOUT_MS = 1500;
/** How long after a PiP hand-off a second dismissal event still counts as part of it, in ms. */
const PIP_HANDOFF_BURST_MS = 1500;
/** The longest Menu stays ignored after the player closes when no screen reports it appeared, in ms. */
const CLOSE_MENU_HOLD_MAX_MS = 3000;

/**
 * The item's chapter markers in the shape react-native-video wants, or undefined
 * when there are none worth sending.
 *
 * Exported so the rule can be read and tested on its own, the same reason
 * escapeAction is exported from mac-key-commands.tsx.
 *
 * The library maps this prop onto the player item's navigationMarkerGroups,
 * which is what puts a Chapters tab in AVKit's swipe-down info panel. That
 * property exists only in the tvOS SDK, and the library's own wiring sits behind
 * `#if os(tvOS)`, so the caller sends this on TV alone rather than shipping an
 * array everywhere for a prop only one platform reads.
 *
 * Not routed through PlayerTvConfig like the skip pills and the Up Next tab are:
 * those are computed from the QUEUE, which only the route knows, while chapters
 * come off the item the host has already loaded.
 *
 * A uri is the chapter's picture: the server's extracted keyframe where the library has one, else
 * the one the engine makes under `frameBase` (FrameGrabber.swift). Both wait for `artwork`, which
 * the host turns on at PLAYING: the patched RCTVideoTVUtils fetches a picture the moment a uri
 * reaches it. Titles alone until then.
 */
export function playerChapters(item: JellyfinVideoItem | null, frameBase: string | null = null, artwork = false): { title: string; startTime: number; endTime: number; uri?: string }[] | undefined {
  if (!item?.Chapters?.length) return undefined;
  const runtimeSeconds = (item.RunTimeTicks ?? 0) / JELLYFIN_TIME.TICKS_PER_SECOND;
  // Jellyfin reports a runtime of 0 for anything whose duration it could not read. A known
  // runtime governs: a marker at or past it is junk, dropped before it can supply a neighbour's end.
  const markers = item.Chapters.map((chapter, index) => ({ chapter, index, start: chapter.StartPositionTicks / JELLYFIN_TIME.TICKS_PER_SECOND })).filter(
    ({ start }) => runtimeSeconds <= 0 || start < runtimeSeconds,
  );
  if (!markers.length) return undefined;
  const lastStart = markers[markers.length - 1].start;
  const previousGap = markers.length > 1 ? lastStart - markers[markers.length - 2].start : 0;
  const lastEnd = runtimeSeconds > 0 ? runtimeSeconds : lastStart + Math.max(previousGap, 1);
  const chapters = markers
    .map(({ chapter, index, start }, position) => {
      // The server's own keyframe when the library extracted one, else the engine's.
      const uri = !artwork ? "" : chapter.ImageTag ? getChapterImageUrl(item.Id, index, chapter.ImageTag) : (chapterFrameUrl(frameBase, start) ?? "");
      return {
        // Jellyfin sends no Name for files whose chapters were never titled, which is most of them.
        title: cleanLabel(chapter.Name?.trim()) || t("player.chapterNum").replace("{num}", String(index + 1)),
        startTime: start,
        // A chapter ends where the next begins; the last ends at the runtime.
        endTime: position + 1 < markers.length ? markers[position + 1].start : lastEnd,
        ...(uri ? { uri } : {}),
      };
    })
    .filter((chapter) => chapter.endTime > chapter.startTime);
  // A single chapter spanning the whole film is what ffmpeg reports for a file
  // with no real chapters, and a one-entry list is a worse info panel than none.
  return chapters.length > 1 ? chapters : undefined;
}

/**
 * Where AVKit's presented player is in its life. See endSession.
 *
 * "dismissing" is entered only when WE ask for the dismissal, never from the will-event: AVKit
 * announces that one for transitions the viewer can still cancel, and a state the viewer can
 * strand us in is the bug this whole file is built around.
 */
type PresentationState = "none" | "pending" | "up" | "dismissing";

interface HostSession {
  videoId: string;
  videoName?: string;
  startPositionTicks?: number;
  playedAtStart?: boolean;
  probe?: string;
  sessionKey: string;
  isLive?: boolean;
  queueMode?: boolean;
  inline?: boolean;
  multiview?: boolean;
}

type PipState = "none" | "active" | "detached";

/** What <Video> plays from. Held whole across a live flip, since any change re-applies it natively. */
interface PlayerSource {
  uri: string;
  metadata?: { title: string; imageUri?: string; logo?: boolean; contentRating?: string; genre?: string };
  startPosition?: number;
}

export function PlayerHost() {
  const { registerHost, publish, handlersRef } = usePlayerSessionHost();

  // State for rendering, ref for the AVKit callbacks and the bridge, which are
  // called from outside React and need the current value.
  const [session, setSession] = useState<HostSession | null>(null);
  const sessionRef = useRef<HostSession | null>(null);
  const applySession = useCallback((next: HostSession | null) => {
    sessionRef.current = next;
    setSession(next);
  }, []);

  // The next item waits for the current one to finish leaving. Starting one on
  // top of a live session overlaps two players, two engine sessions and two
  // reporters, in no defined order.
  const [pending, setPending] = useState<HostSession | null>(null);
  const pendingRef = useRef<HostSession | null>(null);
  const applyPending = useCallback((next: HostSession | null) => {
    pendingRef.current = next;
    setPending(next);
  }, []);

  // A live channel flip swaps the session's item under one mounted <Video>: the last stream's
  // source stays on it until the new one lands, so AVKit keeps its player and replaces the item
  // in place (RCTVideo.setSrc) under its own channel interstitial.
  const [liveSwitching, setLiveSwitching] = useState(false);
  const [heldSource, setHeldSource] = useState<PlayerSource | null>(null);
  // The flip commit still reads the outgoing channel's PLAYING; the flag may only clear once the
  // hook has restarted for the new one.
  const liveFlipRestartedRef = useRef(false);
  // A burst of swipes changes the channel at once but opens only the one it settles on.
  const [liveSettling, setLiveSettling] = useState(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // AVKit's channel interstitial is on screen: up from the swipe until the channel plays or the skip is abandoned.
  const [liveInterstitialUp, setLiveInterstitialUp] = useState(false);

  const [tvConfig, setTvConfig] = useState<PlayerTvConfig>({});

  // An inline session plays in the frame its screen reports (the pinned band), parked with sound while it reports none,
  // and in AVKit's presented player when asked.
  const [inlineFrame, setInlineFrame] = useState<InlineFrame | null>(null);
  const [inlineOverlay, setInlineOverlay] = useState<React.ReactNode>(null);
  const [inlineMuted, setInlineMuted] = useState(false);
  // Full screen was asked for while the inline channel was still opening.
  const fullscreenWhenLoadedRef = useRef(false);

  // Playback finished, and the route owns the screen from here: the phone's Up Next card,
  // or the pop that ends the session. Nothing in the state machine says so (onEnd reports
  // to the server and calls the route, leaving state.type PLAYING), so without this the
  // stage stays up, opaque, above the navigator and wearing the closing curtain, and the
  // card the route just mounted is announced behind a black screen. Set only from the
  // presented (phone) callbacks: tvOS draws its Up Next INSIDE AVKit and needs the host on
  // screen to do it. Cleared whenever a session starts or is adopted.
  const [ended, setEnded] = useState(false);

  const [pip, setPipState] = useState<PipState>("none");
  const pipRef = useRef<PipState>("none");
  const setPip = useCallback((next: PipState) => {
    pipRef.current = next;
    setPipState(next);
  }, []);
  // A player a PiP window has shown is never remounted for the rest of its session: the window
  // shares its AVPlayer. Pinned to the key it had, since any change to the key remounts.
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);

  // The presented player's life, and a teardown that arrived before it could be presented or
  // dismissed. Both waits exist for the same reason: unmounting <Video> while AVKit still has a
  // presentation on screen strands it (see endSession).
  const presentationRef = useRef<PresentationState>("none");
  const endWhenPresentedRef = useRef(false);
  const presentWaitRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endWhenDismissedRef = useRef(false);
  const dismissWaitRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticDismissRef = useRef(false);

  const hostVisibleRef = useRef(false);
  // tvOS: Menu stays caught and ignored from the close until the screen beneath has appeared.
  const [closeHold, setCloseHoldState] = useState(false);
  const closeHoldRef = useRef(false);
  const setCloseHold = useCallback((next: boolean) => {
    closeHoldRef.current = next;
    setCloseHoldState(next);
  }, []);

  // The route's callbacks, reached through the provider's ref so the queue can
  // churn their identities without restarting playback. A session with no route
  // attached is a detached PiP window: nothing is listening, so playback ending
  // ends the session instead.
  //
  // endSession is reached through a ref rather than directly, because it needs the player
  // that useVideoPlayback owns and this is an argument to that hook. Safe by ordering: the
  // effect below assigns it on the host's first commit, and nothing can have finished
  // playing by then.
  const endSessionRef = useRef<() => void>(() => {});
  const routelessEndRef = useRef<() => void>(() => {});
  const handlePlaybackEnd = useCallback(() => {
    if (!handlersRef.current) {
      routelessEndRef.current();
      return;
    }
    handlersRef.current.onPlaybackEnd();
  }, [handlersRef]);

  const {
    videoRef,
    sourceUri,
    startPositionMs,
    paused,
    maxBitRate,
    forwardBufferSeconds,
    videoCallbacks,
    state,
    liveEnded,
    showLoadingOverlay,
    pause,
    retry,
    reloadAtPlayhead,
    applySubtitleTimeOffset,
    alignSubtitleTiming,
    videoDetails,
    togglePlay,
    seekBy,
    imageSubtitleSessionUrl,
    activeImageSubtitleStream,
    currentTimeRef,
    selectedTextTrack,
    selectedAudioTrack,
    chapterFrameBaseUrl,
    activeTextSubtitle,
  } = useVideoPlayback({
    videoId: session?.videoId ?? "",
    skip: session === null || liveSettling,
    startPositionTicks: session?.startPositionTicks,
    playedAtStart: session?.playedAtStart,
    onPlaybackEnd: handlePlaybackEnd,
    probe: session?.probe,
    skipWindows: tvConfig.skipWindows,
    creditsStart: tvConfig.creditsStart,
  });

  // Disarm a teardown that is waiting on a presentation. Called wherever a session is
  // established as well as torn down: the flag outliving the session that armed it would
  // have the NEXT item's presentation end the session it just started.
  const clearPresentationWait = useCallback(() => {
    endWhenPresentedRef.current = false;
    if (presentWaitRef.current) {
      clearTimeout(presentWaitRef.current);
      presentWaitRef.current = null;
    }
    endWhenDismissedRef.current = false;
    if (dismissWaitRef.current) {
      clearTimeout(dismissWaitRef.current);
      dismissWaitRef.current = null;
    }
  }, []);

  // The teardown itself: the session is gone, and <Video> unmounts with it.
  const finishSession = useCallback(() => {
    logger.info("Player host: session ended", { service: "PlayerHost" });
    presentationRef.current = "none";
    clearPresentationWait();
    if (Platform.isTV && hostVisibleRef.current && handlersRef.current) setCloseHold(true);
    applySession(null);
    setTvConfig({});
    setPip("none");
    setPinnedKey(null);
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
    setLiveSettling(false);
  }, [applySession, clearPresentationWait, setPip, setCloseHold, handlersRef]);

  /**
   * Take the presentation down, once. Flagged so the dismissal event it triggers is not read as
   * a user close, and stated so nothing asks twice while the animation is still running.
   */
  const requestDismissal = useCallback(() => {
    if (presentationRef.current !== "up") return;
    programmaticDismissRef.current = true;
    presentationRef.current = "dismissing";
    videoRef.current?.setFullScreen(false);
  }, [videoRef]);

  /**
   * End the session, but never out from under a presentation.
   *
   * Unmounting <Video> while AVKit's player is presented strands it: RCTVideo's
   * removeFromSuperview nils the player and pulls the controller's view out of the presentation
   * container. So a teardown mid-present waits for DidPresent, and one over a live presentation
   * asks for the dismissal and waits for DidDismiss: asking is not the same as it having
   * happened, and the animation outlives this call. Both waits give up on a timeout rather than
   * hold a session nothing can end; the patch's teardown dismiss is what makes giving up safe.
   */
  const endSession = useCallback(() => {
    if (!sessionRef.current) return;

    if (PRESENTS_NATIVE_FULLSCREEN && presentationRef.current === "pending") {
      if (endWhenPresentedRef.current) return;
      logger.info("Player host: teardown waiting for the presentation to land", { service: "PlayerHost" });
      endWhenPresentedRef.current = true;
      presentWaitRef.current = setTimeout(() => {
        presentWaitRef.current = null;
        if (!endWhenPresentedRef.current || !sessionRef.current) return;
        logger.warn("Player host: presentation never confirmed, ending the session anyway", { service: "PlayerHost" });
        finishSession();
      }, PRESENT_CONFIRM_TIMEOUT_MS);
      return;
    }

    if (PRESENTS_NATIVE_FULLSCREEN && (presentationRef.current === "up" || presentationRef.current === "dismissing")) {
      requestDismissal(); // no-op if onEnd/onError already asked
      if (endWhenDismissedRef.current) return;
      endWhenDismissedRef.current = true;
      logger.info("Player host: teardown waiting for the dismissal to land", { service: "PlayerHost" });
      dismissWaitRef.current = setTimeout(() => {
        dismissWaitRef.current = null;
        if (!endWhenDismissedRef.current || !sessionRef.current) return;
        logger.warn("Player host: dismissal never confirmed, ending the session anyway", { service: "PlayerHost" });
        finishSession();
      }, DISMISS_CONFIRM_TIMEOUT_MS);
      return;
    }

    finishSession();
  }, [finishSession, requestDismissal]);

  useEffect(() => {
    endSessionRef.current = endSession;
  }, [endSession]);

  // A live channel that ended with no reopen left, in a detached window with no route to show the
  // error: close it. With a route attached, the route owns the error screen.
  useEffect(() => {
    if (liveEnded && !handlersRef.current && sessionRef.current) {
      logger.info("Player host: live channel ended with no route attached, ending the session", { service: "PlayerHost" });
      endSession();
    }
  }, [liveEnded, endSession, handlersRef]);

  /**
   * The route is leaving, and a live PiP window outlives it. Tested against "none" rather
   * than "active" because handleBack stops the session and THEN pops: the release that
   * follows arrives already detached and must not tear the window down.
   */
  const leaveRoute = useCallback(() => {
    if (pipRef.current === "none") {
      endSession();
      return;
    }
    logger.info("Player host: route left, PiP window keeps playing", { service: "PlayerHost" });
    setPip("detached");
  }, [endSession, setPip]);

  // Drag down to leave (phone). AVKit's ✕ and swipe are the way out of the presented player;
  // this is the way out of every state where the presentation is NOT what's on screen and the
  // stage covers the app anyway. Same rule as above: no route attached, the session ends itself.
  const handleDismissGesture = useCallback(() => {
    if (!sessionRef.current) return;
    logger.info("Player host: dismissed by drag", { service: "PlayerHost" });
    if (!handlersRef.current) {
      endSession();
      return;
    }
    handlersRef.current.onRequestBack();
  }, [endSession, handlersRef]);

  // AirPlay / Now Playing metadata: react-native-video copies source.metadata into
  // the player item's externalMetadata (fetching imageUri as the artwork item),
  // which is what the AirPlay placeholder and info panel display. Without it those
  // surfaces show no title or image.
  const artwork = useItemPoster(videoDetails, 600, { deferWhileVideo: true });
  const sourceMetadata = useMemo(() => {
    if (!videoDetails) return undefined;
    // Apple TV's title view: the series large with "S04E19 · Episode name" above it, a movie with its
    // year. iPhone keeps the item's own name as the title, the only line its lock screen shows.
    const lines = Platform.isTV ? playerTitleLines(videoDetails) : null;
    return {
      title: cleanLabel(lines ? lines.title : videoDetails.Name),
      ...(lines ? { subtitle: cleanLabel(lines.subtitle) } : {}),
      ...(Platform.isTV ? playerInfoTags(videoDetails) : {}),
      ...(artwork ? { imageUri: artwork.uri } : {}),
      // A channel's image is its logo however the player was opened: the patch bakes it onto the info panel's tile.
      ...(session?.isLive || isLiveChannel(videoDetails) ? { logo: true } : {}),
    };
  }, [videoDetails, artwork, session?.isLive]);
  const streamSource = useMemo<PlayerSource | null>(
    () =>
      sourceUri === null
        ? null
        : {
            uri: sourceUri,
            // jellyfin-multi:// is treated as network by patched react-native-video
            metadata: sourceMetadata,
            // Null off the Mac, where the hook seeks after load instead.
            ...(startPositionMs !== null ? { startPosition: startPositionMs } : {}),
          },
    [sourceUri, sourceMetadata, startPositionMs],
  );

  // Only once there is a picture to show. Loading and error belong to the route,
  // whose overlay and buttons are the focus anchors. tvOS PiP hides the host; phone PiP
  // keeps it while the route is up, and a detached window parks it on both.
  // Deliberate cascades: the held source and the flip flag follow the stream and the session.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (streamSource !== null && !showLoadingOverlay) setHeldSource(streamSource);
    else if (session === null) setHeldSource(null);
  }, [streamSource, session, showLoadingOverlay]);
  // The flip ends when the new channel plays, fails with no rung left, or the session goes. A failure
  // under the interstitial holds it instead: AVKit only arms the swipe on a playing item, the interstitial's own swipe always.
  const failedForGood = state.type === "ERROR" && !state.canRetryWithTranscode;
  const liveFlipFailed = Platform.isTV && liveSwitching && liveInterstitialUp && failedForGood;
  useEffect(() => {
    if (!liveSwitching) return;
    if (state.type !== "PLAYING" && state.type !== "ERROR") liveFlipRestartedRef.current = true;
    const played = liveFlipRestartedRef.current && state.type === "PLAYING";
    if (played) setLiveInterstitialUp(false);
    if (session === null || played || (liveFlipRestartedRef.current && failedForGood && !liveFlipFailed)) setLiveSwitching(false);
  }, [liveSwitching, session, state.type, failedForGood, liveFlipFailed]);
  // A live session keeps its player mounted through every reload, retry and flip, so AVKit holds its
  // presentation, focus and the channel swipe. The channel on screen failing with no rung left parks it: its error shows.
  const liveHeld = session?.isLive === true && heldSource !== null && (!failedForGood || liveFlipFailed);
  // Same for a player a PiP window is showing, so an advance or a retry never unmounts it.
  const pipHeld = pinnedKey !== null && heldSource !== null && !failedForGood;
  const shownSource = streamSource ?? (liveHeld || pipHeld ? heldSource : null);
  const shownUri = shownSource?.uri ?? null;
  // Under a presented player the stage is an opaque cover, so a hold never puts it over the route's loading screen.
  const heldOnStage = liveHeld && (!PRESENTS_NATIVE_FULLSCREEN || session?.inline === true);
  // A live player that unmounts takes its presentation down with it, and no event says so.
  const livePlayerMounted = session?.isLive === true && shownUri !== null;
  useEffect(() => {
    if (!livePlayerMounted) return;
    return () => {
      presentationRef.current = "none";
    };
  }, [livePlayerMounted]);
  useEffect(() => {
    if (session?.isLive && failedForGood) requestDismissal();
  }, [session?.isLive, failedForGood, requestDismissal]);
  const shownUriRef = useRef<string | null>(null);
  useEffect(() => {
    shownUriRef.current = shownUri;
  }, [shownUri]);

  // A routeless window at its item's end: a queue rolls into the next item inside the window, as the
  // route's autoplay would, and anything else ends the session.
  const handleRoutelessEnd = useCallback(() => {
    const current = sessionRef.current;
    const { queue, currentIndex } = playQueueManager.getState();
    const rolls = current?.queueMode && !current.isLive && pipRef.current !== "none" && !syncPlayIsJoined() && queue[currentIndex]?.Id === current.videoId && playQueueManager.hasNext();
    if (!current || !rolls) {
      endSession();
      return;
    }
    void fetchNextEpisodeAutoPlay().then((enabled) => {
      // Something else took the session while the setting loaded.
      if (sessionRef.current !== current) return;
      const next = enabled ? playQueueManager.advanceToNext() : null;
      if (!next) {
        endSession();
        return;
      }
      logger.info("Player host: advancing a routeless PiP window", { service: "PlayerHost", to: next.Name });
      applySession({ ...current, videoId: next.Id, videoName: next.Name, startPositionTicks: undefined, playedAtStart: undefined, probe: undefined, sessionKey: `${current.sessionKey}:${next.Id}` });
      setEnded(false);
      clearPresentationWait();
      setPinnedKey((pinned) => pinned ?? shownUriRef.current);
    });
  }, [endSession, applySession, clearPresentationWait]);
  useEffect(() => {
    routelessEndRef.current = handleRoutelessEnd;
  }, [handleRoutelessEnd]);
  // What AVKit's channel interstitial says under the channel's name once a flip runs long: the
  // status line, and what the current stage waits on on its own line after that.
  const flipStage = usePlaybackStage();
  const liveChannelStage = useMemo(() => {
    if (liveFlipFailed) return flipStage.stage ? `${t("player.unableToPlay")}\n${stageStopped(flipStage.stage, { live: true })}` : t("player.unableToPlay");
    if (!liveSwitching || !flipStage.stage || flipStage.phase === "quiet") return undefined;
    const reason = flipStage.phase === "reason" ? stageReason(flipStage.stage, { live: true }) : null;
    return reason ? `${stageStatus(true)}\n${reason}` : stageStatus(true);
  }, [liveFlipFailed, liveSwitching, flipStage.stage, flipStage.phase]);
  const hostVisible =
    session !== null && shownUri !== null && (!showLoadingOverlay || heldOnStage) && !ended && (state.type !== "ERROR" || heldOnStage) && (pip === "none" || (!Platform.isTV && pip === "active"));
  // For the Menu handler, which always arrives after the commit that set this.
  useEffect(() => {
    hostVisibleRef.current = hostVisible;
  }, [hostVisible]);
  useEffect(() => {
    setToastPlayerOnScreen(hostVisible);
    return () => setToastPlayerOnScreen(false);
  }, [hostVisible]);

  const hostMode: HostMode = useMemo(() => {
    if (session === null) return "idle";
    if (pip === "detached") return "pip-detached";
    if (pip === "active") return "pip-active";
    if (hostVisible) return "video";
    return state.type === "ERROR" ? "error" : "loading";
  }, [session, pip, state.type, hostVisible]);

  // Publish what the route renders from.
  useEffect(() => {
    publish({
      hostMode,
      sessionVideoId: session?.videoId ?? null,
      playbackState: state,
      showLoadingOverlay,
      liveSwitching,
      hasStream: shownUri !== null,
      activeTextSubtitle,
    });
  }, [publish, hostMode, session, state, showLoadingOverlay, liveSwitching, shownUri, activeTextSubtitle]);

  // Playback owns the link and the JS thread while a session lives, so competing
  // background work stands down. Held through a detached PiP window too.
  useEffect(() => {
    const owner = session?.multiview ? MULTIVIEW_PLAYBACK_OWNER : "video";
    setPlaybackHold(owner, session !== null);
    return () => setPlaybackHold(owner, false);
  }, [session]);

  // tvOS chapter list, gated here rather than inside playerChapters so the rule
  // stays testable off a TV. See that function for what AVKit does with it.
  // Pictures are asked for from the PLAYING edge on: a uri reaching AVKit is fetched at once, and
  // AVKit reads the value while it builds the panel's cells, so a later one is never drawn.
  const playing = state.type === "PLAYING";
  const chapters = useMemo(() => (Platform.isTV ? playerChapters(videoDetails, chapterFrameBaseUrl, playing) : undefined), [videoDetails, chapterFrameBaseUrl, playing]);

  // Phone playback (video AND audio) lives inside AVKit's PRESENTED player, Apple's default
  // full-screen state: every native control works and the stock ✕ is visible from the start
  // (no expand arrow). Presented on onLoad (the native setter no-ops before the AVPlayer
  // exists), skipped if a dismissal already started. onError/onEnd dismiss BEFORE their
  // navigation unmounts <Video> (a live channel only once it fails for good), flagged so the dismissal event they trigger isn't read as a
  // user close; endSession above holds the same line for every other way out. Audio note: the
  // RN poster squircle renders behind the presentation, so presented audio shows AVKit's own
  // audio chrome instead.
  // The held URI is the channel already left: its load, end and failure are not the attempt's.
  const showingHeld = sourceUri === null && shownUri !== null;
  const attemptCallbacks = useMemo(
    () =>
      showingHeld
        ? {
            ...videoCallbacks,
            onLoad: ignore,
            onProgress: ignore,
            onError: ignore,
            onEnd: ignore,
            onBuffer: ignore,
            onPlaybackStateChanged: ignore,
            onBandwidthUpdate: ignore,
            onReadyForDisplay: ignore,
          }
        : {
            ...videoCallbacks,
            // No route attached = a detached window. A live channel reopens through the controller
            // (the <Video> key is constant "live", so nothing remounts); a terminal failure ends it
            // through the liveEnded effect. A VOD error cannot restore a route, so it ends the session.
            onError: (error: OnVideoErrorData) => {
              if (!handlersRef.current && !sessionRef.current?.isLive) {
                logger.warn("Player host: stream error with no route attached, ending the session", { service: "PlayerHost" });
                endSessionRef.current();
                return;
              }
              videoCallbacks.onError(error);
            },
          },
    [showingHeld, videoCallbacks, handlersRef],
  );
  const presentedCallbacks = useMemo(() => {
    if (!PRESENTS_NATIVE_FULLSCREEN) {
      // tvOS draws its Up Next INSIDE AVKit and needs the host on screen for it. Elsewhere
      // nothing slides a presentation away, so the stage parks itself or the route's card is behind black.
      if (Platform.isTV) return attemptCallbacks;
      return {
        ...attemptCallbacks,
        onEnd: () => {
          setEnded(true);
          attemptCallbacks.onEnd();
        },
      };
    }
    return {
      ...attemptCallbacks,
      onFullscreenPlayerDidPresent: () => {
        presentationRef.current = "up";
        // A teardown that arrived while this was still arriving: there is finally
        // something for setFullscreen(false) to act on, so it can run now.
        if (endWhenPresentedRef.current) {
          endWhenPresentedRef.current = false;
          endSession();
        }
      },
      onLoad: (data: OnLoadData) => {
        attemptCallbacks.onLoad(data);
        // Never over a PiP window: this item was swapped inside the player the window shows.
        // An inline session stays in its frame until the viewer asks for full screen.
        // A live channel reopens inside the player already up, where asking again reports no DidPresent.
        const alreadyUp = sessionRef.current?.isLive === true && presentationRef.current === "up";
        if (sessionRef.current && !sessionRef.current.inline && pipRef.current === "none" && !alreadyUp) {
          programmaticDismissRef.current = false;
          presentationRef.current = "pending";
          videoRef.current?.setFullScreen(true);
        }
      },
      onError: (error: OnVideoErrorData) => {
        // A live drop may reopen: only a final failure closes its player.
        if (!sessionRef.current?.isLive) requestDismissal();
        attemptCallbacks.onError(error);
      },
      onEnd: () => {
        setEnded(true);
        requestDismissal();
        attemptCallbacks.onEnd();
      },
    };
  }, [endSession, requestDismissal, attemptCallbacks, videoRef]);

  // Double click toggles the letterbox away, which is what a double click on a video surface
  // means. Held against the item, not as a plain boolean, so the next one opens letterboxed
  // again without an effect to reset it. The click is read natively (MacKeyCommands) and
  // arrives through the session bridge; Mac only, the one host with a pointer.
  const sessionVideoId = session?.videoId ?? null;
  const [fillVideoId, setFillVideoId] = useState<string | null>(null);
  const fills = fillVideoId !== null && fillVideoId === sessionVideoId;
  const toggleVideoFill = useCallback(() => {
    setFillVideoId((current) => (current === sessionVideoId ? null : sessionVideoId));
  }, [sessionVideoId]);

  // Intrinsic video size, needed to place bitmap subtitles: they carry absolute
  // coordinates in the subtitle canvas, and mapping that onto the screen needs the rect the
  // active gravity produces, which is why `fills` travels with it. Captured on both lanes,
  // since presentedCallbacks passes videoCallbacks straight through on tvOS.
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });

  // AVKit's transport controls, and the area it says they will not cover.
  //
  // A bottom-positioned cue lands across the scrubber unless it is lifted while
  // the controls are up, which is what AVKit does with its own captions.
  // `unobscuredBottom` is AVPlayerViewController.unobscuredContentGuide,
  // reported by the patch in the overlay's coordinate space, so the lift uses
  // Apple's geometry instead of a guessed fraction of the screen. tvOS only:
  // it is null everywhere else and the overlay falls back accordingly.
  //
  // The same signal gates the Menu handler below.
  const [controls, setControls] = useState<{ visible: boolean; unobscuredBottom: number | null }>({ visible: false, unobscuredBottom: null });
  const controlsVisibleRef = useRef(false);

  const playerCallbacks = useMemo(
    () => ({
      ...presentedCallbacks,
      onLoad: (data: OnLoadData) => {
        if (data.naturalSize?.width && data.naturalSize?.height) {
          setVideoSize({ width: data.naturalSize.width, height: data.naturalSize.height });
        }
        presentedCallbacks.onLoad(data);
      },
      onControlsVisibilityChange: (event: { isVisible: boolean; unobscuredBottom?: number }) => {
        controlsVisibleRef.current = event.isVisible;
        setControls({ visible: event.isVisible, unobscuredBottom: typeof event.unobscuredBottom === "number" ? event.unobscuredBottom : null });
      },
    }),
    [presentedCallbacks],
  );

  // PiP: tapping AVKit's PiP button auto-dismisses the presentation (AVKit default) and the lib
  // re-embeds the player inline. That dismissal is the hand-off, not a close: it is swallowed while
  // this flag is armed, the flag is CONSUMED (one-shot) so later closes still close, and the route
  // leaves to where playback started while the window plays on. Phone only; tvOS never presents.
  // Read synchronously: the PiP start reaches JS before the dismissal it causes.
  const pipHandoffArmedRef = useRef(false);
  const pipHandoffUntilRef = useRef(0);
  /**
   * The will-event is an ANNOUNCEMENT, not an outcome. AVKit's full-screen transition is
   * interruptible (AVPlayerViewController.h, willBeginFullScreenPresentation), and RNV emits
   * this one unconditionally while guarding only its Did counterpart with context.isCancelled.
   * Acting here is what ended a live session on a drag the viewer never finished, and unmounting
   * <Video> under the presentation that stayed up is the unrecoverable black screen. Log only.
   */
  const handlePresentationWillDismiss = useCallback(() => {}, []);

  /** The dismissal actually happened. Every decision that used to live in the will-event. */
  const handlePresentationDidDismiss = useCallback(() => {
    logger.info("Player host: presentation dismissed", {
      service: "PlayerHost",
      presentation: presentationRef.current,
      programmatic: programmaticDismissRef.current,
      hasSession: sessionRef.current !== null,
    });
    // Both native emitters can deliver this for one dismissal (the setFullscreen completion
    // handler and viewDidDisappear), and a torn-down session leaves it at "none" too.
    if (presentationRef.current === "none") return;
    presentationRef.current = "none";
    // A teardown that asked for this dismissal and has been waiting for it can finish now.
    if (endWhenDismissedRef.current) {
      finishSession();
      return;
    }
    if (!sessionRef.current || programmaticDismissRef.current) return;
    if (Date.now() < pipHandoffUntilRef.current) return; // duplicate event from the hand-off burst
    if (pipHandoffArmedRef.current) {
      pipHandoffUntilRef.current = Date.now() + PIP_HANDOFF_BURST_MS;
      pipHandoffArmedRef.current = false;
      handlersRef.current?.onPipStarted?.();
      return;
    }
    // An inline session goes back to its band when the presented player closes.
    if (sessionRef.current.inline) return;
    // No route listening: the session ends itself, or it would sit behind the curtain with nothing left to dismiss it.
    if (!handlersRef.current) {
      endSession();
      return;
    }
    handlersRef.current.onRequestBack();
  }, [endSession, finishSession, handlersRef]);

  const restoreRearmRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (restoreRearmRef.current) clearTimeout(restoreRearmRef.current);
      if (presentWaitRef.current) clearTimeout(presentWaitRef.current);
      if (dismissWaitRef.current) clearTimeout(dismissWaitRef.current);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    };
  }, []);

  const handlePipStatusChanged = useCallback(
    ({ isActive }: OnPictureInPictureStatusChangedData) => {
      // Must print BEFORE "presentation dismissed" on a PiP hand-off; that ordering is what
      // lets the dismissal handler read the flag synchronously.
      logger.info("Player host: PiP status changed", { service: "PlayerHost", isActive, pip: pipRef.current });
      pipHandoffArmedRef.current = isActive;
      if (isActive) {
        setPip("active");
        setPinnedKey((pinned) => pinned ?? shownUriRef.current);
        // tvOS presents nothing, so the window starting is the moment the route leaves.
        if (Platform.isTV) handlersRef.current?.onPipStarted?.();
        return;
      }
      // The window closed on its own (the viewer pressed its ✕) with no route
      // left to go back to: the session has no surface and no owner.
      if (pipRef.current === "detached") {
        endSession();
        return;
      }
      setPip("none");
      // An inline session's window, started from AVKit's own button: the picture goes back to its band.
      if (sessionRef.current?.inline) return;
      // Phone: a window restored into its reopened route plays in the presented player again.
      if (PRESENTS_NATIVE_FULLSCREEN && sessionRef.current && handlersRef.current && presentationRef.current === "none") {
        programmaticDismissRef.current = false;
        presentationRef.current = "pending";
        videoRef.current?.setFullScreen(true);
      }
    },
    [endSession, setPip, handlersRef, videoRef],
  );

  // PiP "return to app". AVKit parks the transition on a completion handler and
  // stalls until JS answers, so answer as soon as there is a route to restore to.
  const pendingRestoreRef = useRef(false);
  const answerRestore = useCallback(() => {
    videoRef.current?.restoreUserInterfaceForPictureInPictureStopCompleted(true);
    // The lib never resets this prop, so a second cycle would re-send `true` and
    // React would see no change. Put it back once the transition is over.
    if (restoreRearmRef.current) clearTimeout(restoreRearmRef.current);
    restoreRearmRef.current = setTimeout(() => {
      videoRef.current?.restoreUserInterfaceForPictureInPictureStopCompleted(false);
    }, RESTORE_REARM_MS);
  }, [videoRef]);

  const handleRestoreFromPip = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    if (pipRef.current !== "detached") {
      answerRestore();
      return;
    }
    if (pendingRestoreRef.current) return;
    pendingRestoreRef.current = true;
    logger.info("Player host: restoring the popped player for PiP", { service: "PlayerHost" });
    router.push({
      pathname: "/player" as const,
      params: { videoId: current.videoId, videoName: current.videoName ?? "", adopt: "1", ...(current.isLive ? { live: "1" } : {}), ...(current.queueMode ? { queueMode: "true" } : {}) },
    });
  }, [answerRestore]);

  // The one JS Menu handler in the app, and MANDATORY: focus is in AVKit's transport, a child of
  // the root view rather than the navigator, so the press reaches no navigation controller and the
  // system suspends the app instead of popping. Deleting this to satisfy the zero-handlers rule is
  // what proved it (2026-08-14). On while the host owns the screen and through the close after it; with the transport bar up,
  // Menu is AVKit's own close gesture.
  //
  // Nothing NATIVE races this, but the press can still reach here more than once, which is why the
  // pop it triggers is scoped to the route's own navigator (see handleBack in app/player.tsx).
  const menuCaught = hostVisible || closeHold;
  useEffect(() => {
    if (!Platform.isTV || !menuCaught) return;
    TVEventControl.enableTVMenuKey();
    return () => TVEventControl.disableTVMenuKey();
  }, [menuCaught]);

  useEffect(() => {
    if (!closeHold) return;
    const release = () => setCloseHold(false);
    const unsubscribe = onScreenAppeared(release);
    const timer = setTimeout(release, CLOSE_MENU_HOLD_MAX_MS);
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [closeHold, setCloseHold]);

  useTVEventHandler(
    useCallback(
      (event: { eventType: string }) => {
        if (!Platform.isTV || event.eventType !== "menu") return;
        if (closeHoldRef.current) {
          logger.info("Player host: Menu ignored while the player closes", { service: "PlayerHost" });
          return;
        }
        if (!hostVisibleRef.current || controlsVisibleRef.current) return;
        handlersRef.current?.onRequestBack();
      },
      [handlersRef],
    ),
  );

  const beginSession = useCallback(
    (next: HostSession) => {
      logger.info("Player host: starting session", { service: "PlayerHost", videoName: next.videoName, presented: PRESENTS_NATIVE_FULLSCREEN });
      setEnded(false);
      setCloseHold(false);
      setPip("none");
      setPinnedKey(null);
      setLiveInterstitialUp(false);
      pipHandoffArmedRef.current = false;
      programmaticDismissRef.current = false;
      presentationRef.current = "none";
      clearPresentationWait();
      fullscreenWhenLoadedRef.current = false;
      applySession(next);
    },
    [applySession, clearPresentationWait, setPip, setCloseHold],
  );

  // The handover: the next item starts only once the last one is fully gone,
  // which is <Video> unmounted, so its player, engine session and reporter are
  // all torn down rather than racing the new ones.
  useEffect(() => {
    if (!pending || session !== null || sourceUri !== null) return;
    // Deliberate cascade: the teardown has committed, so the next item starts now.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    applyPending(null);
    beginSession(pending);
  }, [pending, session, sourceUri, applyPending, beginSession]);

  const bridge: PlayerHostBridge = useMemo(
    () => ({
      requestSession: (request) => {
        const current = sessionRef.current;
        // Adopt rather than restart when the live session IS what is being
        // asked for: the host's own restore push says so outright, and a route
        // re-requesting the same item under the same deep-link nonce is the
        // same screen asking twice. A new nonce for the same item is a fresh
        // Top Shelf selection and has to restart the stream.
        const adopt = current !== null && (request.adopt === true || (current.videoId === request.videoId && current.sessionKey === request.sessionKey));
        if (adopt) {
          applySession({ ...current, sessionKey: request.sessionKey, videoName: request.videoName ?? current.videoName });
          setEnded(false);
          // A route asking for this session back cancels the teardown the departing one left
          // waiting on the presentation.
          clearPresentationWait();
          // Coming back from a detached window: clear the flag before AVKit
          // reports the stop, or that report reads as "closed with no route".
          setPip("none");
          return;
        }
        // A queue advance under a PiP window swaps the item inside the player the window shows.
        // The outgoing route's release may land first and leave it "detached"; the window is up either way.
        if (current !== null && request.advance === true && !current.isLive && pipRef.current !== "none") {
          logger.info("Player host: advancing inside the PiP window", { service: "PlayerHost", to: request.videoName });
          applyPending(null);
          applySession({
            ...current,
            videoId: request.videoId,
            videoName: request.videoName,
            startPositionTicks: request.startPositionTicks,
            playedAtStart: request.playedAtStart,
            probe: request.probe,
            sessionKey: request.sessionKey,
          });
          setEnded(false);
          clearPresentationWait();
          setPinnedKey((pinned) => pinned ?? shownUriRef.current);
          setPip("active");
          return;
        }
        applyPending({
          videoId: request.videoId,
          videoName: request.videoName,
          startPositionTicks: request.startPositionTicks,
          playedAtStart: request.playedAtStart,
          probe: request.probe,
          sessionKey: request.sessionKey,
          isLive: request.isLive,
          queueMode: request.queueMode,
          inline: request.inline,
          multiview: request.multiview,
        });
        endSession();
      },
      switchLiveChannel: (target) => {
        const current = sessionRef.current;
        if (!current?.isLive || current.videoId === target.videoId) return;
        logger.info("Player host: live channel flip", { service: "PlayerHost", to: target.videoName });
        liveFlipRestartedRef.current = false;
        setLiveSwitching(true);
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
        // A hot target costs nothing to bind, so only a cold one waits for the swipes to settle.
        const hot = isHotChannel(target.videoId);
        setLiveSettling(!hot);
        if (!hot) {
          settleTimerRef.current = setTimeout(
            () => {
              settleTimerRef.current = null;
              setLiveSettling(false);
            },
            !target.picked && channelOnOneConnection(target.videoId) ? ONE_CONNECTION_FLIP_SETTLE_MS : LIVE_FLIP_SETTLE_MS,
          );
        }
        applySession({ ...current, videoId: target.videoId, videoName: target.videoName ?? current.videoName, startPositionTicks: undefined, playedAtStart: undefined });
      },
      releaseRoute: (owner) => {
        const queued = pendingRef.current;
        if (queued && queued.videoId === owner.videoId && queued.sessionKey === owner.sessionKey) applyPending(null);
        const current = sessionRef.current;
        // A screen releasing an item this host has already moved on from is the
        // outgoing half of a queue advance, whose replace remounts the route and
        // overlaps the two screens. Its teardown is not ours to run.
        if (!current || current.videoId !== owner.videoId || current.sessionKey !== owner.sessionKey) return;
        // The whole point of this host: a live PiP window outlives the route that
        // started it, and the app stays browsable around it.
        leaveRoute();
      },
      stopSession: () => {
        applyPending(null);
        // A detached window has no route to leave; ending it is the teardown its own ✕ takes.
        if (pipRef.current === "detached") {
          endSession();
          return;
        }
        leaveRoute();
      },
      signalRoutePresented: () => {
        if (!pendingRestoreRef.current) return;
        pendingRestoreRef.current = false;
        answerRestore();
      },
      setTvConfig,
      // Both callers are the route leaving and the route's error state, and neither of
      // them paused anything a PiP window is playing.
      pause: () => {
        if (pipRef.current !== "none") return;
        pause();
      },
      retry,
      reloadSubtitles: reloadAtPlayhead,
      applySubtitleTimeOffset,
      alignSubtitleTiming,
      seekBy,
      togglePlay,
      toggleVideoFill,
      setInlineFrame,
      setInlineOverlay,
      setInlineMuted,
      presentFullscreen: () => {
        if (!PRESENTS_NATIVE_FULLSCREEN || !sessionRef.current?.inline || presentationRef.current !== "none" || pipRef.current !== "none") return;
        // Still opening: the presented player comes up once the item shows.
        if (!hostVisibleRef.current) {
          fullscreenWhenLoadedRef.current = true;
          return;
        }
        programmaticDismissRef.current = false;
        presentationRef.current = "pending";
        videoRef.current?.setFullScreen(true);
      },
      dismissFullscreen: () => {
        if (!sessionRef.current?.inline || presentationRef.current !== "up") return false;
        requestDismissal();
        return true;
      },
    }),
    [
      alignSubtitleTiming,
      answerRestore,
      applyPending,
      applySession,
      applySubtitleTimeOffset,
      clearPresentationWait,
      endSession,
      leaveRoute,
      pause,
      reloadAtPlayhead,
      requestDismissal,
      retry,
      seekBy,
      setPip,
      togglePlay,
      toggleVideoFill,
      videoRef,
    ],
  );

  useEffect(() => {
    registerHost(bridge);
    return () => registerHost(null);
  }, [registerHost, bridge]);

  // Where the player waits out loading. tvOS parks at 1x1 (see the style), every
  // other platform parks at the stage's size, because that size is what AVKit
  // hands the video pipeline as its output geometry.
  const parked = Platform.isTV ? styles.offstage : styles.parked;
  // Inline, the stage is the pinned band's frame once the channel shows. While it opens, through a flip, and with no
  // frame it parks, still playing: the band's card shows the channel's own clip meanwhile.
  const inline = session?.inline === true;
  const onStage = hostVisible && !inline;
  const inlineShown = inline && inlineFrame !== null && pip === "none" && !liveSwitching && hostVisible;
  const inlineStage = inlineShown && inlineFrame ? [styles.inlineStage, { left: inlineFrame.x, top: inlineFrame.y, width: inlineFrame.width, height: inlineFrame.height }] : null;
  const stageStyle = onStage ? styles.stage : (inlineStage ?? parked);

  // Full screen asked for while the inline channel opened: the presented player comes up once it shows.
  useEffect(() => {
    if (!hostVisible || !inline || !fullscreenWhenLoadedRef.current) return;
    fullscreenWhenLoadedRef.current = false;
    if (pipRef.current !== "none" || presentationRef.current !== "none") return;
    programmaticDismissRef.current = false;
    presentationRef.current = "pending";
    videoRef.current?.setFullScreen(true);
  }, [hostVisible, inline, videoRef]);

  return (
    <DismissPan onDismiss={handleDismissGesture} style={stageStyle} pointerEvents={onStage ? "auto" : inlineShown && inlineOverlay ? "box-none" : "none"} enabled={!inline}>
      {session !== null && shownSource && (
        <Video
          // Remount on every stream change (direct play to transcoding), except a live channel,
          // whose flips replace the item inside the one player, and a player a PiP window has shown.
          key={session.isLive ? "live" : (pinnedKey ?? shownSource.uri)}
          ref={videoRef}
          source={shownSource}
          style={styles.video}
          // Inline, without controls, this reaches only the inline layer (RCTVideo.setResizeMode); the presented player keeps its whole picture.
          resizeMode={fills || inline ? "cover" : "contain"}
          // Inline, the picture alone: AVKit's controls do not shrink to the band, so a tap on it opens the presented player.
          controls={!inline}
          muted={inline && inlineMuted}
          paused={paused}
          // Both float props stay set: 0 is AVFoundation's "no cap" and "own threshold". Clearing a scalar
          // prop makes React restore a default RNV never exposes a getter for, an uninitialised float.
          maxBitRate={maxBitRate ?? 0}
          preferredForwardBufferDuration={forwardBufferSeconds ?? 0}
          // A loaded live item starts at once (RNV's playImmediately); playing, AVPlayer's own stall handling is back.
          automaticallyWaitsToMinimizeStalling={!(session.isLive && state.type === "READY")}
          // The viewer's remembered subtitle choice, applied at item start.
          // Unset is {type: "system"}, which is the automatic path the lib
          // already takes, so a fresh install is unchanged.
          selectedTextTrack={selectedTextTrack}
          // Only set when the viewer chose a track and a rebuild has to restore it.
          selectedAudioTrack={selectedAudioTrack}
          allowsExternalPlayback={true}
          // RNV hard-disables AVKit's own now-playing publishing (updatesNowPlayingInfoCenter
          // = false); this prop is what turns on the lib's replacement publisher, which feeds
          // the AirPlay route sheet / lock screen card from source.metadata (title + poster).
          // Not on TV: it registers global MPRemoteCommandCenter targets that would compete
          // with the Siri remote's tuned seek/pause handling.
          showNotificationControls={!Platform.isTV}
          playWhenInactive={true} // Keep playing through the resign-active window so PiP entry doesn't find a paused player
          // tvOS native Up Next / skip pills, computed by the route from the queue
          // and this item's media segments.
          contentProposal={tvConfig.contentProposal}
          onContentProposalAccepted={() => handlersRef.current?.onContentProposalAccepted()}
          onContentProposalRejected={() => handlersRef.current?.onContentProposalRejected()}
          contextualActions={tvConfig.contextualActions}
          infoPanelItems={tvConfig.infoPanelItems}
          infoPanelTitle={tvConfig.infoPanelTitle}
          // tvOS Chapters tab in the same info panel, from this item's markers.
          chapters={chapters}
          onInfoPanelItemSelected={(event) => handlersRef.current?.onInfoPanelItemSelected(event)}
          // tvOS transport bar: the route's custom buttons (the favorite heart).
          transportBarButtons={tvConfig.transportBarButtons}
          onTransportBarButtonSelected={(event) => handlersRef.current?.onTransportBarButtonSelected(event)}
          // tvOS live channel flipping: AVKit's own swipe and interstitial, gated on a live session.
          liveChannelFlip={session.isLive ? tvConfig.liveChannelFlip : undefined}
          liveChannelStage={session.isLive ? liveChannelStage : undefined}
          liveChannelFailed={session.isLive ? liveFlipFailed : undefined}
          onSkipToNextChannel={() => {
            setLiveInterstitialUp(true);
            handlersRef.current?.onSkipChannel(1);
          }}
          onSkipToPreviousChannel={() => {
            setLiveInterstitialUp(true);
            handlersRef.current?.onSkipChannel(-1);
          }}
          // Menu on the interstitial leaves the player paused under it, so it leaves the player.
          onChannelSkipAbandoned={() => {
            setLiveInterstitialUp(false);
            handlersRef.current?.onRequestBack();
          }}
          // The presented player coming down: ✕, swipe-down, a PiP hand-off, or our own
          // onEnd/onError dismissals; the DID handler closes only for the first two. Will is
          // observed and never acted on; it fires for transitions that get cancelled.
          onFullscreenPlayerWillDismiss={handlePresentationWillDismiss}
          onFullscreenPlayerDidDismiss={handlePresentationDidDismiss}
          onPictureInPictureStatusChanged={handlePipStatusChanged}
          onRestoreUserInterfaceForPictureInPictureStop={handleRestoreFromPip}
          {...playerCallbacks}>
          {/* A child of <Video> is inserted into AVKit's contentOverlayView
              (RCTVideo.insertReactSubview). Apple documents that layer as
              holding "custom views between the video content and the controls",
              but a bitmap has been photographed drawing across the transport
              bar on tvOS 26, so the actual z-order is not settled. Either way
              the cues are kept inside unobscuredContentGuide while the controls
              are up, which is the supported way to stay clear of them.
              Bitmap subtitles are the one thing we draw here; the native chrome
              stays the product. Renders nothing unless an image track is
              selected. */}
          <ImageSubtitleOverlay
            sessionUrl={imageSubtitleSessionUrl}
            streamIndex={activeImageSubtitleStream}
            currentTimeRef={currentTimeRef}
            videoWidth={videoSize.width}
            videoHeight={videoSize.height}
            fills={fills}
            controlsVisible={controls.visible}
            unobscuredBottom={controls.unobscuredBottom}
          />
        </Video>
      )}

      {/* Phone: the inline player (the one the lib re-embeds after every dismissal) is never shown; the presented player is the only picture. An inline session is the exception. */}
      {PRESENTS_NATIVE_FULLSCREEN && session !== null && !inline && <View style={styles.closingCurtain} pointerEvents="none" testID="player-curtain" />}
      {inlineShown ? inlineOverlay : null}
    </DismissPan>
  );
}

const styles = StyleSheet.create({
  stage: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: COLORS.MEDIA_BACKGROUND,
  },
  // Parked, never unmounted: the AVPlayer has to keep running for PiP and for a
  // stream that is still resolving, and neither needs a visible view. Off screen
  // rather than zero-sized or hidden, so it cannot occlude tvOS focus. tvOS only,
  // where the inline player's size is the stage's size anyway.
  offstage: {
    position: "absolute",
    left: -10000,
    top: -10000,
    width: 1,
    height: 1,
  },
  // The same park, keeping the stage's size. A 1x1 player view is reported to
  // CoreMedia as a 1x1 video output, which caps decode resolution and, on macOS,
  // left the picture black while the chrome drew fine. Moved by transform, so the
  // size never changes and the flip to the stage costs no relayout.
  parked: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    transform: [{ translateX: -10000 }],
    backgroundColor: COLORS.MEDIA_BACKGROUND,
  },
  // No fill: the card and its tuning mark show through until the first frame.
  inlineStage: {
    position: "absolute",
    overflow: "hidden",
  },
  video: {
    flex: 1,
    width: "100%",
    height: "100%",
  },
  closingCurtain: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: COLORS.MEDIA_BACKGROUND,
  },
});
