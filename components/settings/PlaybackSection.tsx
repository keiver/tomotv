import { ListRow } from "@/components/settings/ListRow";
import { settingsStyles } from "@/components/settings/styles";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { t } from "@/services/i18n";
import { updateUiPreferences } from "@/services/uiPreferences";
import { useRouter } from "expo-router";
import React, { useCallback } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";

function ScrubThumbnailsRow() {
  const { scrubThumbnails } = useUiPreferences();
  return (
    <ListRow
      icon="images-outline"
      title={t("settings.scrubThumbnails")}
      subtitle={t("settings.scrubThumbnailsHint")}
      switchedOn={scrubThumbnails}
      onPress={() => updateUiPreferences({ scrubThumbnails: !scrubThumbnails })}
      isFirst
    />
  );
}

/** Player choices kept on this device. Subtitles is stored on the account and Live TV needs a server, so both show signed in only. */
export function PlaybackSection({ signedIn = true }: { signedIn?: boolean }) {
  const router = useRouter();
  const openSkip = useCallback(() => router.push("/skip-settings"), [router]);
  const openLyrics = useCallback(() => router.push("/lyrics-settings"), [router]);
  const openSubtitles = useCallback(() => router.push("/subtitle-settings"), [router]);
  const openLiveTv = useCallback(() => router.push({ pathname: "/channel-settings", params: { from: "settings" } }), [router]);
  const showScrubThumbnails = Platform.isTV && signedIn;

  return (
    <>
      <View style={[settingsStyles.sectionHeader, styles.header]}>
        <Text style={settingsStyles.sectionHeaderText}>{t("settings.playback")}</Text>
      </View>
      <View style={settingsStyles.section}>
        {showScrubThumbnails ? <ScrubThumbnailsRow /> : null}
        <ListRow icon="play-skip-forward-outline" title={t("settings.skipAutomatically")} trailingIcon="chevron-forward" onPress={openSkip} isFirst={!showScrubThumbnails} />
        <ListRow icon="musical-notes-outline" title={t("detail.lyrics")} trailingIcon="chevron-forward" onPress={openLyrics} isLast={!signedIn} />
        {signedIn ? <ListRow icon="text-outline" title={t("subtitles.settingsTitle")} trailingIcon="chevron-forward" onPress={openSubtitles} /> : null}
        {signedIn ? <ListRow icon="tv-outline" title={t("liveTv.title")} trailingIcon="chevron-forward" onPress={openLiveTv} isLast /> : null}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  // Same air above as the About header below it.
  header: {
    paddingTop: Platform.isTV ? 16 : 14,
  },
});
