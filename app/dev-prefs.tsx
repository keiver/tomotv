import { engineModule } from "@keiver/tomo-engine";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useEffect } from "react";
import { View } from "react-native";

import { COLORS } from "@/constants/colors";
import { getUiPreferences, SERVER_TRANSCODING_LEVELS, updateUiPreferences } from "@/services/uiPreferences";
import { APP_PLATFORM, SUITE_LINKS_ENABLED } from "@/utils/hostEnvironment";
import { logger } from "@/utils/logger";

type DevPrefsParams = { serverTranscoding?: string; probe?: string };

/**
 * Dev and simulator builds only: the playback suite sets the preference a run assumes and
 * restores the device's own afterwards; the previous value answers on `probe`.
 *
 * tomotv://dev-prefs?serverTranscoding=linkOrFile&probe=http://host:port/probe
 */
export default function DevPrefsScreen() {
  const { serverTranscoding, probe } = useLocalSearchParams<DevPrefsParams>();
  const router = useRouter();

  useEffect(() => {
    if (!SUITE_LINKS_ENABLED) {
      router.dismissTo("/");
      return;
    }
    const level = SERVER_TRANSCODING_LEVELS.find((candidate) => candidate === serverTranscoding);
    const previous = getUiPreferences().serverTranscoding;
    if (level) updateUiPreferences({ serverTranscoding: level });
    else logger.warn("Prefs override ignored, not a transcoding level", { service: "DevPrefs", requested: serverTranscoding });
    logger.info("Prefs override applied", { service: "DevPrefs", requested: serverTranscoding, applied: level ?? null, previous });
    if (probe && /^https?:\/\//.test(probe)) {
      // Preserve an unknown capability on probe failure so the suite cannot silently skip coverage.
      void (async () => {
        const support = await engineModule()?.videoDecodeSupport?.();
        return support?.av1;
      })()
        .catch(() => undefined)
        .then((av1) =>
          fetch(probe, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ itemId: "dev-prefs", platform: APP_PLATFORM, av1, applied: level, previous: { serverTranscoding: previous } }),
          }),
        )
        .catch(() => {});
    }
    router.dismissTo("/");
  }, [serverTranscoding, probe, router]);

  return <View style={{ flex: 1, backgroundColor: COLORS.BACKGROUND }} />;
}
