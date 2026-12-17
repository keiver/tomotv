import { useAppStateRefresh } from "@/hooks/useAppStateRefresh";
import { Paths } from "expo-file-system";
import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";

/** The device's free bytes, read again when `version` changes, on screen focus and on a return to the foreground. */
export function useFreeDiskSpace(version: unknown): number {
  const [reading, setReading] = useState(() => ({ version, free: Paths.availableDiskSpace }));
  if (reading.version !== version) setReading({ version, free: Paths.availableDiskSpace });
  const reread = useCallback(() => setReading((last) => ({ version: last.version, free: Paths.availableDiskSpace })), []);
  useFocusEffect(reread);
  useAppStateRefresh(reread, "FreeDiskSpace");
  return reading.free;
}
