# Product Decisions

Settled decisions: never re-propose them. `CLAUDE.md` imports this file, so it loads every session: keep it short.

## Player

- The phone player is the PRESENTED AVKit player. No custom controls, overlay buttons or lib patches for player behaviour. Player-adjacent UI goes between episodes (`components/up-next-interstitial.tsx`), never over the presentation.
- Never add hunks to `patches/react-native-video+*.patch` for player behaviour; editing an existing hunk needs a go. Stay on RNV 6.20.0 until v7's podspec gains `:tvos`.
- `showNotificationControls={!Platform.isTV}` in `components/player-host.tsx` is load-bearing for the AirPlay dialog.
- A presented `AVContentProposal` card has no JS dismissal: never arm it without a route that owns it.
- tvOS 26 info panel is a presented VC: dismiss it with `vc.dismiss`, never by flipping `showsPlaybackControls`.
- Audio-only PiP is impossible (AVKit gates on `hasVideo`). Dismissing the audio player keeps playing; the brief gap is accepted.

## Streaming and live TV

- If the link carries the original file (at least 1.2x its bitrate), never use a lower server quality or a server transcode. The Always level is the one exception.
- Always (Server transcoding) sends every video to the server, converted at its own picked quality or smaller, on any link; the device converts nothing. One setting, its pick stored apart from Transcoding Quality; no on-device SDR size setting beside it. Live TV is outside it, and a download keeps the quality picked in its own sheet (Original, 1080p, 720p or 480p).
- A hardware tuner (HDHomeRun behind Jellyfin, `isHardwareTunerSource`) opens only for the viewer playing a channel: never for a card picture, a focus preview, a ring neighbour or a multiview spot Tomo filled (a spot the viewer filled opens it like the player). Its card's picture comes off the playing session (`refreshLiveFrameWhilePlaying`). Issue 116.

## Jellyfin and downloads

- Never auto-logout on network failure. Recovery matches servers by stored `jellyfin_server_id`.
- Issue 73: explicit `Recursive=false` on every non-recursive `/Items` call. Shared library folders are unsupported by Jellyfin; no app-side scoping.
- Downloads are never removed by an auth/session event.

## tvOS UI

- tvOS screens never get a native `UINavigationBar`. Ship TV layout changes behind `!Platform.isTV` from the first commit.
- On tvOS never render an absolutely positioned view above focusables (react-native-tvos forces `isUserInteractionEnabled`, `pointerEvents` cannot opt out). Inset shadows go on the container.
- NativeTabs triggers are fully static: never flip `hidden` or `disabled` at runtime.

## Other

- Issue 76 (Touch Alternatives eats keys): no plist/defaults fix exists.
- No Apple Watch app.
