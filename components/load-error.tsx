import { FocusableButton } from "@/components/FocusableButton";
import { LoadingRow } from "@/components/loading-row";
import { COLORS } from "@/constants/colors";
import { BACKDROP_HEADING_TEXT } from "@/constants/textStyles";
import { useCardPalette } from "@/hooks/useCardPalette";
import { t } from "@/services/i18n";
import { signOut } from "@/services/jellyfinApi";
import { Ionicons } from "@expo/vector-icons";
import { useIsFocused, useRouter } from "expo-router";
import React, { useCallback, useState } from "react";
import { Platform, type StyleProp, StyleSheet, Text, View, type ViewInstance, type ViewStyle } from "react-native";

const IS_TV = Platform.isTV;
const ICON_SIZE = IS_TV ? 24 : 20;

interface LoadErrorProps {
  message: string;
  /** The server is being looked for: progress stands in for the actions. */
  recovering: boolean;
  onRetry?: () => void;
  style?: StyleProp<ViewStyle>;
  /** TV: the first action's node, and the control Up from it goes to. */
  actionRef?: (node: ViewInstance | null) => void;
  nextFocusUp?: number;
}

/** A load that failed: its message with Retry and Switch Server. */
export function LoadError({ message, recovering, onRetry, style, actionRef, nextFocusUp }: LoadErrorProps) {
  const router = useRouter();
  const palette = useCardPalette();
  const isScreenFocused = useIsFocused();
  const [focusLanded, setFocusLanded] = useState(false);
  if (focusLanded && recovering) setFocusLanded(false);
  const handleFocus = useCallback(() => setFocusLanded(true), []);
  const handleSwitchServer = useCallback(async () => {
    await signOut();
    router.dismissTo("/");
  }, [router]);

  if (recovering) {
    return (
      <View style={style}>
        <LoadingRow label={t("common.lookingForServer")} />
        <Text style={styles.text}>{t("common.checkingNetwork")}</Text>
      </View>
    );
  }
  const claimsFocus = isScreenFocused && !focusLanded;
  return (
    <View style={style}>
      <Ionicons name="alert-circle-outline" size={64} color={COLORS.DESTRUCTIVE} />
      <Text style={styles.title}>{t("common.unableToLoad")}</Text>
      <Text style={styles.text}>{message}</Text>

      <View style={styles.actions}>
        {onRetry ? (
          <FocusableButton
            ref={actionRef}
            nextFocusUp={nextFocusUp}
            title={t("common.retry")}
            variant="primary"
            onPress={onRetry}
            icon={<Ionicons name="refresh-outline" size={ICON_SIZE} color={palette.onAccent} />}
            hasTVPreferredFocus={claimsFocus}
            onFocus={handleFocus}
          />
        ) : null}
        <FocusableButton
          ref={onRetry ? undefined : actionRef}
          nextFocusUp={onRetry ? undefined : nextFocusUp}
          title={t("common.switchServer")}
          variant="secondary"
          onPress={handleSwitchServer}
          icon={<Ionicons name="swap-horizontal-outline" size={ICON_SIZE} color={palette.accent} />}
          hasTVPreferredFocus={!onRetry && claimsFocus}
          onFocus={handleFocus}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  title: {
    marginTop: 16,
    fontSize: 24,
    fontWeight: "700",
    ...BACKDROP_HEADING_TEXT,
    textAlign: "center",
  },
  text: {
    marginTop: 18,
    fontSize: 17,
    ...BACKDROP_HEADING_TEXT,
    textAlign: "center",
    lineHeight: 24,
  },
  actions: {
    gap: IS_TV ? 16 : 12,
    marginTop: IS_TV ? 32 : 24,
    width: "100%",
    maxWidth: 400,
    alignItems: "center",
  },
});
