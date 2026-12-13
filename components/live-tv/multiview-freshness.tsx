import { SLIM_BADGE_HEIGHT } from "@/components/card-badge";
import { COLORS } from "@/constants/colors";
import { useLiveFrameAge } from "@/hooks/useLiveFrameAge";
import { t } from "@/services/i18n";
import React from "react";
import { Platform, StyleSheet, Text, View } from "react-native";

const IS_TV = Platform.isTV;
/** A still older than this is marked a while back, not now. */
const RECENT_MS = 60_000;
const MARKS = [RECENT_MS];

/** NOW while the still is under a minute old, EARLIER past it, nothing with no picture. */
export function previewMark(step: number): { key: "liveTv.frameNow" | "liveTv.frameEarlier"; now: boolean } | null {
  if (step < 0) return null;
  return step === 0 ? { key: "liveTv.frameNow", now: true } : { key: "liveTv.frameEarlier", now: false };
}

/** A preview card's freshness pill: NOW in the live tone while the still is seconds old, EARLIER in grey once it ages. */
export function MultiviewFreshnessBadge({ channelId }: { channelId: string }) {
  const mark = previewMark(useLiveFrameAge(channelId, MARKS));
  if (!mark) return null;
  return (
    <View style={[styles.badge, mark.now ? styles.now : styles.earlier]} pointerEvents="none" testID="multiview-freshness-badge">
      <Text style={styles.text} numberOfLines={1}>
        {t(mark.key)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    minWidth: SLIM_BADGE_HEIGHT,
    height: SLIM_BADGE_HEIGHT,
    borderRadius: 500,
    paddingHorizontal: IS_TV ? 8 : 5,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  now: {
    backgroundColor: COLORS.DESTRUCTIVE_DEEP,
  },
  earlier: {
    backgroundColor: COLORS.SURFACE_MUTED,
  },
  text: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: IS_TV ? 16 : 9,
    fontWeight: "700",
  },
});
