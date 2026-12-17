import { AmbientBackground } from "@/components/ambient-background";
import { GuideCanvas } from "@/components/live-tv/guide-canvas";
import { GuideCornerActions, HUD_ACTION_ICON, HudAction, MULTIVIEW_SYMBOL, RECORDINGS_SYMBOL } from "@/components/live-tv/guide-corner-actions";
import { GuideHud } from "@/components/live-tv/guide-hud";
import { SfSymbolIcon } from "@/components/sf-symbol-icon";
import { gridEdgePadding, LIBRARY_ROOT_TITLE } from "@/constants/app";
import { WhoIsWatchingScreen } from "@/components/settings/WhoIsWatchingScreen";
import { COLORS } from "@/constants/colors";
import { useAuth } from "@/contexts/AuthContext";
import { useAuthSession } from "@/hooks/useAuthSession";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useChannelFavoritesSync } from "@/hooks/useChannelFavoritesSync";
import { invalidateGuideReads, useGuide } from "@/hooks/useGuide";
import { useLivePreview } from "@/hooks/useLivePreview";
import { useLiveTvPreferences } from "@/hooks/useLiveTvPreferences";
import { useIsRecording } from "@/hooks/useRecordingStatus";
import { refreshExternalGuide } from "@/services/externalGuide";
import { recenterLiveRing, releaseLiveRing } from "@/services/liveRing";
import { t } from "@/services/i18n";
import { invalidateLiveTvSearchIndex, warmLiveTvSearch } from "@/services/jellyfinApi";
import { dismissToast, showToast } from "@/services/toast";
import type { JellyfinItem, JellyfinProgram } from "@/types/jellyfin";
import { guideMetrics, guideRefreshOutcome } from "@/utils/guide";
import { programInfoParams } from "@/utils/programInfo";
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useRouter, type NativeStackNavigationOptions } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, findNodeHandle, Platform, StyleSheet, TVFocusGuideView, View, type ViewInstance } from "react-native";
import { SafeAreaListener, useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";

const IS_TV = Platform.isTV;
const IS_PAD = !IS_TV && Platform.OS === "ios" && Platform.isPad;
const COLUMN_WIDTH = guideMetrics(IS_TV).channelColumnWidth;
// Phone: the guide refresh cell pinned before the groups, a 44pt touch target.
const PHONE_REFRESH_CELL_WIDTH = 44;
/** TV: the strip over the guide's top edge that carries Down from the tab bar to Channels. */
const TAB_BAR_GUIDE_HEIGHT = 1;

/**
 * The Live TV screen: the guide, whose channel column tunes on select (pinned at the guide's top off TV), with Recordings and
 * Schedule one press away. The livetv tab's root on TV; a pushed root-stack route on phone.
 * Signed out, the tab keeps its trigger (static-trigger rule) and shows the connect widget.
 */
export default function LiveTvRoute() {
  const { isConnected, isReady } = useAuth();
  // A refresh remounts the screen: first channel, the current half hour, every listing loaded again.
  const [refreshes, setRefreshes] = useState(0);
  const refreshGuide = useCallback(() => {
    refreshExternalGuide();
    invalidateGuideReads();
    // Search reads the server's listings again too, so a refreshed guide answers in search at once.
    invalidateLiveTvSearchIndex();
    setRefreshes((count) => count + 1);
    showToast({ id: "guide-refresh", title: t("liveTv.guideDownloading"), progress: true });
  }, []);
  if (!isReady) return null;
  if (!isConnected) return <WhoIsWatchingScreen title={t("liveTv.title")} />;
  return <LiveTvScreen key={refreshes} refreshed={refreshes > 0} onRefresh={refreshGuide} />;
}

interface LiveTvScreenProps {
  /** Mounted by a refresh press: the first load announces its outcome. */
  refreshed: boolean;
  onRefresh: () => void;
}

function LiveTvScreen({ refreshed, onRefresh: refreshGuide }: LiveTvScreenProps) {
  const router = useRouter();
  const { accent } = useCardPalette();
  const contextInsets = useSafeAreaInsets();
  // TV: the tab's SafeAreaProvider first renders with the window's insets, then the tab bar's;
  // the body waits for this view's own native measurement so it never lays out twice.
  const [measuredInsets, setMeasuredInsets] = useState<EdgeInsets | null>(null);
  const handleInsets = useCallback(({ insets: next }: { insets: EdgeInsets }) => IS_TV && setMeasuredInsets(next), []);
  const insets = IS_TV ? measuredInsets : contextInsets;
  const headerHeight = useHeaderHeight();
  const params = useLocalSearchParams<{ name?: string; opened?: string }>();
  const [topFocusHandle, setTopFocusHandle] = useState<number | undefined>(undefined);
  const channelsNodeRef = useRef<ViewInstance | null>(null);
  const handleFirstActionRef = useCallback((node: ViewInstance | null) => {
    if (!IS_TV) return;
    channelsNodeRef.current = node;
    const handle = node ? findNodeHandle(node) : null;
    setTopFocusHandle(handle ?? undefined);
  }, []);
  // TV: Channels claims focus as the screen opens; the claim retires once focus is inside (home-shelves latch).
  const [focusClaimed, setFocusClaimed] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const handleFocusEnter = useCallback(() => {
    setFocusInside(true);
    setFocusClaimed(true);
  }, []);
  const handleFocusLeave = useCallback(() => setFocusInside(false), []);
  // Each press of the Home tab's Live TV card stamps `opened`, and lands on Channels again.
  useEffect(() => {
    if (!IS_TV || !params.opened) return;
    (channelsNodeRef.current as unknown as { requestTVFocus?: () => void } | null)?.requestTVFocus?.();
  }, [params.opened]);

  const guide = useGuide();
  // Opens the guide sources at mount, so airing lines elsewhere and the first search never pay the parse.
  useEffect(() => {
    void warmLiveTvSearch();
  }, []);
  useChannelFavoritesSync();
  // Another sign-in remounts the canvas cold: no scroll, focus or strip carries over from the last server.
  const session = useAuthSession();
  const preferences = useLiveTvPreferences();
  // The Channels pill wears the filled filter symbol while a filter holds the channels.
  const filtered = preferences.filter !== "all";
  const recording = useIsRecording();
  const [stripHandle, setStripHandle] = useState<number | undefined>(undefined);
  // Only a refresh press announces its outcome: opens serve the cached reads and stay silent,
  // as do later loads (day picks, paging, window growth).
  const isFocused = useIsFocused();
  const refreshToastArmed = useRef(refreshed);
  const guideWorking = guide.isLoading || guide.isUpdating;
  const guideFailed = !!guide.error;
  const hasListings = guide.rows.some((row) => row.programs.length > 0);
  useEffect(() => {
    if (guideWorking) return;
    if (!refreshToastArmed.current) return;
    refreshToastArmed.current = false;
    if (!isFocused) {
      // A refresh left behind: resolve its progress toast quietly instead of announcing over another screen.
      dismissToast("guide-refresh");
      return;
    }
    const outcome = guideRefreshOutcome(guideFailed, hasListings);
    showToast({ id: "guide-refresh", title: t(outcome.title), kind: outcome.kind });
  }, [guideWorking, guideFailed, hasListings, isFocused]);

  // A pushed screen (multiview, player, info) takes focus; leaving this one re-arms the claim, so the return lands on Channels.
  useFocusEffect(useCallback(() => () => setFocusClaimed(false), []));

  // Phone, iPad and Mac pin the channel at the top of the guide, playing with sound; TV opens the player.
  const pinned = useLivePreview();
  const { pin: pinChannel, fullscreen: pinnedFullscreen } = pinned;
  // The pinned channel's guide neighbours are kept cutting in the engine, so a tap on one plays at once.
  const pinnedId = pinned.channel?.Id ?? null;
  const pinnedPlaying = pinnedId !== null && !pinned.opening;
  const guideChannels = useMemo(() => guide.rows.map((row) => row.channel), [guide.rows]);
  useEffect(() => {
    if (IS_TV || !pinnedId || guideChannels.length === 0) return;
    recenterLiveRing(guideChannels, pinnedId, pinnedPlaying);
  }, [guideChannels, pinnedId, pinnedPlaying]);
  useEffect(() => {
    if (IS_TV || !pinnedId) return;
    return () => {
      void releaseLiveRing();
    };
  }, [pinnedId]);
  const openChannelPlayer = useCallback(
    (channel: JellyfinItem) => {
      if (pinnedFullscreen(channel.Id)) return;
      router.push({ pathname: "/player", params: { videoId: channel.Id, videoName: channel.Name, live: "1" } });
    },
    [router, pinnedFullscreen],
  );
  const tune = useCallback(
    (channel: JellyfinItem) => {
      if (IS_TV) openChannelPlayer(channel);
      else pinChannel(channel);
    },
    [openChannelPlayer, pinChannel],
  );
  const openProgram = useCallback(
    (program: JellyfinProgram, channel: JellyfinItem) => {
      router.push({ pathname: "/video-info", params: programInfoParams(program, channel) });
    },
    [router],
  );
  // The guide's clock through a ref: a press handler rebuilt each minute re-renders every cell.
  const nowRef = useRef(guide.nowMs);
  useEffect(() => {
    nowRef.current = guide.nowMs;
  }, [guide.nowMs]);
  const handleProgramPress = useCallback(
    (program: JellyfinProgram, channel: JellyfinItem) => {
      const startMs = Date.parse(program.StartDate ?? "");
      const endMs = Date.parse(program.EndDate ?? "");
      // A programme on now opens its channel's player, the pinned one's without reopening it; only the channel column pins.
      if (startMs <= nowRef.current && nowRef.current < endMs) openChannelPlayer(channel);
      else openProgram(program, channel);
    },
    [openChannelPlayer, openProgram],
  );
  const handleChannelPress = tune;
  const openChannel = useCallback((channel: JellyfinItem) => router.push({ pathname: "/video-info", params: { videoId: channel.Id, name: channel.Name } }), [router]);
  const openRecordings = useCallback(() => router.push("/recordings"), [router]);
  const openChannels = useCallback(() => router.push("/channels"), [router]);
  // Multiview opens on the pinned channel when one plays, as a channel's info panel opens it; else on the stored spots.
  const canMultiview = guide.rows.length >= 2;
  const pinnedName = pinned.channel?.Name ?? "";
  const openMultiview = useCallback(() => router.push(pinnedId ? { pathname: "/multiview", params: { channelId: pinnedId, channelName: pinnedName } } : "/multiview"), [router, pinnedId, pinnedName]);

  // TV frames the column half a grid edge in; phone runs it flush to the screen edge.
  const edgeLeft = IS_TV ? gridEdgePadding(insets?.left ?? 0, IS_TV) / 2 : (insets?.left ?? 0);
  // Phone: the transparent native header floats over the content, so the body starts under it.
  const topClearance = IS_TV ? 10 + (insets?.top ?? 0) - TAB_BAR_GUIDE_HEIGHT : headerHeight + (IS_PAD ? 20 : 8);
  // Phone: Channels, Multiview and Recordings are native bar items; TV draws them as the corner's cells.
  const screenOptions = useMemo<NativeStackNavigationOptions>(
    () =>
      IS_TV
        ? {}
        : {
            title: params.name ?? t("liveTv.title"),
            headerBackTitle: LIBRARY_ROOT_TITLE,
            unstable_headerRightItems: () => [
              {
                type: "button",
                label: t("liveTv.channels"),
                icon: { type: "sfSymbol", name: "square.grid.2x2" },
                tintColor: accent,
                onPress: openChannels,
              },
              ...(canMultiview
                ? [{ type: "button" as const, label: t("liveTv.multiview"), icon: { type: "sfSymbol" as const, name: MULTIVIEW_SYMBOL }, tintColor: accent, onPress: openMultiview }]
                : []),
              // Red while a recording runs: the Recordings screen behind it is where it stops.
              {
                type: "button",
                label: t("liveTv.recordings"),
                icon: { type: "sfSymbol", name: RECORDINGS_SYMBOL },
                tintColor: recording ? COLORS.DESTRUCTIVE : accent,
                onPress: openRecordings,
              },
            ],
          },
    [params.name, openRecordings, openChannels, canMultiview, openMultiview, recording, accent],
  );
  // Built apart from the canvas so the compiler keys it on the band's own inputs, not every guide render.
  const hudRow = (
    <GuideHud
      cornerWidth={IS_TV ? COLUMN_WIDTH : PHONE_REFRESH_CELL_WIDTH}
      cornerActions={
        IS_TV ? (
          <GuideCornerActions
            filtered={filtered}
            onChannels={openChannels}
            onMultiview={canMultiview ? openMultiview : undefined}
            onRecordings={openRecordings}
            onRefreshGuide={refreshGuide}
            refreshing={guide.isUpdating}
            recording={recording}
            onFirstRef={handleFirstActionRef}
            claimFocus={isFocused && !focusClaimed}
          />
        ) : (
          <HudAction
            label={t("liveTv.guideRefresh")}
            onPress={refreshGuide}
            disabled={guide.isUpdating}
            icon={guide.isUpdating ? <ActivityIndicator size="small" color={accent} /> : <SfSymbolIcon name="arrow.clockwise" size={HUD_ACTION_ICON} color={accent} weight="bold" />}
          />
        )
      }
      onSelectedHandle={setStripHandle}
    />
  );

  return (
    <>
      <Stack.Screen options={screenOptions} />
      <SafeAreaListener style={styles.container} onChange={handleInsets}>
        <AmbientBackground />
        {insets && (
          <TVFocusGuideView
            style={[styles.body, { paddingLeft: edgeLeft, paddingTop: topClearance }]}
            onFocusEnter={IS_TV ? handleFocusEnter : undefined}
            onFocusLeave={IS_TV ? handleFocusLeave : undefined}>
            {/* Mounted only while focus is outside the screen, so Up from the guide still reaches the tab bar. */}
            {IS_TV ? (
              <View style={styles.tabBarGuideSlot}>{!focusInside && topFocusHandle !== undefined ? <TVFocusGuideView style={styles.tabBarGuide} destinations={[topFocusHandle]} /> : null}</View>
            ) : null}
            <GuideCanvas
              key={session}
              guide={guide}
              filter={preferences.filter}
              topFocusHandle={stripHandle ?? topFocusHandle}
              hudRow={hudRow}
              onProgramPress={handleProgramPress}
              onProgramLongPress={openProgram}
              onChannelPress={handleChannelPress}
              onChannelLongPress={openChannel}
              pinned={IS_TV ? undefined : pinned}
            />
          </TVFocusGuideView>
        )}
      </SafeAreaListener>
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  body: {
    flex: 1,
  },
  tabBarGuideSlot: {
    height: TAB_BAR_GUIDE_HEIGHT,
  },
  tabBarGuide: {
    flex: 1,
  },
});
