import { COLORS } from "@/constants/colors";
import { useLiveFrameAge } from "@/hooks/useLiveFrameAge";
import { t } from "@/services/i18n";
import React from "react";
import { Platform, StyleSheet, Text } from "react-native";

const IS_TV = Platform.isTV;
/** A still older than this reads "seen earlier", not "seen now". */
const RECENT_MS = 60_000;
const MARKS = [RECENT_MS];

/** Seen now while the still is under a minute old, seen earlier past it, nothing with no picture. */
export function previewMark(step: number): { key: "liveTv.frameNow" | "liveTv.frameEarlier"; now: boolean } | null {
  if (step < 0) return null;
  return step === 0 ? { key: "liveTv.frameNow", now: true } : { key: "liveTv.frameEarlier", now: false };
}

/** The caption under a focused preview card's title: how fresh its still is. */
export function MultiviewFreshnessCaption({ channelId }: { channelId: string }) {
  const mark = previewMark(useLiveFrameAge(channelId, MARKS));
  if (!mark) return null;
  return (
    <Text style={styles.caption} numberOfLines={1} testID="multiview-freshness-caption">
      {t(mark.key)}
    </Text>
  );
}

const styles = StyleSheet.create({
  caption: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: IS_TV ? 14 : 9,
    fontWeight: "600",
  },
});
