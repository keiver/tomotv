/**
 * Cross-cutting pub/sub for the Jellyfin layer. Plain module state (not React) so any
 * module here can fire a change and every subscribed screen repaints, without the
 * emitters needing to know who is listening.
 *
 * Leaf module: depends on nothing else under services/jellyfin/. Keep it that way:
 * session, userData and playback all import it, so a dependency here would cycle.
 */

import type { JellyfinItem } from "@/types/jellyfin";

// Auth-change pub/sub so UI (e.g. the tab bar) can react synchronously to login/logout.
const authListeners = new Set<() => void>();

/** Subscribe to login/logout transitions. Returns an unsubscribe function. */
export function subscribeAuthChange(cb: () => void): () => void {
  authListeners.add(cb);
  return () => authListeners.delete(cb);
}

export function notifyAuthChange(): void {
  authListeners.forEach((cb) => cb());
}

/**
 * Fire the auth-change refresh path after connection recovery confirms the
 * server is reachable again without any credential/URL change (a transient
 * blip). Consumers that show a load error re-fetch through the same
 * subscription that handles login.
 */
export function notifyServerRecovered(): void {
  notifyAuthChange();
}

// Favorite-change pub/sub. Carries the toggled item id and its new state so subscribers can repaint
// that exact card in place: the browse's per-item UserData.IsFavorite is unreliable and the heart
// cache is add-only, so a removal has no other way to clear the heart without a full (racy) refetch.
const favoriteListeners = new Set<(itemId: string, favorite: boolean) => void>();

/** Subscribe to favorite toggles. Returns an unsubscribe function. */
export function subscribeFavoriteChange(cb: (itemId: string, favorite: boolean) => void): () => void {
  favoriteListeners.add(cb);
  return () => favoriteListeners.delete(cb);
}

export function notifyFavoriteChange(itemId: string, favorite: boolean): void {
  favoriteListeners.forEach((cb) => cb(itemId, favorite));
}

// Played-change pub/sub, mirroring the favorite one: carries the item id and its new
// state so subscribers repaint that exact card's checkmark in place, no refetch.
const playedListeners = new Set<(itemId: string, played: boolean) => void>();

/** Subscribe to played-state changes (manual toggles, playback completion). Returns unsubscribe. */
export function subscribePlayedChange(cb: (itemId: string, played: boolean) => void): () => void {
  playedListeners.add(cb);
  return () => playedListeners.delete(cb);
}

export function notifyPlayedChange(itemId: string, played: boolean): void {
  playedListeners.forEach((cb) => cb(itemId, played));
}

// Item-removed pub/sub: fired after a server-side delete lands, so visible lists drop
// the card in place (the cached reads are evicted separately, see cacheKeys.ts).
const removedListeners = new Set<(itemId: string) => void>();

/** Subscribe to server-side item deletions. Returns an unsubscribe function. */
export function subscribeItemRemoved(cb: (itemId: string) => void): () => void {
  removedListeners.add(cb);
  return () => removedListeners.delete(cb);
}

export function notifyItemRemoved(itemId: string): void {
  removedListeners.forEach((cb) => cb(itemId));
}

// A delete in flight: `settled` false as it is sent, true once it lands or fails. A paged list
// holds its next page meanwhile, since the server's positions shift at an unknown moment.
const removingListeners = new Set<(itemId: string, settled: boolean) => void>();

export function subscribeItemRemoving(cb: (itemId: string, settled: boolean) => void): () => void {
  removingListeners.add(cb);
  return () => removingListeners.delete(cb);
}

export function notifyItemRemoving(itemId: string, settled: boolean): void {
  removingListeners.forEach((cb) => cb(itemId, settled));
}

// Recordings-change pub/sub: fired after a timer write lands on the server, so the
// recordings list and a mounted recordings-library browse refetch in place.
const recordingsListeners = new Set<() => void>();

/** Subscribe to timer/recording writes. Returns an unsubscribe function. */
export function subscribeRecordingsChange(cb: () => void): () => void {
  recordingsListeners.add(cb);
  return () => recordingsListeners.delete(cb);
}

export function notifyRecordingsChange(): void {
  recordingsListeners.forEach((cb) => cb());
}

// Resume-change pub/sub: fired after the server's resume state for an item was rewritten
// (playback stop, resume persist, manual clear). Carries the item and, when the app wrote
// the value itself, the ticks the server now holds; a Stopped report passes through the
// server's own gates, so it carries none and readers fetch the item back. A Continue
// Watching view fetched DURING those writes can catch the server mid-update, so the row
// refetches on this signal, which always trails the completed write.
type ResumeListener = (itemId?: string, positionTicks?: number) => void;
const resumeListeners = new Set<ResumeListener>();

/** Subscribe to resume-state changes. Returns unsubscribe. */
export function subscribeResumeChange(cb: ResumeListener): () => void {
  resumeListeners.add(cb);
  return () => resumeListeners.delete(cb);
}

export function notifyResumeChange(itemId?: string, positionTicks?: number): void {
  resumeListeners.forEach((cb) => cb(itemId, positionTicks));
}

// Remote user-data pub/sub: the position and played state the server announced for an item.
type RemoteUserData = NonNullable<JellyfinItem["UserData"]>;
const remoteUserDataListeners = new Set<(itemId: string, userData: RemoteUserData) => void>();

/** Subscribe to announced user data. Returns unsubscribe. */
export function subscribeRemoteUserData(cb: (itemId: string, userData: RemoteUserData) => void): () => void {
  remoteUserDataListeners.add(cb);
  return () => remoteUserDataListeners.delete(cb);
}

export function notifyRemoteUserData(itemId: string, userData: RemoteUserData): void {
  remoteUserDataListeners.forEach((cb) => cb(itemId, userData));
}

// Subtitles-changed pub/sub: fired after a pick landed, as a server sidecar or a device copy,
// so an open surface showing the item's tracks can read them back.
type SubtitlesListener = (itemId: string) => void;
const subtitlesListeners = new Set<SubtitlesListener>();

/** Subscribe to an item gaining or replacing a subtitle. Returns unsubscribe. */
export function subscribeSubtitlesChanged(cb: SubtitlesListener): () => void {
  subtitlesListeners.add(cb);
  return () => subtitlesListeners.delete(cb);
}

export function notifySubtitlesChanged(itemId: string): void {
  subtitlesListeners.forEach((cb) => cb(itemId));
}
