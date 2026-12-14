/** One row's place against the screen. */
export interface NearRow {
  isNear: () => boolean;
  /** Calls back each time the row comes near; returns the unsubscribe. */
  onNear: (listener: () => void) => () => void;
}

/** The visible rows plus, on each side, every row up to and including the `margin`th that is not known to be empty. */
export function nearRowKeys(keys: readonly string[], visible: readonly string[], settled: Readonly<Record<string, boolean | undefined>>, margin: number): Set<string> {
  const shown = visible.map((key) => keys.indexOf(key)).filter((index) => index >= 0);
  if (shown.length === 0) return new Set();
  const near = new Set(keys.slice(Math.min(...shown), Math.max(...shown) + 1));
  for (const [from, step] of [
    [Math.min(...shown), -1],
    [Math.max(...shown), 1],
  ]) {
    let left = margin;
    for (let index = from + step; index >= 0 && index < keys.length && left > 0; index += step) {
      near.add(keys[index]);
      if (settled[keys[index]] !== false) left -= 1;
    }
  }
  return near;
}

/** Which rows are near the screen, held outside React so a scroll re-renders nothing. Every row is near until the first `set`. */
export function createNearRows(): { set: (keys: Set<string>) => void; row: (key: string) => NearRow } {
  let near: Set<string> | null = null;
  const listeners = new Map<string, Set<() => void>>();
  return {
    set(keys) {
      const before = near;
      near = keys;
      if (!before) return;
      for (const key of keys) if (!before.has(key)) listeners.get(key)?.forEach((listener) => listener());
    },
    row: (key) => ({
      isNear: () => near === null || near.has(key),
      onNear(listener) {
        const held = listeners.get(key) ?? new Set();
        listeners.set(key, held.add(listener));
        return () => held.delete(listener);
      },
    }),
  };
}
