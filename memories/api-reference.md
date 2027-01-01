# API Functions Reference

**Last Updated:** January 24, 2026

## Quick Reference

**Category:** Implementation
**Keywords:** API, Jellyfin, retry, configuration, streaming, transcoding, library, search

Reference for the Jellyfin API surface: server connection, video streaming, library navigation, and retry logic.

> **Coverage warning:** the function-by-function sections below document roughly 15 of the
> 84 exported symbols and have not been kept current. Treat the module map immediately
> below as the authoritative index and read the module source for anything not listed here.

## Related Documentation

- [`state-management.md`](./state-management.md) - State managers using these APIs
- [`configuration.md`](./configuration.md) - Configuration management functions
- [`patterns.md`](./patterns.md) - Common API usage patterns
- [`multi-audio.md`](./multi-audio.md) - Multi-audio transcoding implementation
- [`security.md`](./security.md) - API security considerations

---

## Module Map

`services/jellyfinApi.ts` is a barrel with no logic. The implementation lives in
`services/jellyfin/`. **Always import from `@/services/jellyfinApi`**: a dozen test files
mock that specifier, so bypassing it silently defeats their mocks.

| Module                  | Owns                                                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `constants.ts`          | Client identity, `STORAGE_KEYS`, quality presets, `API_TIMEOUTS`, `JELLYFIN_TIME`, BaseItemKind allowlists                                                                                                 |
| `events.ts`             | The four pub/sub buses: auth, favorite, played, resume                                                                                                                                                     |
| `cacheKeys.ts`          | `filtersCacheKey` and the `invalidate*` eviction rules                                                                                                                                                     |
| `media.ts`              | `isCodecSupported`, `needsTranscoding`, `isAudioOnly`, `formatDuration` (all pure)                                                                                                                         |
| `session.ts`            | Credential cache, `getConfig`/`refreshConfig`/`waitForConfig`, `getAuthHeader`, `throwRequestError`, `signOut`, `clearContentCaches`, quality settings, module-load warm-up                                |
| `connection.ts`         | `checkServerInfo`, `resolveServerConnection`, saved-server list, `evaluateSavedConnection`, `restoreLastConnection`                                                                                        |
| `auth.ts`               | Quick Connect, `authenticateByName`, `saveAuthResult`, stored-credential readers                                                                                                                           |
| `demo.ts`               | `connectToDemoServer`, `isDemoMode`, `disconnectFromDemo`                                                                                                                                                  |
| `library.ts`            | `fetchUserViews`, `fetchFolderContents`, `fetchFilteredVideos`, `fetchFavoriteIds`, `isFolder`/`isPhoto`, view-root filter resolution                                                                      |
| `items.ts`              | `fetchVideoDetails`, `fetchLibraryVideos`, `fetchLibraryName`, `fetchPlaylistContents`, `fetchItemsByIds`, `fetchRecursiveVideos`                                                                          |
| `facets.ts`             | `fetchLibraryGenres`, `fetchLibraryArtists`, `fetchLibraryYears`                                                                                                                                           |
| `search.ts`             | `searchVideos` plus year/genre/artist query parsing and Series expansion                                                                                                                                   |
| `userData.ts`           | `setVideoFavorite`, `setVideoPlayed`, `markItemPlayed`                                                                                                                                                     |
| `displayPreferences.ts` | `getDisplayPreferences`, `updateDisplayPreferences`: the per-user, per-client key/value store; a write reads first and merges because the server replaces the custom set                                   |
| `homeSections.ts`       | `fetchHomeSetup`: the account's home sections (`CustomPrefs.homesection0..9` of the `usersettings` record, client `emby`) and `LatestItemsExcludes` from `/Users/Me`; `fetchNextUpItems` (`/Shows/NextUp`) |
| `playback.ts`           | `/Sessions/Playing*` reports, `updateUserItemData`, `fetchResumeItems`, `fetchRecentlyPlayed`, `clearResumePosition`                                                                                       |
| `streamUrls.ts`         | `getVideoStreamUrl`, `getTranscodingStreamUrl`                                                                                                                                                             |
| `images.ts`             | `getPosterUrl`, `getPhotoUrl`, `getBackdropBlurUrl`, `getFolderThumbnailUrl`, `hasPoster`                                                                                                                  |
| `subtitles.ts`          | `getBurnInSubtitleStream`, `getTextSubtitleStreams`, `isImageBasedSubtitleCodec`, `getSubtitleUrl`                                                                                                         |

Two placements are load-bearing rather than tidy:

- **`signOut` is in `session.ts`, not `auth.ts`.** `throwRequestError` routes a 401 into the
  sign-out path, so if `signOut` lived in `auth.ts`, session would depend on auth while auth
  depends on session.
- **Browse and view-root filtering share `library.ts`.** `isLibraryViewRoot` calls
  `fetchUserViews` and `fetchFolderContents` calls `fetchViewRootFiltered`; they are one
  strongly-connected component and cannot be split without a cycle.

`library.ts` and `items.ts` are independent of each other. `search.ts` is the only module
that reaches across domains (into `items.ts` and `facets.ts`).

---

This document provides a reference for the `services/jellyfinApi.ts` public surface.

## Configuration Management

| Function          | Purpose                         | Returns         |
| ----------------- | ------------------------------- | --------------- |
| `refreshConfig()` | Reload from SecureStore (async) | `Promise<void>` |
| `waitForConfig()` | Wait for initialization         | `Promise<void>` |
| `isConfigReady()` | Check if config initialized     | `boolean`       |

## Server Connection

| Function                            | Purpose                          | Returns         |
| ----------------------------------- | -------------------------------- | --------------- |
| `connectToDemoServer(clearCaches?)` | Connect to the Tomo TV demo      | `Promise<void>` |
| `disconnectFromDemo()`              | Disconnect and clear credentials | `Promise<void>` |
| `isDemoMode()`                      | Check if using demo server       | `boolean`       |

## Library & Content

| Function                                               | Purpose                | Returns                   |
| ------------------------------------------------------ | ---------------------- | ------------------------- |
| `fetchLibraryVideos(startIndex, limit)`                | Get paginated videos   | `Promise<{items, total}>` |
| `fetchFolderContents(folderId, startIndex, limit)`     | Get folder items       | `Promise<{items, total}>` |
| `fetchPlaylistContents(playlistId, startIndex, limit)` | Get playlist items     | `Promise<{items, total}>` |
| `fetchVideoDetails(videoId)`                           | Get video metadata     | `Promise<VideoMetadata>`  |
| `fetchUserViews()`                                     | Get root library views | `Promise<JellyfinItem[]>` |

### Home sections a server can send

`CustomPrefs.homesection0` to `homesection9` are the ten slots of Home, top to bottom. Besides Jellyfin's own values, Tomo reads these markers for its favorites rows (`FAVORITE_GROUPS` in `utils/homeRows.ts`). They are public: never rename one.

| Value                 | Row                               |
| --------------------- | --------------------------------- |
| `favorites`           | Every type without its own marker |
| `favoritemovies`      | Favorite Movies                   |
| `favoriteseries`      | Favorite Shows                    |
| `favoriteepisodes`    | Favorite Episodes                 |
| `favoritevideos`      | Favorite Videos                   |
| `favoritecollections` | Favorite Collections              |
| `favoritealbums`      | Favorite Albums                   |
| `favoritesongs`       | Favorite Songs                    |
| `favoritechannels`    | Favorite Channels                 |

- The viewer's choice wins: Hidden draws none, and the Minimal Home reads no sections.
- A server that sends any marker gets only the favorites it sent; `favorites` covers every type it did not send by name. With no marker, all favorites are drawn at the bottom.
- Single section: the one row, with every type, is drawn at the first marker of any type.
- `none` means no row: Home skips that slot and leaves no gap.
- Stock Jellyfin saves only its own values, so the markers are for servers that implement its API.

## Search

| Function                                 | Purpose                    | Returns                   |
| ---------------------------------------- | -------------------------- | ------------------------- |
| `searchVideos(query, startIndex, limit)` | Search with year filtering | `Promise<{items, total}>` |

## Streaming & URLs

| Function                                       | Purpose                     | Returns           |
| ---------------------------------------------- | --------------------------- | ----------------- |
| `getVideoStreamUrl(itemId)`                    | Direct download URL         | `string`          |
| `getTranscodingStreamUrl(itemId, videoItem?)`  | HLS transcode URL (async)   | `Promise<string>` |
| `getPosterUrl(itemId, maxHeight?)`             | Poster image URL            | `string`          |
| `getFolderThumbnailUrl(itemId, maxHeight?)`    | Folder/collection thumbnail | `string`          |
| `getSubtitleUrl(itemId, streamIndex, format?)` | Subtitle stream URL         | `string`          |

## Utilities

| Function                      | Purpose                       | Returns   |
| ----------------------------- | ----------------------------- | --------- |
| `isCodecSupported(codec)`     | Check native codec support    | `boolean` |
| `needsTranscoding(videoItem)` | Determine if transcode needed | `boolean` |
| `isFolder(item)`              | Check if item is navigable    | `boolean` |
| `isAudioOnly(videoItem)`      | Detect audio-only media       | `boolean` |
| `hasPoster(item)`             | Check if item has poster      | `boolean` |
| `formatDuration(ticks)`       | Ticks to human-readable       | `string`  |

## Subtitles

| Function                              | Purpose                                                                                                                       | Returns                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `getTextSubtitleStreams(videoItem)`   | Non-image streams (external + embedded)                                                                                       | `JellyfinMediaStream[]`       |
| `getBurnInSubtitleStream(videoItem)`  | Burn-in FALLBACK only, for when the engine declines the file. Image tracks normally reach the engine and are drawn by the app | `JellyfinMediaStream \| null` |
| `isImageBasedSubtitleCodec(codec)`    | PGS/DVDSUB/VobSub/etc.                                                                                                        | `boolean`                     |
| `getSubtitleUrl(itemId, index, fmt?)` | Plain WebVTT for one stream                                                                                                   | `string`                      |

### How subtitles reach the player

A text sidecar rides as an HLS rendition whose one segment the engine serves: it
fetches the plain `/Videos/{id}/{id}/Subtitles/{i}/Stream.vtt` (no
`X-TIMESTAMP-MAP`, absolute source times) and renders the ASS markup left in
the cues (`cleanWebVttCues`), which Jellyfin 10.11.11's `VttWriter` writes as
text. Jellyfin converts a sidecar file without extracting anything. A track inside the file
is never requested from that endpoint: Jellyfin answers by extracting every
subtitle track from the whole file, uncancellable (its issue #17499). The engine
decodes such tracks from the bytes it already reads (text as its own WebVTT
segments, images drawn by the app). The server's HLS never carries subtitle
renditions (`SubtitleMethod=Hls` is not sent).

### Server-side constraints

- A client only ever sees subtitles the scanner attached. `MediaInfoResolver.cs`
  reads two directories (the video's folder + internal metadata), **no
  recursion**, and only attaches files whose name starts with the video's full
  filename followed by a `.`. A `Subs/` subfolder is never read, and no endpoint
  serves a file by path, so the app cannot surface those files.
- Naming (`NamingOptions.cs`): delimiter `.` only; flags `default`,
  `forced`/`foreign`, `cc`/`hi`/`sdh`; extensions
  `.ass .mks .sami .smi .srt .ssa .sub .sup .vtt`. `hi` parses as
  hearing-impaired, not Hindi, unless a language is already set.
- `/Items/{id}/RemoteSearch/Subtitles` returns empty before calling any provider
  unless the item is `Movie` or `Episode`, so it never works in a `homevideos`
  library (everything is `Type: Video`).

## Video Quality Presets

| Preset | Resolution | Bitrate  | Use Case                      |
| ------ | ---------- | -------- | ----------------------------- |
| 480p   | 854×480    | 1.5 Mbps | Slow connections, data saving |
| 540p   | 960×540    | 2.5 Mbps | Balanced quality              |
| 720p   | 1280×720   | 4 Mbps   | HD quality, good bandwidth    |
| 1080p  | 1920×1080  | 8 Mbps   | Full HD, fast connections     |
| 4K     | 3840×2160  | 20 Mbps  | Ultra HD, high bandwidth      |

**Note:** Bitrates are optimized for quality (increased from original 1/1.5/3/5 Mbps values). 4K uses H.264 level 5.1 for optimal encoding at 2160p resolution.

## Implementation Details

- **Retry Logic:** Exponential backoff (3 attempts max)
- **Timeouts:** 10-30 seconds per request
- **Configuration Caching:** Synchronous URL generation

## Auth

- The signed-in state is `AuthProvider` and `useAuth` in `contexts/AuthContext.tsx`, over `services/jellyfin/auth.ts` and `services/jellyfin/accounts.ts`.
- Never rename the SecureStore key `jellyfin_api_key`.
- HTTP is allowed to every network, and it sends credentials in plain text: recommend HTTPS for a public server. Only Jellyfin servers are supported.

## What the server really answers

- `IncludeItemTypes` drops every kind it does not name. The lists live in `services/jellyfin/constants.ts`: add a new kind to exactly one.
- Never show `ChildCount` for a library root, the server's number there is random. Use `fetchLibraryRootCount`.
- A recursive query at a library root answers nothing for `IncludeItemTypes` and returns empty user data. Use `MediaTypes`, and match against `fetchFavoriteIds` and `fetchPlayedIds`.
- A library can list videos it does not own, so its recursive query is empty. `fetchRecursiveLeaves` then asks for the direct children.
- The server ignores `ExcludeLocationTypes`. Use `INCLUDED_LOCATION_TYPES`, and prove any new filter by inverting it.
- `PlaybackInfo` returns 500 for Photo and Series. Fetch the item first and its sources second (`fetchItemDetails`).
- Next up starts from the last finished item per `SeriesId ?? ParentId` (`services/nextUp.ts`). Never use `/Shows/NextUp` for it: it knows only real series.
- Continue Watching reloads on `subscribeResumeChange` as well as on focus: a read during the closing writes misses the item just played.
- A live channel's streams all carry `Index: -1`. Identify them by position (`audioCatalogue`).
