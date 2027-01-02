import { LinkLadder } from "@/components/settings/LinkLadder";
import { ListRow } from "@/components/settings/ListRow";
import { QualityMark } from "@/components/settings/QualityMark";
import { QUALITY_ROWS, qualityLabel, qualityRowSubtitle } from "@/components/settings/qualityRows";
import { SectionFooter } from "@/components/settings/SectionFooter";
import { settingsStyles } from "@/components/settings/styles";
import { tick } from "@/components/settings/tick";
import { carriedRungs, ORIGINAL_INDEX } from "@/services/adaptiveQuality";
import { t } from "@/services/i18n";
import { measureIfIdle, rememberedBitrateStatus } from "@/services/jellyfin/bitrateTest";
import { STORAGE_KEYS } from "@/services/jellyfin/constants";
import { logger } from "@/utils/logger";
import * as SecureStore from "expo-secure-store";
import React, { useEffect, useState } from "react";
import { Alert, Text, View } from "react-native";

/** The server's output quality cap, with each choice's quality/data tradeoff. */
export function StreamingQuality() {
  // Default mirrors DEFAULT_QUALITY in jellyfinApi.ts (Original), so the ticked row matches
  // what playback actually uses before a choice is saved.
  const [videoQuality, setVideoQuality] = useState(5);
  const [measuredBps, setMeasuredBps] = useState<number | null>(null);

  // The saved preset, then the link: the remembered reading first, a fresh probe when it is stale.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const saved = await SecureStore.getItemAsync(STORAGE_KEYS.VIDEO_QUALITY);
      if (cancelled) return;
      if (saved) setVideoQuality(parseInt(saved, 10));
      const status = await rememberedBitrateStatus();
      if (cancelled) return;
      setMeasuredBps(status?.bps ?? null);
      if (status?.fresh) return;
      const bps = await measureIfIdle();
      if (cancelled) return;
      if (bps != null) setMeasuredBps(bps);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleQualityChange = async (value: number) => {
    try {
      setVideoQuality(value);
      // No confirmation dialog: the tick moves to the row, which is the confirmation.
      await SecureStore.setItemAsync(STORAGE_KEYS.VIDEO_QUALITY, value.toString());
    } catch (error) {
      logger.error("Error saving video quality", error);
      Alert.alert(t("common.error"), t("settings.qualitySaveFailed"));
    }
  };

  const carried = carriedRungs(measuredBps);
  return (
    <>
      <View style={settingsStyles.sectionHeader}>
        <Text style={settingsStyles.sectionHeaderText} accessibilityRole="header">
          {t("settings.transcoding.quality")}
        </Text>
      </View>
      <View style={settingsStyles.section}>
        {QUALITY_ROWS.map((value, index) => {
          const selected = videoQuality === value;
          const subtitle = qualityRowSubtitle(value);
          return (
            <ListRow
              key={value}
              icon={({ color }) => (value === ORIGINAL_INDEX ? <LinkLadder carried={carried} color={color} /> : <QualityMark value={value} color={color} />)}
              title={qualityLabel(value)}
              subtitle={subtitle}
              trailingIcon={selected ? tick : undefined}
              onPress={() => handleQualityChange(value)}
              isFirst={index === 0}
              accessibilityLabel={qualityLabel(value)}
              accessibilityHint={subtitle}
              accessibilityState={{ selected }}
            />
          );
        })}
        <SectionFooter>
          <Text style={settingsStyles.sectionNote}>{t("settings.transcodeFooter")}</Text>
        </SectionFooter>
      </View>
    </>
  );
}
