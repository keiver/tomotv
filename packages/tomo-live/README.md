# @keiver/tomo-live

The live TV services behind [Tomo TV](https://github.com/keiver/tomotv), over
[`@keiver/tomo-engine`](../tomo-engine), for Expo apps on Apple TV, iOS and Mac Catalyst: a warm ring of
neighbour channels so a flip binds a session already cutting segments, a warm session for the
focused channel card, frame and clip sampling for channel cards, channel health judged from
those grabs, and XMLTV guide sources cached on disk and matched to the app's channels.

## Install

```sh
npm install @keiver/tomo-engine @keiver/tomo-live
```

The `LiveClip` view (a muted looping clip for a channel card) is an Expo module, linked by
autolinking at `expo prebuild`.

## Wiring

The services never resolve a channel themselves. The app hands them its channels once, before
any live screen runs:

```ts
import { configureLive } from "@keiver/tomo-live";

configureLive({
  channels: {
    resolve,
    resolveWithoutOpen,
    resolveOrigin,
    open,
    close,
    holdsOpen,
    streamUrl,
    name,
    canPlayOnDevice,
    originKey, // optional: the provider whose connection budget an item's reads spend
    startSession,
    subscribeListChange,
  },
});
```

`LiveChannels` in `src/config.ts` documents each member. `resolveOrigin` answers `"tuner"` for a
channel only a hardware tuner carries (an HDHomeRun behind Jellyfin): the services then open it
only to play it, never for a card picture, a preview, a warm neighbour or a multiview spot the viewer did not fill.

Adapters can supply `resolveAccess(channelId)` alongside `resolveOrigin`. It accepts the same
answers and adds `"session"` for channels that allow pictures only from an active player.
If the adapter has a separate, safe source of video for card pictures, return
`{ frame: { url, headers, originKey } }`. Only the frame sampler reads that input. It grants
no permission to warm the channel or automatically fill a Multiview tile. Include the
provider's budget key and resolve credentials afresh on each request.
Return null from `resolveWithoutOpen` for both cases. Set `sessionOnly(item)` for active
sessions that must close when the viewer leaves. Call
`refreshLiveFrameWhilePlaying(id, localMasterUrl, true)` after playback stabilizes and invoke
its cleanup on replacement or stop. Use the local engine HTTP master, never a provider URL.
Reset network-dependent access with `resetOriginReach()` when connectivity changes.

Logging goes through the engine's `configureEngine({ log })`.

## Live playback controller

A playing channel stays on the engine: the engine reopens a lost input inside the session, and
the controller starts a new session only when that one ends. `LivePlayback` holds one channel's
play, one per player:

```ts
import { LivePlayback } from "@keiver/tomo-live";
import { liveSessionConfig, startSession } from "@keiver/tomo-engine";

const live = new LivePlayback<Channel>({
  openChannel: (channelId) => openChannel(channelId),
  startSession: (channel) => startSession(liveSessionConfig({ inputUrl: channel.url, itemId: channel.id, playlist: channel.isHls })),
  closeChannel: (channel) => releaseTuner(channel),
});

await live.play(channelId, {
  onUrl: (url, token) => player.load(url), // the first URL, then each one a reopen starts
  onState: (state) => show(state), // opening, buffering, playing, reopening, failed
  onDrop: (message, cause, decision) => showReopening(decision.delayMs),
  onEnded: (message, cause) => showError(message), // a failure no open fixes
});
player.onPlaying(() => live.notePlaying());
player.onError((error) => live.fail(error.message, false, undefined, error));
live.stop(); // leaving; `release(keepHot)` hands a channel that played to the ring instead
```

`play` takes a ring or card preview session for the channel when one is hot, else opens the
channel and starts its session. After a drop (the session ending, or `fail` for the player's own
error) it waits, opens the channel again and hands the new URL to `onUrl`. An app with its own
steps passes them as handlers: `startSession(item)` for the start, `prepare({ url, token, ready })`
before each bind (a throw is a drop, `false` ends the play with no bind), `onOpened(item)` for each channel the play opens itself, and
`{ opened }` for a channel it already opened with `open`. The `isPermanent(error)` dep names the
app's own final failures. The rule is
`planLiveRecovery`: reopen after 0.5, 1, 2, 4, then 5 s (`LIVE_REOPEN_DELAYS_MS`), counted from
zero again once the channel has been playing `LIVE_RECOVERY_RESET_MS` (60 s) since it last started,
and stop on a failure no open fixes (`isPermanentLiveFailure`: the engine gave the input up,
the origin refused every path, or DRM), or after `LIVE_UNPLAYED_REOPENS` (4) reopens of a channel
that has not played since the viewer chose it.

The steps underneath stay public: `open(channelId, current)` (null once `current()` turns false,
with nothing left open), `takeAdopted`, `bind(token, url, watch)`, `drop(message, permanent)`,
`reopenAfterWait(reopen)` and `cancelWait()`. `watchLiveSession` and `LiveDropCounter` are the
pieces under those.

## Channel origins

`channelOrigin` holds the origin rules a client needs before it opens a channel:
`splitPipeHeaders` (a `url|Header=value` playlist entry), `originKeyOf`, `mergeOriginHeaders`,
`manifestDrm`, `drmKeyFormat` and `dashProtection` (a DRM channel is refused before the engine
opens it), and `originReach`, `isOriginLaneAvailable` and `resetOriginReach` (whether this device
reaches a provider's host, remembered per host for two minutes; reset it on a network or account
switch).

## Playlist channels

`syncPlaylistSources` builds a channel table from M3U playlists parsed on device, with
`enginePlaylistRows` as the stock loader. A `PlaylistChannel` carries the stream URL and its
headers, `originKey` (the provider host a read's connection lease is taken on; `playlistOriginKey`
derives the same key for any URL of that provider), and, when the playlist declares them, the
channel's archive (`catchup`: type, source template, days) and guide shift (`tvgShift`).

## Releasing

A commit that touches this package while its version is already on npm gets a patch bump from the
pre-commit hook (`scripts/package-versions.mjs`), and Test PR fails a change that reached GitHub
without one. A minor or major bump is `npm run release:live -- minor|major` with a `CHANGELOG.md`
entry. When the PR merges to `main`,
`.github/workflows/publish-packages.yml` publishes any version npm does not have yet, with
provenance, and creates the `tomo-live-v<version>` GitHub release.
