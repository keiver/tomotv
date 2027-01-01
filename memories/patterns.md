# Common Development Patterns

**Last Updated:** January 24, 2026

## Quick Reference

**Category:** Implementation
**Keywords:** patterns, hooks, routing, video playback, API usage, search, logging

Common development patterns for screens, API methods, video playback, hooks, and component usage.

## Related Documentation

- [`api-reference.md`](./api-reference.md) - API usage examples
- [`state-management.md`](./state-management.md) - State management patterns
- [`testing.md`](./testing.md) - Testing patterns
- [`app-performance.md`](./app-performance.md) - Performance patterns
- [`components.md`](./components.md) - Component patterns
- [`development.md`](./development.md) - Development workflow
- [`multi-audio.md`](./multi-audio.md) - Multi-audio implementation patterns

---

## Adding a New Screen

1. Create file in `app/` folder (e.g., `app/profile.tsx`)
2. Export default component
3. Route is auto-generated (`/profile`)
4. Use `router.push('/profile')` to navigate

## Adding a New API Method

1. Add the function to the matching module under `services/jellyfin/` (see the module map
   in `api-reference.md`), **not** to `services/jellyfinApi.ts`
2. Re-export it by name from `services/jellyfinApi.ts`: that barrel is the only entry
   point consumers may import
3. Make the request with `fetchWithTimeout()` from `services/jellyfin/http.ts`: never
   hand-roll an `AbortController` + `setTimeout` + `clearTimeout` block again. The helper
   clears the timer in a `finally`, so no exit path can leak it.
4. Handle `!response.ok` at your call site, not in the helper. Authenticated data reads use
   `throwRequestError()` (it turns a 401 into a global sign-out); auth and demo flows map
   their own statuses, because there a 401 means "wrong password", not "session expired".
5. Use `retryWithBackoff()` for network calls. Note it decides retryability by
   **regex-matching `error.message`** (`utils/retry.ts`), so error wording is behaviour:
   don't reword an existing message without checking `RETRYABLE_PATTERNS`.
6. Log errors with `utils/logger.ts`
7. Read config with `getConfig()` (async) or `getCachedConfig()` (sync URL builders)

**Never import `services/jellyfin/*` from outside the folder.** A dozen test files mock
`@/services/jellyfinApi` by specifier; a consumer bypassing the barrel would slip past its
own test's mock and hit the network while still reporting green.

Keep the module graph acyclic. Nothing under `services/jellyfin/` may import a module that
(transitively) imports it back: `session.ts` in particular must never import a domain
module, which is why `signOut` lives there rather than in `auth.ts`. Verify with
`npx madge --circular --extensions ts services/jellyfin services/jellyfinApi.ts`.

## Video Playback Implementation

Use the `useVideoPlayback` hook:

```typescript
const { state, videoRef, error, playVideo, retryPlayback } = useVideoPlayback();
```

The hook handles:

- Codec detection and transcoding decisions
- Stream URL generation
- Error recovery with retry

### useVideoPlayback() - State Flow

```
┌────────────────────────────────────────────────────────────────┐
│ IDLE (Initial State)                                           │
│ ↓ playVideo(videoId) called                                    │
├────────────────────────────────────────────────────────────────┤
│ FETCHING_METADATA                                              │
│ - Fetches video details from Jellyfin API                      │
│ - Picks a lane: direct, localRemux, or server transcode        │
│ - Error → ERROR state (no retry)                               │
│ ↓ success                                                      │
├────────────────────────────────────────────────────────────────┤
│ CREATING_STREAM                                                │
│ - Generates stream URL (direct play or transcode)              │
│ - Prepares multi-audio if needed (>1 audio track)              │
│ - Error → ERROR state (no retry)                               │
│ ↓ success                                                      │
├────────────────────────────────────────────────────────────────┤
│ INITIALIZING_PLAYER                                            │
│ - Passes URL to react-native-video player                      │
│ - Player loads and buffers first segments                      │
│ - Error → ERROR state (WITH auto-retry if !hasRetried)         │
│ ↓ onLoad callback                                              │
├────────────────────────────────────────────────────────────────┤
│ READY                                                          │
│ - Video buffered, ready to play                                │
│ - Auto-advances to PLAYING after 100ms delay                   │
│ ↓ auto-play triggered                                          │
├────────────────────────────────────────────────────────────────┤
│ PLAYING                                                        │
│ - Video actively playing                                       │
│ - User can pause/seek via native controls                      │
│ - Stable playback detection (500ms) → hide spinner             │
│ - Error during playback → ERROR state (no retry)               │
└────────────────────────────────────────────────────────────────┘

            ┌─────────────────────────────────┐
            │ ERROR (Terminal State)          │
            │ - User can retry manually       │
            │ - Shows error UI with:          │
            │   * User-friendly message       │
            │   * "Retry" button              │
            │   * "Go to Settings" button     │
            └─────────────────────────────────┘
```

**Auto-Retry Logic:**

- Only `PLAYBACK` errors trigger automatic retry
- Three rungs in order: direct play, the on-device engine, the server transcode
- A failed direct play tries the engine before the server (`directPlayFailedRef`),
  because AVPlayer refusing a file whose codec and container both check out is
  usually a container fault, and rewrapping is what fixes that
- Manual retry: User can retry from ERROR state

**Thread Safety:**

- `isMountedRef` prevents state updates after unmount
- `requestIdRef` discards stale responses (rapid video switches)
- A dispatch made inside a native callback is deferred one tick with `setImmediate`

**Demo Mode Special Handling:**

- 401 errors trigger automatic credential refresh
- Calls `connectToDemoServer(false)` to preserve UI state
- Maximum 1 credential refresh per session

## Custom React Hooks

### useColorScheme()

Platform-specific dark/light mode detection

### useAppStateRefresh()

Auto-refresh data when app returns to foreground

- Used in LibraryContext to refresh library on app resume
- Hooks into `AppState` event listener
- Prevents stale data after backgrounding

## Logging

```typescript
import { logger } from "@/utils/logger";

logger.info("Operation started", { videoId: "123" });
logger.error("Operation failed", { error: err });
```

## Search Implementation

The search screen (`app/(tabs)/search.tsx`) has two implementations:

### Native tvOS Search

When `isNativeSearchAvailable()` returns true:

- Uses `expo-tvos-search` package (external repo)
- Native SwiftUI `.searchable` modifier for keyboard integration
- Fixed 280x420 card grid with poster images
- To modify UI: edit `~/@keiver/expo-tvos-search/ios/ExpoTvosSearchView.swift`

### React Native Fallback

For iOS/Android:

- Debounced text input (300ms delay)
- Same grid layout as library view using `VideoGridItem` component

### Search API

`services/jellyfin/search.ts` (exported via the `services/jellyfinApi.ts` barrel):

- `searchVideos()` searches across all libraries (Movies, Shows, Music)
- Supports year filtering: "action 2023", "90s", "2019-2023"
- Automatically expands Series results to playable Episodes
- Returns only playable items (Movie, Video, Episode, Audio)
- Path/folder names are searchable via Jellyfin's SearchTerm

---

## Architecture Reference

### Technology Stack

- **React Native TVOS** (`npm:react-native-tvos@0.88.1-0`) - TV-optimized React Native
- **Expo** SDK 58 with **Expo Router** 58.0.x - File-based routing with typed routes
- **react-native-video** 6.20.0 - Native video playback with full codec support
- **React Native Reanimated** 4.7.1 - GPU-accelerated animations
- **TypeScript** 5.9.x - Full type safety
- **Jest** 30.5.x - Testing framework
- **expo-tvos-search** 2.4.x - Native tvOS search UI (separate repo)

### Folder Structure

```
app/              # Expo Router screens (file-based routing)
  (tabs)/         # Native tab navigation group (Library, Search, Settings, Help)
    (library)/    # Library tab = nested Stack: index.tsx (libraries) + [folderId].tsx (folder)
  player.tsx      # Full-screen video player (modal)
components/       # Reusable UI components
contexts/         # React Context providers + singleton manager wrappers
hooks/            # Custom React hooks (useVideoPlayback, useFolderContents, useAppStateRefresh)
services/         # API integration + singleton state managers
  jellyfinApi.ts  # Barrel: the only Jellyfin entry point consumers may import
  jellyfin/       # The Jellyfin implementation, split by domain (internal)
utils/            # Utility functions (logger, retry)
types/            # TypeScript type definitions
```

### Error Classification System

| Error Type       | Description                               | Recovery Strategy           |
| ---------------- | ----------------------------------------- | --------------------------- |
| `METADATA_FETCH` | Failed to fetch video details from server | User retry only             |
| `STREAM_URL`     | Failed to generate stream URL             | User retry only             |
| `PLAYBACK`       | Video player initialization failed        | Auto-retry with transcoding |
| `NETWORK`        | Network timeout or connection error       | User retry only             |
| `UNKNOWN`        | Unclassified errors                       | User retry only             |

Only `PLAYBACK` errors trigger automatic retry (direct play, then the on-device engine, then the server).

### Codec and Streaming Strategy

Summary only. The authority, including every decline reason and why it exists,
is [`playback-engine.md`](./playback-engine.md).

- **Direct Play:** H.264, HEVC in an MP4/MOV container with no subtitles needing help
- **On-device engine (`localRemux`):** everything else the linked FFmpeg decodes (MPEG-4, VP8, VP9, VC-1, MPEG-2, WMV, ProRes, MJPEG, FFV1 and the rest) at any bit depth, interlaced or not, audio-only files included. AV1 stream-copies where hardware decode exists
- **Server transcoding:** only what is left: a file this device measured itself running below realtime on (the engine times segment 0 before the player is bound, `services/engineVerdicts.ts` remembers it), a codec with no decoder in the build, no carriable audio track, or a metadata gap
- **HLS Master.m3u8:** Primary transcoding endpoint with adaptive bitrate
- **Direct Download:** Fallback for direct-compatible files
- **Subtitle Handling:** Never through the server's subtitle endpoint for a track inside the file (Jellyfin extracts every track from the whole file to answer); the engine reads such tracks from the bytes it already pulls, and only a text sidecar is fetched from the server

### Platform-Specific Features

- **iOS/tvOS:** Native tabs, larger UI elements. Folder drill-down is a real nested Stack, so the
  Apple TV **Menu button pops the stack natively**: do NOT attach a JS Menu handler
  (`enableTVMenuKey` / `useTVEventHandler('menu')`), which breaks the native behavior
- **Android:** Hardware back button support
- **Web:** React Native Web with responsive design
- **TV-Specific:** Focus management with `isTVSelectable`, directional navigation

## Navigation and native views

- Never push a route inside the tabs while a root screen is on top: it creates a second `(tabs)`. Pop first, wait for `whenRootStateSettles` (`hooks/useShowInFolder.ts`), then push.
- A nested stack's first screen never gets a native back button, and a `pop()` aimed at that stack does not bubble to its parent.
- A route's effects can run before `PlayerHost` registers. `PlayerSessionContext` holds the commands that carry intent and replays them; a new one of that kind joins `pendingRef`.
- The native stack's transition lasts 500 ms by default, `fade` included. Set `animationDuration` when the wait shows.
- A react-native-gesture-handler gesture cannot run beside AVKit's own recognizers. Put a gesture over the player in native code (`MacKeyCommands`).
