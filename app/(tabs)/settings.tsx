import { AmbientBackground } from "@/components/ambient-background";
import { BrandCorners } from "@/components/brand-corners";
import { localeScreen } from "@/components/locale-boundary";
import { LoadingRow } from "@/components/loading-row";
import { AboutSection } from "@/components/settings/AboutSection";
import { ConnectedSection } from "@/components/settings/ConnectedSection";
import { DiagnosticsSection } from "@/components/settings/DiagnosticsSection";
import { LinkSpeedHeading, linkRateOutcome, type LinkRateOutcome } from "@/components/settings/LinkSpeedHeading";
import { ListRow } from "@/components/settings/ListRow";
import { SERVER_GLYPH } from "@/components/settings/ServerRow";
import { settingsStyles as styles, sideInsets } from "@/components/settings/styles";
import { transcodingRowSubtitle } from "@/components/settings/transcodingCopy";
import { PlaybackSection } from "@/components/settings/PlaybackSection";
import { UiSection } from "@/components/settings/UiSection";
import { WhoIsWatchingScreen } from "@/components/settings/WhoIsWatchingScreen";
import { useTranscodePermissions } from "@/hooks/useTranscodePermissions";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { downloadManager } from "@/services/downloads/manager";
import { measureIfIdle, remeasureBitrate, rememberedBitrateStatus } from "@/services/jellyfin/bitrateTest";
import { isPlaybackHeld } from "@/services/playbackHold";
import { refreshTranscodePermissions } from "@/services/jellyfin/transcodePermissions";
import { DEMO_USERNAME, getStoredUserName, getUserImageUrl, isAuthenticated, isDemoMode, subscribeAuthChange } from "@/services/jellyfinApi";
import { refreshAccess, subscribe as subscribeSyncPlay, SyncPlaySnapshot } from "@/services/syncPlayManager";
import { logger } from "@/utils/logger";
import { unwindToLibrary } from "@/utils/rootRoutes";
import { connectedLine } from "@/utils/syncPlayCopy";
import { pokeInbox } from "@/services/diagnosticsInbox";
import { subscribeNetworkPath } from "@/services/localNetworkIdentity";
import { miniPlayerPadding, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";
import { useFocusEffect, useRouter } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { t } from "@/services/i18n";

const STORAGE_KEYS = {
  SERVER_URL: "jellyfin_server_url",
  API_KEY: "jellyfin_api_key",
  USER_ID: "jellyfin_user_id",
  SERVER_ID: "jellyfin_server_id",
};

type ScreenState = "LOADING" | "NOT_CONNECTED" | "CONNECTED";

export default localeScreen(SettingsScreen);

function SettingsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [screenState, setScreenState] = useState<ScreenState>("LOADING");
  const [connectedServerUrl, setConnectedServerUrl] = useState("");
  const [connectedUserName, setConnectedUserName] = useState("");
  const [connectedUserId, setConnectedUserId] = useState("");
  const [connectedServerId, setConnectedServerId] = useState<string | null>(null);
  const { serverTranscoding } = useUiPreferences();
  const permissions = useTranscodePermissions();
  const [measuredBps, setMeasuredBps] = useState<number | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [measureOutcome, setMeasureOutcome] = useState<LinkRateOutcome | null>(null);
  const [streamingHeadingFocused, setStreamingHeadingFocused] = useState(false);
  const probeRevision = useRef(0);

  const loadCurrentState = async (): Promise<ScreenState> => {
    try {
      const [savedUrl, savedKey, savedUserId, savedUserName, demoActive, savedServerId] = await Promise.all([
        SecureStore.getItemAsync(STORAGE_KEYS.SERVER_URL),
        SecureStore.getItemAsync(STORAGE_KEYS.API_KEY),
        SecureStore.getItemAsync(STORAGE_KEYS.USER_ID),
        getStoredUserName(),
        isDemoMode(),
        SecureStore.getItemAsync(STORAGE_KEYS.SERVER_ID),
      ]);

      // A stored session shows the connected card + Switch Server (and the streaming rows).
      // This only reads saved creds, it never pings the server, preserving the
      // no-auto-connect behavior.
      if (savedUrl && savedKey && savedUserId) {
        setConnectedServerUrl(savedUrl || "");
        setConnectedUserId(savedUserId);
        setConnectedServerId(savedServerId);
        // Demo sessions store no username (demo.ts writes only url/key/userId),
        // but the login itself is AuthenticateByName with the fixed
        // DEMO_USERNAME account, so the flag maps to that name.
        setConnectedUserName(demoActive ? DEMO_USERNAME : savedUserName || "");
        setScreenState("CONNECTED");
        return "CONNECTED";
      }
      setScreenState("NOT_CONNECTED");
      return "NOT_CONNECTED";
    } catch (error) {
      logger.error("Error loading settings state", error);
      setScreenState("NOT_CONNECTED");
      return "NOT_CONNECTED";
    }
  };

  const [syncPlay, setSyncPlay] = useState<SyncPlaySnapshot | null>(null);

  useEffect(() => subscribeSyncPlay(setSyncPlay), []);
  const miniPlayerInset = useMiniPlayerInset();
  const [offline, setOffline] = useState(false);
  useEffect(() => subscribeNetworkPath((available) => setOffline(!available)), []);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      probeRevision.current++;
      setMeasuring(false);
      setMeasureOutcome(null);
      void (async () => {
        const state = await loadCurrentState();
        if (cancelled || state !== "CONNECTED") return;
        void refreshAccess();
        void refreshTranscodePermissions();
        const status = await rememberedBitrateStatus();
        if (cancelled) return;
        setMeasuredBps(status?.bps ?? null);
        if (status?.fresh) return;
        // No probe beside a download or playback: it reads the leftover share. With no
        // figure to show, the heading says why instead of sitting on "Not measured".
        if (linkRateOutcome(status?.bps ?? null, isPlaybackHeld(), downloadManager.getState().activeCount) === "linkBusy") {
          if (status == null) setMeasureOutcome("linkBusy");
          return;
        }
        setMeasuring(true);
        const bps = await measureIfIdle();
        if (cancelled) return;
        if (bps != null) setMeasuredBps(bps);
        setMeasuring(false);
      })();
      return () => {
        cancelled = true;
        probeRevision.current++;
        Keyboard.dismiss();
      };
    }, []),
  );

  const handleRemeasure = useCallback(async () => {
    if (measuring) return;
    setMeasureOutcome(null);
    // A busy link is named without probing: a reading taken beside a download
    // or playback is the leftover share, and it would be remembered as the link.
    if (linkRateOutcome(measuredBps, isPlaybackHeld(), downloadManager.getState().activeCount) === "linkBusy") {
      setMeasureOutcome("linkBusy");
      return;
    }
    const revision = probeRevision.current;
    setMeasuring(true);
    const bps = await remeasureBitrate();
    if (revision !== probeRevision.current) return;
    if (bps != null) setMeasuredBps(bps);
    setMeasureOutcome(linkRateOutcome(bps, false, 0));
    setMeasuring(false);
  }, [measuring, measuredBps]);

  // The About rows live on this tab: a look at it, or a scroll on it, is when a session an Apple
  // TV sent should be found. The inbox folds bursts into one read and does nothing on tvOS.
  useFocusEffect(
    useCallback(() => {
      void pokeInbox();
    }, []),
  );
  const pokeOnScroll = useCallback(() => void pokeInbox(), []);
  useEffect(
    () =>
      subscribeAuthChange(() => {
        // Sign-out fires from the pushed server list with this screen behind it: isAuthenticated
        // is synchronous, so the swap lands before the pop uncovers the connected card.
        if (!isAuthenticated()) setScreenState("NOT_CONNECTED");
        void loadCurrentState();
      }),
    [],
  );

  // After a login from this screen, flip to the connected card, then drop the user on the root
  // view of the Library tab. The flow has already refreshed the library and cleared the folder
  // cache; awaiting the reload first lets the auth-change remounts settle before the pop runs,
  // otherwise it races the remount and the user is left on Settings.
  const handleConnected = async () => {
    await loadCurrentState();
    unwindToLibrary(router);
  };

  // Switching (and signing out) happens on the pushed server list, a real route so
  // Menu/back walks home for free. Focus reload picks up whatever happened there.
  const handleSwitchServer = () => {
    router.push("/connect/servers");
  };

  if (screenState === "NOT_CONNECTED") {
    return (
      <WhoIsWatchingScreen title={t("tab.settings")} onConnected={handleConnected}>
        <UiSection signedIn={false} />
        <PlaybackSection signedIn={false} />
      </WhoIsWatchingScreen>
    );
  }

  if (screenState === "LOADING") {
    return (
      <View style={styles.screenContainer}>
        <AmbientBackground />
        <View style={[screenStyles.loadingContainer, sideInsets(insets)]}>
          <LoadingRow label={t("settings.loading")} />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.screenContainer}>
      {/* Everything from here to the ScrollView is decoration, and the order is
          load-bearing rather than cosmetic: siblings paint in order, so all of it
          sits BEHIND the rows. On tvOS a view drawn above a focusable occludes it and
          the focus engine refuses to enter; pointerEvents cannot opt out of that.
          app/filters.tsx renders the same ghost title early for the same reason. The
          corners are also clear of the centred content column (1000pt wide, so
          x 460-1460 on a 1920 screen), so their frames never intersect a row. */}
      <AmbientBackground />
      <BrandCorners />

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={[styles.scrollContent, sideInsets(insets), { paddingBottom: miniPlayerPadding(styles.scrollContent.paddingBottom, miniPlayerInset) }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentInsetAdjustmentBehavior="automatic"
        onScrollEndDrag={pokeOnScroll}
        onMomentumScrollEnd={pokeOnScroll}
        focusable={false}>
        <View style={styles.contentContainer}>
          {/* Phone: same 28pt title header the Search tab uses, flush with the content line.
              TV has no screen titles (the top tab bar names the screen). */}
          {!Platform.isTV && <Text style={styles.screenTitle}>{t("tab.settings")}</Text>}

          <View style={[styles.sectionHeader, !Platform.isTV && styles.sectionHeaderFirst, !Platform.isTV && screenStyles.serverHeader]}>
            <Text style={styles.sectionHeaderText}>{t("settings.jellyfinServer")}</Text>
          </View>

          <ConnectedSection
            serverUrl={connectedServerUrl}
            userName={connectedUserName}
            userImageUri={connectedUserId ? getUserImageUrl(connectedServerUrl, connectedUserId) : undefined}
            serverId={connectedServerId}
            onSwitchServer={handleSwitchServer}>
            {/* Shown unless the server has said no. Gating on a resolved access instead
                mounted the row after /Users/Me came back, which re-rounded the card under
                the reader on every cold open. */}
            {syncPlay?.access !== "None" ? (
              <ListRow
                icon="people"
                title={t("settings.syncplay")}
                unread={!!syncPlay?.group}
                subtitle={syncPlay?.group ? connectedLine(syncPlay.group.participants, syncPlay.group.state) : t("settings.syncplaySubtitle")}
                trailingIcon="chevron-forward"
                onPress={() => router.push("/syncplay")}
                isLast
              />
            ) : null}
          </ConnectedSection>

          <LinkSpeedHeading
            title={t("settings.streaming")}
            measuredBps={measuredBps}
            measuring={measuring}
            outcome={measureOutcome}
            offline={offline}
            onRemeasure={handleRemeasure}
            onFocus={() => setStreamingHeadingFocused(true)}
            onBlur={() => setStreamingHeadingFocused(false)}
          />
          <View style={[styles.section, Platform.isTV && streamingHeadingFocused && styles.sectionCapped]}>
            <ListRow
              icon={SERVER_GLYPH}
              title={t("settings.transcodingRow")}
              subtitle={transcodingRowSubtitle(serverTranscoding, permissions)}
              trailingIcon="chevron-forward"
              onPress={() => router.push("/transcoding")}
              isFirst
              isLast
            />
          </View>

          <UiSection signedIn />
          <PlaybackSection />
          {/* No version line under this: the Licenses page carries it. */}
          <AboutSection />
          <DiagnosticsSection />
        </View>
      </ScrollView>
    </View>
  );
}

const screenStyles = StyleSheet.create({
  // Phone only: 4pt more air under the screen title than sectionHeaderFirst gives.
  serverHeader: {
    paddingTop: 12,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
});
