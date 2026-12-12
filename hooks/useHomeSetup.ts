import { useAuthSession } from "@/hooks/useAuthSession";
import { fetchHomeSetup, type HomeSetup } from "@/services/jellyfinApi";
import { useIsFocused } from "expo-router";
import { useEffect, useState } from "react";

/** The account's home sections, read again each time the screen comes into view; null until the first answer or while not asked for. */
export function useHomeSetup(enabled: boolean): HomeSetup | null {
  const session = useAuthSession();
  const focused = useIsFocused();
  const [state, setState] = useState<{ session: number; value: HomeSetup } | null>(null);

  useEffect(() => {
    if (!enabled || !focused) return;
    let cancelled = false;
    void fetchHomeSetup().then((value) => {
      if (cancelled) return;
      setState((prev) => (prev && prev.session === session && JSON.stringify(prev.value) === JSON.stringify(value) ? prev : { session, value }));
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, focused, session]);

  return enabled && state?.session === session ? state.value : null;
}
