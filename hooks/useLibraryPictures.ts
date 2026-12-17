import { useAuthSession } from "@/hooks/useAuthSession";
import { fetchLibraryPictures, picturesOf, type LibraryPicture } from "@/services/jellyfinApi";
import { logger } from "@/utils/logger";
import { useCallback, useEffect, useRef, useState } from "react";

const PAGE = 200;

interface LibraryPicturesState {
  pictures: LibraryPicture[];
  isLoading: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  error: string | null;
}

const EMPTY: LibraryPicturesState = { pictures: [], isLoading: true, isLoadingMore: false, hasMore: true, error: null };

const newRun = () => ({ next: 0, seen: new Set<string>(), busy: false, done: false });

/** Every picture the server holds for the library, each one once, a page of items at a time. Starts over when the session changes. */
export function useLibraryPictures(): LibraryPicturesState & { loadMore: () => void; retry: () => void } {
  const session = useAuthSession();
  const [state, setState] = useState(EMPTY);
  const run = useRef(newRun());

  const load = useCallback(async () => {
    const current = run.current;
    if (current.busy || current.done) return;
    current.busy = true;
    const first = current.next === 0;
    setState((before) => (first ? EMPTY : { ...before, isLoadingMore: true, error: null }));
    try {
      let added: LibraryPicture[] = [];
      // A page of pictures all listed already adds no rows, and a list that did not grow never asks for more.
      while (added.length === 0 && !current.done) {
        const { items, total } = await fetchLibraryPictures({ startIndex: current.next, limit: PAGE });
        if (run.current !== current) return;
        current.next += items.length;
        current.done = items.length < PAGE || (total !== undefined && current.next >= total);
        added = picturesOf(items, current.seen);
      }
      setState((before) => ({ pictures: first ? added : [...before.pictures, ...added], isLoading: false, isLoadingMore: false, hasMore: !current.done, error: null }));
    } catch (error) {
      if (run.current !== current) return;
      logger.warn("Library pictures did not load", error, { service: "LibraryPictures" });
      setState((before) => ({ ...before, isLoading: false, isLoadingMore: false, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      current.busy = false;
    }
  }, []);

  useEffect(() => {
    run.current = newRun();
    void load();
  }, [session, load]);

  return { ...state, loadMore: load, retry: load };
}
