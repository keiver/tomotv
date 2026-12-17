import { AmbientBackground } from "@/components/ambient-background";
import { AccountAvatar } from "@/components/settings/AccountAvatar";
import { EdgeFadeStrip } from "@/components/settings/EdgeFadeStrip";
import { serverHost } from "@/components/settings/NotConnectedSection";
import { IS_PAD, settingsStyles, sideInsets } from "@/components/settings/styles";
import { BACKDROP_HEADING_TEXT } from "@/constants/textStyles";
import { useFinishLogin } from "@/hooks/useFinishLogin";
import { miniPlayerPadding, useMiniPlayerInset } from "@/hooks/useMiniPlayerInset";
import { useSelectSavedServer } from "@/hooks/useSelectSavedServer";
import { t } from "@/services/i18n";
import { connectToDemoServer, getSavedServersWithAccounts, isAddressTitle } from "@/services/jellyfinApi";
import { SavedAccount, SavedServer } from "@/types/jellyfin";
import { avatarSeed } from "@/utils/avatarSvg";
import { logger } from "@/utils/logger";
import { useFocusEffect, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { Alert, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const IS_TV = Platform.isTV;
const pick = (tv: number, pad: number, phone: number) => (IS_TV ? tv : IS_PAD ? pad : phone);
/** The faces here are the screen's whole content, so they are larger than the strip's. */
const FACE_SIZE = pick(168, 104, 88);
/** Phone: the tab title's offset under the status bar, as the connect screens place theirs. */
const TAB_TITLE_TOP = IS_PAD ? 20 : 8;

interface WhoIsWatchingScreenProps {
  /** Phone tab title (e.g. "Home", "Settings") so a tab keeps its header while logged out. */
  title?: string;
  /** Runs after the demo server logs in. */
  onConnected?: () => void | Promise<void>;
  /** Phone and pad: sections drawn under the faces, in a scroll. */
  children?: React.ReactNode;
}

/** One saved sign-in on the screen. */
export interface Person {
  server: SavedServer;
  account: SavedAccount;
}

/** Everyone who can continue without a login, most recently used first. */
export function sortedPeople(servers: SavedServer[], accountsByServer: Record<string, SavedAccount[]>): Person[] {
  return servers.flatMap((server) => (accountsByServer[server.id] ?? []).map((account) => ({ server, account }))).sort((a, b) => b.account.lastUsedAt - a.account.lastUsedAt);
}

async function readPeople(): Promise<Person[]> {
  try {
    const { servers, accountsByServer } = await getSavedServersWithAccounts();
    return sortedPeople(servers, accountsByServer);
  } catch (error) {
    logger.error("Error reading the saved accounts", error);
    return [];
  }
}

/**
 * Who's watching: one scrolling row of Add Account, then the saved accounts as faces, or a Demo face while none is saved.
 * The logged-out screen, as the root route and inside a tab that stays for its downloads.
 */
export function WhoIsWatchingScreen({ title, onConnected, children }: WhoIsWatchingScreenProps) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const miniPlayerInset = useMiniPlayerInset();
  const finishLogin = useFinishLogin();
  const { continueAs, accountOptions, activatingServerId, activatingUserId } = useSelectSavedServer(onConnected);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [connectingDemo, setConnectingDemo] = useState(false);

  const reload = useCallback(() => readPeople().then(setPeople), []);

  useEffect(() => {
    void readPeople().then(setPeople);
  }, []);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  const connectDemo = async () => {
    setConnectingDemo(true);
    try {
      await connectToDemoServer();
      await finishLogin();
      await onConnected?.();
    } catch (error) {
      Alert.alert(t("connect.demoConnectionFailed"), error instanceof Error ? error.message : t("settings.unableConnectDemo"));
    } finally {
      setConnectingDemo(false);
    }
  };

  const showTitle = !IS_TV && !!title;
  const sections = !IS_TV && children != null;

  const faces = (
    <>
      {showTitle && <Text style={settingsStyles.screenTitle}>{title}</Text>}
      <View style={sections ? styles.top : styles.center}>
        {people !== null ? (
          <>
            <Text style={styles.heading}>{t("connect.whoIsWatching")}</Text>
            <EdgeFadeStrip style={styles.strip} contentContainerStyle={styles.row}>
              <AccountAvatar size={FACE_SIZE} icon="add" label={t("connect.add")} sublabel={t("connect.account")} disabled={connectingDemo} onPress={() => router.push("/connect/servers")} />
              {people.map(({ server, account }, index) => (
                <AccountAvatar
                  key={`${server.id}:${account.userId}`}
                  size={FACE_SIZE}
                  label={account.userName}
                  seed={avatarSeed(account.userName, account.serverId)}
                  sublabel={isAddressTitle(server.name) ? serverHost(server.name) : server.name}
                  loading={activatingServerId === server.id && activatingUserId === account.userId}
                  disabled={connectingDemo}
                  hasTVPreferredFocus={index === 0}
                  onPress={() => continueAs(server, account)}
                  onLongPress={() => accountOptions(server, account, reload)}
                />
              ))}
              {people.length === 0 ? (
                <AccountAvatar size={FACE_SIZE} label={t("connect.demoPerson")} sublabel="Tomo TV" loading={connectingDemo} hasTVPreferredFocus onPress={() => void connectDemo()} />
              ) : null}
            </EdgeFadeStrip>
          </>
        ) : null}
      </View>
    </>
  );

  return (
    <View style={settingsStyles.screenContainer}>
      <AmbientBackground />
      {sections ? (
        // Laid out as the signed-in Settings scroll is.
        <ScrollView
          style={settingsStyles.scrollView}
          contentContainerStyle={[settingsStyles.scrollContent, sideInsets(insets), { paddingBottom: miniPlayerPadding(settingsStyles.scrollContent.paddingBottom, miniPlayerInset) }]}
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}>
          <View style={settingsStyles.contentContainer}>
            {faces}
            {children}
          </View>
        </ScrollView>
      ) : (
        <View style={[styles.body, sideInsets(insets, pick(0, 24, 16)), !IS_TV && { paddingTop: insets.top + TAB_TITLE_TOP, paddingBottom: miniPlayerPadding(0, miniPlayerInset, insets.bottom) }]}>
          {faces}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    flex: 1,
  },
  // Sits a little above the middle, where a title and a row of faces read as centred.
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingBottom: pick(96, 48, 32),
  },
  top: {
    alignItems: "center",
    paddingVertical: pick(48, 36, 28),
  },
  heading: {
    fontSize: pick(40, 30, 26),
    fontWeight: "600",
    ...BACKDROP_HEADING_TEXT,
    textAlign: "center",
    marginBottom: pick(56, 36, 28),
  },
  strip: {
    flexGrow: 0,
    alignSelf: "stretch",
    // TV: six cells fit exactly between the margins, so none rests half in view.
    marginHorizontal: pick(150, 0, 0),
  },
  // Centered while the faces fit; past that the row scrolls.
  row: {
    flexGrow: 1,
    justifyContent: "center",
    gap: pick(36, 20, 12),
  },
});
