/**
 * The viewer's connection limits, set per tuner playlist, handed to the engine per provider host and port: at
 * startup, on every change, and after a tuner sync, since the hosts a playlist reads come from the table.
 */
import { getLiveTvPreferences, subscribeLiveTvPreferences, type ConnectionLimit } from "@/services/liveTvPreferences";
import { providerBudgetSources } from "./jellyfin/providerOrigins";
import { originConnectionLimit, setOriginConnectionBudget } from "@keiver/tomo-engine";
import { playlistOrigins, subscribePlaylistChannels, type PlaylistOrigin } from "@keiver/tomo-live";

type Limits = Readonly<Record<string, ConnectionLimit>>;

/** Each host's budget: the lowest limit among the playlists that read it; a host no limited playlist reads is left out. */
export function originBudgets(limits: Limits, origins: readonly PlaylistOrigin[]): Record<string, number> {
  const budgets: Record<string, number> = {};
  for (const origin of origins) {
    const set = origin.sources.map((source) => limits[source]).filter((limit): limit is ConnectionLimit => limit !== undefined);
    if (set.length > 0) budgets[origin.originKey] = Math.min(budgets[origin.originKey] ?? Infinity, ...set);
  }
  return budgets;
}

/** What to tell the engine: every budget in `next`, and 0 for a host `previous` named that `next` does not. */
export function limitChanges(previous: Readonly<Record<string, number>>, next: Readonly<Record<string, number>>): Record<string, number> {
  const changes: Record<string, number> = { ...next };
  for (const host of Object.keys(previous)) {
    if (!(host in next)) changes[host] = 0;
  }
  return changes;
}

let applied: Record<string, number> = {};

/** Hands the current budgets to the engine; a host whose playlist went back to Auto is forgotten there. */
export async function applyConnectionLimits(): Promise<void> {
  const next = originBudgets(getLiveTvPreferences().connectionLimits, [...playlistOrigins(), ...providerBudgetSources()]);
  const changes = limitChanges(applied, next);
  applied = next;
  await Promise.all(Object.entries(changes).map(([host, limit]) => setOriginConnectionBudget(host, limit)));
}

/** A newly identified stream must have its budget before the first frame or relay reservation.
 * Compare only this provider so a frame sweep never re-applies every playlist's limits. */
export async function ensureProviderBudget(originKey: string, source: string | null): Promise<void> {
  const limit = source && getLiveTvPreferences().connectionLimits[source];
  if (!limit) return;
  const budget = Math.min(applied[originKey] ?? Infinity, limit);
  if (originConnectionLimit(originKey) === budget) return;
  applied[originKey] = budget;
  if (!(await setOriginConnectionBudget(originKey, budget))) throw new Error("Could not apply the live provider connection limit");
}

/** Keeps the engine's budgets in step with the preferences and the channel table. */
export function watchConnectionLimits(): () => void {
  let limits = getLiveTvPreferences().connectionLimits;
  void applyConnectionLimits();
  const stopPreferences = subscribeLiveTvPreferences(() => {
    const next = getLiveTvPreferences().connectionLimits;
    if (next === limits) return;
    limits = next;
    void applyConnectionLimits();
  });
  const stopPlaylists = subscribePlaylistChannels(() => void applyConnectionLimits());
  return () => {
    stopPreferences();
    stopPlaylists();
  };
}
