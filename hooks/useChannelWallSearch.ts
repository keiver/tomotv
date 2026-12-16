import { useLiveTvSearchRefresh } from "@/hooks/useLiveTvSearchRefresh";
import { searchLiveTv } from "@/services/jellyfinApi";
import type { JellyfinVideoItem } from "@/types/jellyfin";
import { logger } from "@/utils/logger";
import { useCallback, useEffect, useState } from "react";

const SEARCH_DEBOUNCE_MS = 300;
const MIN_QUERY = 2;

/** The channel wall's search over channels and programs. Results are kept with the term they answer, so a stale answer never shows. */
export function useChannelWallSearch(screen: string) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ term: string; items: JellyfinVideoItem[] } | null>(null);
  const term = query.trim();
  const searching = term.length >= MIN_QUERY;
  useEffect(() => {
    if (term.length < MIN_QUERY) return;
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const items = await searchLiveTv(term);
        if (!stale) setFound({ term, items });
      } catch (error) {
        logger.warn("Live TV search failed", error, { screen });
        if (!stale) setFound({ term, items: [] });
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [term, screen]);
  useLiveTvSearchRefresh(term, (answered, items) => setFound({ term: answered, items }));
  const clear = useCallback(() => {
    setQuery("");
    setFound(null);
  }, []);
  return {
    query,
    setQuery,
    clear,
    searching,
    isSearching: searching && found?.term !== term,
    results: searching && found?.term === term ? found.items : [],
  };
}
