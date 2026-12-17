# Changelog

## 1.6.1

### Adaptive live start buffer

- `stepLiveStartBuffer(channelId)` steps a channel's start buffer up one step of `LIVE_START_STEPS` (capped at the top) and marks it confirmed, so a later clean start no longer steps it back down (`noteLiveCleanStart` leaves a confirmed channel). For a channel that under-delivers past its first minute, where the poor-start ladder no longer acts. `resetLiveStartBuffersForTests` clears the confirmed set too.
- `LivePlayback.rebuffer()` reopens the bound session in place onto the channel's deeper start buffer, with a new `onRebuffer` handler on `LivePlayHandlers`. It counts no drop and makes no recovery decision, so backoff does not grow and no error is raised: a channel stepped above `LIVE_BUFFER_SECONDS` reopens off the low-latency edge onto a plain-HLS cushion. Guarded like `fail` (no-op while attempting or waiting). The app calls it on sustained under-delivery; the trigger and its guards stay in the app.

### Multiview tiles

- Tiles open up to each provider's connection limit, the main counted first. A tile refused for capacity waits and is tried again when a slot frees; a failed tile retries after 5, 15 and 45 s (`LIVE_TILE_MAIN_RETRY_MS`).
- `setMultiviewFrameHold(held)` pauses frame grabs while tiles are set.
- `LiveChannels.resolve` takes an optional `allowOpen(originKey)`, asked before the source is opened.

## 1.6.0

- Requires `@keiver/tomo-engine` 1.8.0 or later, whose `LIVE_BUFFER_SECONDS` (2) is the first start step.

### Hardware tuners

- A channel only a hardware tuner carries opens only to play it. `resolveOrigin` may answer `"tuner"` (the app's `LiveChannels` contract); for such a channel the sampler never grabs a picture, the focused card warms no preview, and the ring warms no neighbour and keeps none the player left. `noteTunerChannel`, `isTunerChannel`, `tunerChannelKnown`, `clearTunerChannels` (cleared by `clearLiveFrames`).
- `refreshLiveFrameWhilePlaying(channelId, sessionUrl)`: a playing tuner channel's card picture is read from the player's own engine session, now and every `LIVE_FRAME_REFRESH_MS`, never from a second tuner open. A channel not yet known to be a tuner is checked again after `LIVE_FRAME_TUNER_UNKNOWN_RETRY_MS` (5 s). A tuner card no longer holds back the rows partly on screen.

### Multiview

- `setLiveTiles(channelIds, { chosen })`: the main tile opens as the player opens a channel, at playback priority. The other tiles open at preview priority without a server open, one a second. A channel in `chosen` (a spot the viewer filled) opens on the server as the player would, a hardware tuner included, and is never skipped as unavailable.
- `setLiveTiles(channelIds, { mainInPlayer: true })`: the app's player plays the main, so only the other channels are tiles. A main tile already open is kept `LIVE_TILE_HANDOFF_GRACE_MS` for the player to take, then ended, and a main on a one-connection playlist provider still keeps the sampler off that provider. The player holds playback as `MULTIVIEW_PLAYBACK_OWNER`, under which the tiles and the sampler keep running; any other owner still stops them (`isPlaybackHeldBesides`).
- A secondary tile falls back to its clip and picture when its provider has no room (a refusal, a known limit of 1, or 2 beside the main), when its reading takes longer than the segment plays (furthest tile first, one per `LIVE_TILE_DROP_SPACING_MS`), on a memory warning, or when its player fails (`noteLiveTileFailed`). A main tile on a one-connection provider keeps the sampler off that provider (`setLiveFrameOriginHold`). A limit set or lifted while the tiles are open applies at once: the hold follows it and the other tiles open or fall back to their clips. A main tile that fails to open is tried again after each of `LIVE_TILE_MAIN_RETRY_MS` (5, 15 and 45 seconds); `liveTileFailed` reports it meanwhile.
- The player takes the main tile's session with `takeLiveTile` and hands it back with `retainLiveTile`. Also `liveTileUrl`, `liveTileUnavailable`, `subscribeLiveTiles`, `liveTilesVersion`.
- Layouts: `MULTIVIEW_LAYOUTS`, `multiviewCut`, `multiviewSpots(layout, space)`, `multiviewStripCard`, `multiviewSpotCount`, `multiviewLiveCount`, `multiviewFeatured`, `multiviewChannels(list, mainId, count, skip)`, `keepMultiviewOrder`. Six fixed layouts cut a 16:9 box into a grid of 16:9 cells, each spot a square block of cells, so no picture is cropped: up to four live spots first, then the viewer's picture spots, and a strip row in four of them. The box is the largest the space holds, with a `gap` line between spots and none at its edges. `multiviewFit(layout, space)` fits the same spots to a space of any shape: a space taller than wide gets a tall cut with the spots stacked, a space wider than the cut becomes one grid of group cards with the cut in its top-left block and at least one column of cards beside it, the cards filling every cell the spots leave, and otherwise the group runs in rows below; `multiviewGroupCard`, `multiviewGroupCount` and `multiviewGroupRows` place and count the group's cards.
- `LiveClipView` takes `live`, `muted`, `onFailed` and `onPlaying`: a live tile plays an engine session through `LowLatencyPlayerAsset`, with sound only when unmuted, and `onPlaying` reports `{ playing }` as its player's `timeControlStatus` enters or leaves `.playing`. The `LiveClip` pod depends on `TomoEngine`.
- The `multiview` surface for the sampler, and `startChannelSession`, which opens a channel's session for previews and tiles.

### Start and recovery

- Start buffer steps, `LIVE_START_STEPS` (2, 6, then 15 s). `noteLiveStall(channelId, playedMs)` steps a channel up after a stall within `LIVE_POOR_START_WINDOW_MS` (60 s) of its first picture and returns how long to hold the picture. `noteLiveCleanStart(channelId)` steps it back down after a clean minute. `liveStartBufferSeconds(channelId)` is the buffer its next session uses. Kept in memory until the app quits. `LivePlayback` waits for the channel's step, at most 20 s past it.
- `LivePlayback`'s start wait passes at once for a session serving low-latency HLS (`startBufferedSeconds`), since the engine holds back its own first answer.
- `planLiveRecovery` takes `played`: a channel that hasn't played since the viewer chose it stops after `LIVE_UNPLAYED_REOPENS` (4) reopens instead of reopening every 5 s. `LiveDropCounter.played` carries it.
- External guide log lines name the guide's host and port (`originKeyOf`), never its URL, which can contain the provider's username and password.

## 1.5.0

- `providerStreamsInUse(streamUrl, headers?)`: an Xtream-style provider's own count of the streams the account holds and allows (`active_cons`, `max_connections` from its `player_api.php`), read with no stream opened; null for a stream URL that names no account or a provider without that API. `providerApiUrl(streamUrl)` builds the API address from `/live/{user}/{pass}/{id}` or `/{user}/{pass}/{id}`.
- The frame sampler leaves out a card whose provider a recording holds (`originHeld`) and reads it once the hold ends. The focused card's preview does not start on such a provider, and `isPermanentLiveFailure` takes the engine's recording hold (`isRecordingHoldFailure`) as permanent, so a held channel is not opened again.
- On a provider set to one connection (`originConnectionLimit` is 1), the ring resolves and starts no neighbour and keeps no channel the player left, so nothing takes the slot the next channel opens on, through the server or straight from the provider. `channelOnOneConnection(channelId)` reads that off the channel's playlist row.
- `planLiveRecovery`, `liveReopenCount`, `isPermanentLiveFailure`, `LIVE_REOPEN_DELAYS_MS` and `LIVE_RECOVERY_RESET_MS`: a dropped channel opens again after 0.5, 1, 2, 4, then 5 s for as long as the viewer stays on it, counted from zero once it has been playing 60 s since it last started, and stops only on a failure no open fixes.
- `LiveDropCounter` (`notePlaying()` starts the playback clock a drop is measured against) and `watchLiveSession(token, drops, { onReopening, onReopened, onEnded })`: a live session followed for its whole life, its in-session reopens and the failure that ends it, with the recovery decision.
- `LivePlayback`: one channel's play. `play(channelId, { onUrl, onState, onDrop, onEnded, startSession, prepare, onOpened }, { opened })` runs it whole: a ring or preview session taken over, else the channel opened (`openChannel`) and its session started, the app's `prepare` step before each bind (`false` ends the play with no bind), each drop answered after the planned wait with a new URL, until `stop()`, `release(keepHot)` or a failure no open fixes (the `isPermanent` dep adds the app's own); `fail(message, permanent, decided, cause)` is the player's own error, and `state` is `idle`, `opening`, `buffering`, `playing`, `reopening` or `failed`. The steps underneath are public for an app with its own between them: `open(channelId, current)` (nothing opened or left open for an attempt the viewer left, and a newer attempt's ring session left running), `acquire`, `takeAdopted`, `opened`, `abandon`, `bind`, `drop`, `retryDelayMs`, `reopenAfterWait`, `cancelWait`, and `release`, which hands a channel that played to the ring or closes it.
- `channelOrigin` gains the origin rules from the app: `splitPipeHeaders`, `originKeyOf`, `mergeOriginHeaders`, `drmKeyFormat`, `dashProtection`, `manifestDrm`, `originReach`, `isOriginLaneAvailable` and `resetOriginReach`.
- `@keiver/tomo-engine` 1.4.0 or later, for `subscribeEngineLive` and the live start buffer.

## 1.4.0

- A ring neighbour the engine ended for its provider's budget (`isConnectionBudgetFailure`) is released without the ten-minute cold mark a dead channel gets, so it heats again the next time a connection is spare.
- Channel health no longer strikes a channel for HTTP errors other than 404, including 400: the engine reports those as `refused`, which does not count as evidence the channel is down. Two 404 open failures still count for a down verdict.
- `playlistOrigins()`: every provider host across the sources in first-seen order, with how many channels read it and which sources list it, so a limit set per source reaches every host that source reads.
- Every card fights for its clip, with timed backoff from its second failure in a row. One deadline, `LIVE_FRAME_DEADLINE_S` (15 s), for every grab; `LIVE_FRAME_COLD_DEADLINE_S` is gone. A grab the provider turned away for its whole fight (the engine's `refused` answer) or that found no connection spare (`busy`) strikes no channel: it counts as a failure of the card, so the card goes behind the cards that never failed, and a grab served by the provider makes its refused cards due again, each at its last try, their failure count kept. A card with a picture and no clip stays due, behind the cards with no picture (`clipAsked` is gone); a grab that brings pictures and no clip counts as a failure of the card, so a channel too slow for its clip waits the ladder from the second. `LIVE_FRAME_REFUSED_REST_MS`, `LIVE_FRAME_REFUSED_REST_CAP_MS` and `LIVE_FRAME_BUSY_WAIT_MS` are gone.
- A card's first failure costs it no wait, only its place in line: it is due at its last try, behind the never-failed cards and the refreshes due before it, never at the front; from the second in a row it waits `LIVE_FRAME_RETRY_MS`, doubling to the cap. `LIVE_FRAME_RETRY_FIRST_MS` is gone.
- `noteChannelOpenFailure(channelId, failure, ended)`: an open the origin admitted and ended itself (the engine's `ended`) strikes the channel like a definitive HTTP refusal, two for a down verdict. A channel judged down reads only once every other card in view is done, is never put first by focus, and gets no preview; a burst still redeems it.
- Only a grab the origin served makes its refused siblings due again; an open admitted and never served (`reason: "open"`) brings nothing back.
- The focused card's preview warms once the card has a picture (at the dwell when it already has one, else when its grab serves), never beside an unserved grab of the same channel.
- Among the cards due now: no picture before no clip, never-failed before failed, the one that tried longest ago first, then nearest the focused row.
- The card focused past the dwell reads before any other while its burst is older than `LIVE_FRAME_FOCUS_REFRESH_MS`: the dwell stops the grab of any other card, and while it is read only a card known to read another provider reads beside it; the others read while it is fresh or while it waits out a failure.
- `setLiveFrameViewable(surface, channelIds, partlyShownIds)` takes the rows only partly on screen: they are read once no whole row is reading, due for its picture or clip, or due its refresh, and a whole row waiting out a failure holds none of them back.
- The Mac Catalyst app plays up to 48 clips at once: the player pool checked `isiOSAppOnMac`, which only an iPad app on a Mac reports, and capped the Catalyst build at 16. It checks `isMacCatalystApp`, which both report.
- A clip player is one `AVPlayer` item sought back to its start at each end, no `AVPlayerLooper`: the looper's item churn logged a CoreMedia `signalled err` line per seam and six per clip swap (measured on a Mac, 30 players flooded the unified log until the system quarantined the process); the one-item loop logs none per seam and two per swap. The newer clip still takes over at the seam.
- `@keiver/tomo-engine` 1.3.0 or later, for `isConnectionBudgetFailure` and the grab's `refused` answer.

## 1.3.0

- A playlist channel carries its archive and its guide shift: `catchup` (`type`, `source`, `days`) and `tvgShift` on `PlaylistChannel`, each value the channel's own over the playlist header's, and absent when neither declares one. `playlistChannelFromEntry(entry, id, header?)` takes the header; `enginePlaylistRows` passes it.
- Guide and playlist downloads give the link to playback, and no read waits on the network while `setPlaybackHold` is held. A read gets the copy on disk at once, or `PlaybackHoldError` when there is none. The download it needs (stale, forced, or missing) runs once the hold has been free for 2 s. A caller already waiting on a download when playback starts gets the copy, or `PlaybackHoldError`, at that moment.
- A download running when playback starts pauses at once and resumes from its bytes after, or starts over when the server gave no resume data. A pause sent before the task reported bytes can reach native before the task exists, so it is sent again at the first bytes seen during the hold; when the first one had taken, that second pause can cost the resume data and a restart after playback.
- `onGuideFileRefreshed(listener)` and `onPlaylistFileRefreshed(listener)` run with the URL once a download that playback held back has finished. An open guide is tied to the file it was parsed from and reopens when a newer file is on disk; a guide asked for during playback opens once its file downloads, and `subscribeGuideRefreshed(listener)` tells screens to read again. A playlist read before the newer file reloads on the next `syncPlaylistSources`, and a sync that arrives while the old file is still being read loads the playlist once more after it.
- A guide whose file has not downloaded yet reports `paused` during playback and `waiting` after it; a playlist reports `waiting`. Neither counts as a failure, so no backoff delays the next read.
- `cachedGuideFile` and `cachedPlaylistFile` take `headers`; `enginePlaylistRows` sends the source's headers with the download, not only the parse.
- On a memory warning every open guide is closed (one being read closes when the read ends) and opens again at the next read. The "External guide loaded" log line adds app memory before the load and at its peak.
- `configureLive({ guideChannels })`: the app lists every channel it can ask a guide about (`GuideChannelCandidate`: `channelId`, tvg keys, and every name it asks by), and a guide keeps only those channels' programmes. A read asking about a channel or name the list lacks opens the guide again with it added, and later loads keep it. Without the list, or when it answers null, a guide keeps every channel. The log line adds `appChannels`, `unmatchedSkipped` and `passes`.
- `expo-file-system` 56.0.0 or later, for `File.createDownloadTask`.
- `@keiver/tomo-engine` 1.2.0 or later, for `loadGuide`'s channel list and its memory figures.

## 1.2.0

- Playlist channels: a channel table built from M3U playlists parsed on device (`syncPlaylistSources`, `playlistChannelById`, `playlistChannelsPage`, `playlistGroupList`, per-source statuses). Identity is the app's own; `enginePlaylistRows` is the stock loader over the engine's native store, paged 1000 entries per native call. A failed reload serves the last good rows and backs off.
- The guide file cache generalizes to playlists: `cachedPlaylistFile`, `playlistFileInfo`, `playlistCacheBytes`, `clearPlaylistFileCache`, the same atomic download, stale-on-failure and sweep rules in a `playlists/` folder.
- `fetchExternalAiring(urls, channels, atMs)`: the programme airing at a moment on each channel, read from the guides already open over it. It never opens a guide: one still loading, or whose window has passed, is skipped. `fetchExternalListingWindow` takes `{ openOnly: true }` for the same read over any window.

## 1.1.0

- `isPlaybackHeld(owner?)` answers for one owner, and `onPlaybackHoldChange` fires on every owner joining or leaving, so work can react to the video hold specifically while audio plays on.
- `liveFrameDueAt(channelId)`: when the sampler means to read a channel again. Listeners hear when a focus promotion or an unchanged verify moves it.
- A memory warning stops the live preview's warm session and cools the ring's neighbours; the playing session stays.
- One open guide per URL serves every window: a load takes the union of the open window and the asked one, and a retired guide's token closes when its last in-flight read ends.

## 1.0.1

- `searchExternalListings`: the guide sources' programmes in a window matching every word of a query, asked of each guide in order for the channels earlier guides did not pair, through the engine's `searchGuide`. Requires `@keiver/tomo-engine` 1.0.1.
- Peer dependency `expo-file-system` >= 19.0.0, the first version whose root exports `File`, `Paths` and `Directory`.

## 1.0.0

First release, extracted from Tomo TV.

- `configureLive`: the app's channels (resolve, open, close, engine session start, list changes) as the one injection point.
- Live ring: neighbours of the playing channel kept hot in the engine during a surf window, handed to the player on a flip.
- Live preview: the focused card's warm session, adopted by the player on play.
- Live frames: frame bursts and preview clips for the cards in view, one channel at a time, with backoff and a provider-cap rest.
- Channel health from the grabs' own outcomes, and the open-failure memo.
- XMLTV guide sources: on-disk cache keyed by URL, tvg-id then name matching, per-guide status.
- `LiveClip` Expo module: a muted looping clip view from a pool of preview players.
