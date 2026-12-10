# App Store Metadata for TomoTV

**Last Updated:** December 7, 2026

## Quick Reference

**Category:** Deployment
**Keywords:** App Store, metadata, screenshots, description, keywords, ASO, privacy policy

Complete App Store metadata including app name, description, keywords, screenshots, privacy policy, and marketing copy.

## Related Documentation

- [`CLAUDE-tvos-icons.md`](./CLAUDE-tvos-icons.md) - Icon and Top Shelf asset generation

## Decisions of record (never re-propose)

- App Store screenshots: iPhone/iPad portrait only, tvOS landscape. 1320x2868 goes in the hidden 6.9" slot. Caption band: gold #FFC312, ink #2B1F05, Space Grotesk SemiBold.
- The name is "Tomo TV, an Open Media Player" since 3.0.0. App Review rejected "Tomo TV, a Jellyfin Client" under 4.1(c) (Mac 2.2.12) and the App Review Board upheld it (2026-12-08). No third-party brand (Jellyfin, Plex, Emby) goes in the name, subtitle or keywords; the description and promotional text may name them as what Tomo connects to.
- App Review Notes must be filled for any new platform submission; adding a platform is a new-app review.
- What's New: a few short lines, one user benefit each, in the viewer's words. No internals (engine, codecs, M3U/playlist, focus targets, row counts, timings) and no niche fixes; those stay in CHANGELOG.
- A new What's New line goes at the top of its version's notes, in every language: the English notes are each build's TestFlight What to Test, so testers read the latest change first.
- iOS 27 Generated Subtitles stay out of copy until approved.

---

## Store copy (data, not in this document)

The store copy that gets uploaded is data now, not paste blocks in this document.
It lives as JSON under `applestore/`, which the release pipeline reads and writes:

- `applestore/listing.json`: the stable listing per App Store locale (`en-US`,
  `de-DE`, `fr-FR`, `es-ES`, `ru`): name, subtitle, promotional text, keywords and
  description. One file, because these rarely change between releases.
- `applestore/whats-new/<version>.json`: one file per release, holding that
  version's What's New for every locale across macOS, iOS and tvOS. Prose is stored
  as arrays of lines, joined with a newline on read, so each bullet stays editable.
- `applestore/listing.schema.json` and `applestore/whats-new.schema.json` describe
  and validate those files.

`scripts/appstore/listing.mjs` is the one reader and writer: `readListing`,
`whatsNewVersions`, `writeWhatsNew`, `writePromotionalText`. `npm run meta:upload`
sends the copy to App Store Connect; `npm run notes` drafts the other languages
from the English; `npm run notes -- --show` prints the current version from the
JSON. The sections below are the editorial record: why each field reads the way it
does, the ASO rationale, the review notes and the per-release What's New history.
They explain the copy; the JSON is the copy.

Product nouns follow Jellyfin's own translations; platform nouns follow Apple's
localized pages. The localized copy wins over any English paraphrase.

## The listing as it stands

**Promotional text is hand-written in English and does not change per release.**
Apple opens every new version with the field empty; `npm run meta:upload` re-sends it.

The four translations come from the local model like the release notes do, but
only on request: `npm run notes -- --redo promo --write` after the English
changes. A plain run never rewrites notes already in the file, so an archive
cannot replace copy a reader has already passed over.

## App Name (30 characters max)

**Tomo TV, an Open Media Player**
(29 characters, from 3.0.0. Until then "Tomo TV, a Jellyfin Client", rejected under 4.1(c).)

Localized: de-DE "Tomo TV, freier Mediaplayer", fr-FR "Tomo TV, lecteur média libre",
es-ES "Tomo TV, un reproductor libre", ru "Tomo TV, открытый медиаплеер". "Free/libre" is
how those languages say open source. The English name carries the article "an"; Spanish
takes "un" and still fits (29). German "ein" (31) and French "un" (31) go one char over the
30 limit, and the article-less apposition is idiomatic in both, so they stay without it;
Russian has no indefinite article.

---

## Subtitle/Tagline (30 characters max)

**Movies, Live TV, Music, Books**
(29 characters)

The subtitle is indexed and the description is not, and the keyword field is
full, so this is the only place "live tv" and "books" become searchable. Live TV,
Music and Books are the three lanes the other Apple Jellyfin clients do not field;
Movies anchors the video side and the name carries TV. "4K HDR" went: every
AVPlayer client claims it, and through 2.2.6 it read as "Music in 4K HDR".

---

## Promotional Text (170 characters max)

**Free and open source, no ads, no account. Plays Live TV, 4K, Dolby Vision and Dolby Atmos in Apple's own player, and finds your Jellyfin server with nothing to type.**
(165 characters)

Was, through 2.1.0: "Play your Jellyfin library on Apple TV without a server
transcode. Dolby Atmos passes through untouched, surround stays surround. Just hit
play." Atmos is the deepest feature but the narrowest hook, and the description
carries it two sections down. Setup, the measured link and the system player are
what a stranger judges the app on before they own a single Atmos track.

Was, through 2.0: "Stream any video from your Jellyfin server. Automatic transcoding,
multi-audio switching, and subtitles. Just hit play. No codec headaches. Made for
Apple TV." Leading with transcoding described the app 2.0 replaced.

---

## Description (4,000 characters max)

Rewritten for 2.2.0 (3,385 characters). The description is NOT indexed for App
Store search, so its only job is conversion; Apple: "Don't add unnecessary
keywords to your description in an attempt to improve search results." Shape
follows Apple's stated ideal, "a concise, informative paragraph followed by a
short list of main features", and the first sentence carries the pitch because
that is all most people read before tapping more.

Tomo TV plays your Jellyfin library on Apple TV, iPhone, iPad and Mac. Your device plays the file itself: H.264 and HEVC in any container, including 4K, HDR10, HLG and Dolby Vision. Most other formats are converted on the device. Your server transcodes only when the connection is too slow or the device cannot play the file.

WHAT MAKES IT DIFFERENT

- Apple's own player, with AirPlay and Picture in Picture
- Dolby Atmos and lossless surround at original quality, on supported tracks
- Quality that adapts to your connection while you watch
- Downloads on iPhone, iPad and Mac, at original quality or a smaller size
- Disc subtitles (PGS, VobSub, DVB, XSUB) decoded on the device
- Live TV with a guide, channel groups, favorites and recordings

WHAT YOU GET

- Movies, shows, music, audiobooks, photos, books and comics
- Search across your library and Live TV
- Continue Watching in sync with your server, and Up Next between episodes
- Top Shelf on Apple TV with Continue Watching and your recent channels
- Skips intros, recaps, previews and commercials for you, when your server has the markers
- Audio tracks and subtitles you can switch while watching
- SyncPlay: watch together with others on your server
- Several servers and users, with no password to retype
- Sort & Filter, favorites and shuffle
- Themes you pick or make yourself

SET UP IN SECONDS

- Scan Network finds Jellyfin servers on your network
- Quick Connect signs you in from another Jellyfin app
- Or type just an IP

QUALITY

Auto measures your connection and starts at the best quality it can carry. Or set a limit from 480p to 4K. Server transcoding can be limited or turned off.

PRIVACY

No analytics, no tracking, no ads, no account with us. Your credentials stay in the device Keychain. Your library streams straight from your server to your device.

Tomo TV ships no media, channels, playlists or guides. It plays what your Jellyfin server and the sources you add provide, and you are responsible for having the right to access them.

Tomo TV is a free, open-source, independent client for Jellyfin and is not affiliated with or endorsed by the Jellyfin project. Jellyfin is a trademark of its respective owner.

Three claims were cut or corrected against code. "Ambient artwork backdrops while
you browse" was FALSE: components/ambient-background.tsx:48-49 ships one static
baked canvas, and the focus-driven artwork wash "was tried and pulled". "no
restart" on multi-audio holds only on the multi-audio HLS lane
(services/multiAudioLoader.ts:5-6); the fallback rebuilds via
RETRY_WITH_TRANSCODE (hooks/useVideoPlayback.ts:811-844). "background playback on
iPhone" understated it: services/audioQueuePlayer.ts:71 gates on Platform.OS ===
"ios", true on tvOS too.

Original-quality playback preserves supported Atmos and lossless surround.
Smaller server streams use up to stereo AAC; track availability does not
mean unchanged audio encoding. Adaptive sessions include eligible HDR files.
Do not claim that every file plays without server conversion.

---

## Keywords (100 characters max, comma-separated)

**downloads,server,nas,atmos,dolby,surround,hevc,mkv,subtitle,selfhosted,audiobook,comics,epub,4k,hdr**
(99 characters. 3.0.0: "player" went, the name carries it; "4k" and "hdr" took its space. German
and Russian keep "player"/"плеер": a 2026-12-08 search on Apple's API for "player" in the German store
returned none of the apps named only "...Mediaplayer", so the compound in the name does not cover it.
"dlna", "smb" and "iptv" were rejected: Tomo does not do the first two, and plays M3U only through the server.)

This field is a fifth of everything the app ranks on: the indexed surface is only
name (30) + subtitle (30) + keywords (100). The description, promotional text and
release notes are not indexed at all.

Keywords Strategy:

- "media", "server", "nas" (adjacent searches; kept separate rather than as the
  phrase "media server", since Apple combines terms across the fields anyway)
- "atmos", "dolby", "surround" (the formats the app actually preserves; the audience
  searching for a Jellyfin client is the audience that knows what these mean)
- "codec", "hevc", "mkv" (technical users searching for solutions)
- "selfhosted", "audiobook", "subtitle", "downloads" (identity and use-case terms
  no competitor fields; "downloads" matches the singular too)

Nothing here repeats a word in the app name or subtitle. Rule: never spend the
field on a term already carried by "Tomo TV, an Open Media Player" or "Movies, Live TV,
Music, Books".

Changed for 2.2.0: dropped "jellyfin" (already in the NAME, 9 wasted characters),
"tv" (also in the name, 3), "movie" (the subtitle carries "Movies" and Apple
matches singular/plural, 6), "video" and "plex". Added "mkv", "subtitle",
"selfhosted", "audiobook", "downloads".

"downloads" took the slot "streaming" held. Of the fourteen terms it was the only
one with no rationale written down, the name and subtitle do not carry it either,
and a generic high-competition word is the one a small app has least chance of
ranking on. "offline" was the alternative and fits in 97 characters; "downloads"
uses all 99 and matches the singular, so it covers both searches.

"plex" is gone on compliance, not taste. Guideline 2.3.7 bars packing metadata
with "trademarked terms, popular app names", and Apple "may modify inappropriate
keywords at any time". Competitor spillover you cannot rely on is not worth a
standing rejection vector. "atmos" and "dolby" stay: trademarked, but describing a
real capability rather than gaming the system, and already through review.

Through 2.1.0 this line read:
`jellyfin,media,player,video,streaming,plex,server,nas,atmos,dolby,surround,hevc,movie,tv,codec`
Through 2.0:
`jellyfin,media,player,video,streaming,plex,server,nas,local,transcode,hevc,movie,tv,remote,codec`

---

## What's New (4,000 characters max)

### Version 2.2.5

2.2.5 build 11 (commit be7a984) was published on iOS and tvOS on 2026-09-09. It followed
2.2.3 (released 2026-09-07), so these notes cover 2.2.4 and 2.2.5 on top of it; 2.2.4
changed the icon only. One text
per platform: the HEVC line names the Apple TV HD on tvOS, and Diagnostics on tvOS has
Send to iPhone and no Copy, so its line ends differently. SyncPlay is one line, Jellyfin
users know the feature; the Settings tab badge is iPhone and iPad only and is not
mentioned. The Streaming Quality tick is not mentioned.

iOS:

- SyncPlay: watch together with everyone on your Jellyfin server, in sync
- 10-bit HEVC films play again on devices without an HEVC decoder, converted on the device or by the server instead of failing to start
- A film taller than your device's decoder can handle is converted rather than left to stutter
- Opening a large file no longer holds the app until its playlists arrive
- Posters taken from a file skip fades and black frames and keep the right colours
- HDR films now play when the server converts them
- Large films on a slow connection no longer fall back to server conversion
- Diagnostics is a structured document with the device, the OS and what it decodes, ready to paste into a bug report

tvOS:

- SyncPlay: watch together with everyone on your Jellyfin server, in sync
- Apple TV HD plays 10-bit HEVC films again, converted on the device or by the server instead of failing to start
- A film taller than the Apple TV's decoder can handle is converted rather than left to stutter
- Opening a large file no longer holds the app until its playlists arrive
- Posters taken from a file skip fades and black frames and keep the right colours
- HDR films now play when the server converts them
- Large films on a slow connection no longer fall back to server conversion
- Diagnostics is a structured document with the device, the OS and what it decodes, ready to send to your iPhone

### Version 2.2.3

Went live 2026-09-07 with this text, recovered from the store by iTunes lookup on
2026-09-08 because it was never recorded here. 2.2.1 and 2.2.2 were not released, so
it covers both plus 2.2.3. Only one text was recovered; whether tvOS carried a different
one is not known.

- 10-bit HEVC now plays on devices that cannot decode it, re-encoded on the device instead of failing with "Unable to Play"
- AV1 plays on the device instead of asking the server to transcode it
- Resuming and scrubbing start in seconds instead of stalling, then dropping to server quality
- Better playback on slow connections: the app checks the server can keep up before leaning on it
- Watched and resume marks update right away
- Diagnostics your Apple TV sends arrive as a row in Settings, not a popup, and swipe to email or remove

### Version 2.2.1

Never released: 2.2.3 went live over 2.2.0 and carried this work. Written when the store
had 2.2.0 (confirmed 2026-08-31 by iTunes lookup on trackId 6755077888, released
2026-08-28), so these notes cover only what this build adds on top of it. One text per platform again: the keyboard, the photo viewer's zoom
and share, the artwork card and the mini player are all absent from tvOS, which
leaves chapters, Diagnostics, the quality note and the two photo fixes there.
Diagnostics has no Copy button on tvOS (app/diagnostics.tsx gates it on IS_TV),
so the tvOS line drops the bug-report sentence.

iOS:

- Pinch to zoom a photo, double tap to zoom to the spot you touched or back out, and share one from its info panel
- Drag left or right to change photo, with no side taps to fight the drag, and drag down to close the viewer
- The photo viewer's close and slideshow are one glass control that opens them out of itself
- Photos open the one you actually picked, from an info panel or from the New, Favorites and Search shelves
- Show in Folder arrives with the item on screen and selected instead of scrolling to it later
- Hardware keyboard on the Mac: space and Return play and pause, the arrow keys seek fifteen seconds, and a double click on a video fills the frame
- The music player's artwork is a rounded card over a wash of itself, clear of the transport bar in any window
- The mini player's skips dim at the ends of the queue, and a press on Pause no longer lands on Next
- Diagnostics, in Settings under About Tomo TV: what the engine did on the last playback, the lane it chose and why it declined a file, the streams your server described, every error, and the version. Copy it into a bug report. Only the last session is kept and it never leaves the device
- The streaming quality rows read as ceilings, Up to 1080p, with a note on when a ceiling applies: a slow connection, or a file the server has to convert

tvOS:

- Chapters: a film or episode with markers lists them in the player's info panel, and picking one jumps there (#71)
- Photos open the one you actually picked, from an info panel or from the New, Favorites and Search shelves
- Show in Folder arrives with the item on screen and selected instead of scrolling to it later
- Diagnostics, in Settings under About Tomo TV: what the engine did on the last playback, the lane it chose and why it declined a file, the streams your server described, every error, and the version. Only the last session is kept and it never leaves the device
- The streaming quality rows read as ceilings, Up to 1080p, with a note on when a ceiling applies: a slow connection, or a file the server has to convert

#71 is the chapters request. #72 is the Mac hardware keyboard request.

### Version 2.2.0

2.1.1 was pulled from review and its work ships here. The store has 2.1.0, whose notes
already covered the engine, Atmos, the music player, Up Next, skip pills, image
subtitles, saved sign-ins, long-press and subtitle memory, so nothing here repeats them.
One text per platform, because Downloads and the mini player are iOS only
(paths.ts downloadsSupported, audio-mini-player.tsx renders null on tvOS) and the
music-keeps-playing fix is tvOS only.

iOS:

- Downloads: keep an item or a whole folder on the device and play it without the server; offline progress syncs back
- Dolby Vision plays as Dolby Vision, dual-layer discs included
- A mini player keeps music going while you browse, and songs show disc and track instead of S1E1 (#68)
- Folders open in a real navigation bar
- Long-press a search result for its info panel and play it with your place and a queue
- Better handling of playlists with more than 500 items

tvOS:

- Dolby Vision plays as Dolby Vision, dual-layer discs included
- Music keeps playing when you leave the player, and songs show disc and track instead of S1E1 (#68)
- Long-press a search result for its info panel and play it with your place and a queue
- Library tiles say what they count: episodes, tracks, photos
- Better handling of playlists with more than 500 items

#68 is the issue that reported the S1E1 badge and the music stopping on Back.

The Dolby Vision line avoids "profile 7", which means nothing to a buyer, and
covers every profile rather than the dual-layer case alone: 2.1.0 declared no
Dolby Vision at all, so all of it is new here. Device verified (f49dc69). Nothing
claims Apple TV bitstreams TrueHD or DTS, which no app can do.

Cut as too small to read: the quality ladder in Settings, artwork crop anchoring,
reversible Clear Progress, the Library tab's Loading label.

### Version 2.1.0

Live. Listing copy entered 2026-08-19.

- Far more video plays right on your device: DivX 3, Theora, DV, Cinepak, H.266 and others
- Dolby Atmos passes through untouched, and TrueHD, DTS and other surround keep full quality, every channel intact
- Music and audiobooks open in a new native player: gapless, background playback on iPhone, Lock Screen controls
- Up Next: the next episode appears over the credits with a countdown, plus a new tab to jump anywhere in the queue
- Skip Intro and Skip Credits on Apple TV when your server provides segment markers
- Picture subtitles from disc rips now play in the native player, no server re-encode
- Saved sign-ins: pick a server and continue as your user, no password retyped
- Long-press any card for an info panel: details, Resume with progress, Favorite, watched
- Your subtitle choice follows you from episode to episode

### Version 1.3.1

**4K Support**

**New Features:**
• 4K (2160p) transcoding: stream in Ultra HD quality
• Per-preset H.264 levels for optimal encoding (level 5.1 for 4K)

**Improvements:**
• Updated quality selector with 5 presets (480p through 4K)

---

### Version 1.3.0

**Quick Connect, Sign-In & Continue Watching**

**New Features:**
• Quick Connect: sign in with a code from any Jellyfin device
• Username & password sign-in
• Continue watching: resume where you left off

**Improvements:**
• Larger text for better readability on TV
• Scrolling titles on cards for long names
• Refined settings layout

---

### Version 1.2.0

**Queue Playback, Multi-Audio & Subtitles**

**New Features:**
• Play next queue: videos queue up and auto-continue so you can keep watching
• Up next overlay with progress bar shows what's coming
• Seamless multi-audio track switching during playback
• Subtitle support: external (.srt) and embedded tracks with native tvOS picker
• Native audio player improvements
• Updated app icons

**Improvements:**
• Enhanced tvOS focus and navigation reliability
• Faster native search loading
• UI and stability fixes

---

### Version 1.1.1

**Stability & Polish**

**Improvements:**
• Updated expo-tvos-search to v1.3.1 with improved native search integration
• Removed deprecated UI code for better performance
• Updated settings screen for improved reliability
• Documentation updates for developers
• Minor bug fixes and optimizations

---

### Version 1.1.0

**Demo Mode & Playlist Support**

**New Features:**
• Demo mode - Try TomoTV instantly with Jellyfin's official demo server (no setup required)
• Full playlist support - Browse and play videos from your Jellyfin playlists
• One-tap demo connection in Settings for instant testing
• Navigate into playlists just like folders with breadcrumb navigation

**Technical:**
• Auto-fetched demo credentials from Jellyfin's public demo server
• Added playlist-specific API endpoint for proper Jellyfin integration
• Improved folder type detection for UserView and Playlist types
• Enhanced error handling for demo server connectivity

---

### Version 1.0.8

**Audio Playback Support**

**New Features:**
• Audio files now visible when browsing folders in your library
• Audio files auto-play when selected, consistent with video behavior
• Dedicated audio player UI with play/pause controls

**Improvements:**
• Play/pause button auto-focuses on Apple TV remote
• TV remote select button and play/pause button toggle playback
• Improved button styling and visibility in audio player

---

### Version 1.0.7

**Stability & Polish**

**Improvements:**
• Native tvOS search now shows error alerts when connection fails
• Debug Info screen now protects your API key (shows only last 4 characters)
• Improved logging throughout the app for better debugging
• Cleaner validation flow for server settings

**Bug Fixes:**
• Fixed silent failures in tvOS native search
• Improved error recovery during search operations

---

### Version 1.0.6

**Folder Navigation & UI Improvements**

**New Features:**
• Folder navigation - browse your library by folders with breadcrumb trail
• Back button in grid for easy parent folder navigation
• Redesigned Help screen - clean landing page with QR code to documentation

**Improvements:**
• New unified dark background (#1C1C1E) across all screens
• Removed animations for smoother folder navigation
• Better focus feedback with instant border highlights
• Settings sections now have elevated card styling

**Bug Fixes:**
• Fixed jumpiness when switching folders
• Fixed animation lag on app startup

---

### Version 1.0.5

**Initial Release - Welcome to TomoTV!**

We're excited to bring you the first release of TomoTV, built from the ground up for Apple TV and Jellyfin.

**What's Included:**
• Automatic codec detection and transcoding
• 4 quality presets (480p, 540p, 720p, 1080p)
• Library browsing with infinite scroll
• Remote search with live results
• Autoplay playlist (continuous video playback)
• Subtitle support (external tracks embedded automatically)
• Secure on-device credential storage
• Comprehensive help section with troubleshooting
• Native Apple TV remote support

**Known Limitations (Coming Soon):**
• Resume playback - currently starts from beginning
• Watch history tracking
• Video metadata display (year, rating, plot)
• Continue watching section

We built TomoTV to solve one major problem: codec compatibility on Apple TV. If you've ever gotten a black screen or "cannot play" error with your Jellyfin videos, TomoTV handles it automatically.

**Feedback Welcome:**
This is our first release, and we'd love to hear from you. Visit our support page to share suggestions or report issues.

Thank you for supporting independent development!

---

## App Store Categories

**Category (live listing 2026-08-19):** Entertainment
(The public listing shows one category; the old note here claimed Photo & Video primary, which the listing does not.)

---

## Age Rating

**Rating:** 4+ (No objectionable content)

**Why 4+:**

- User-provided content (videos from user's own Jellyfin server)
- No in-app purchases or ads
- No data collection
- No social features or user-generated content beyond their own library

**Content Warnings:** None required
(App displays content from user's personal media server - similar to VLC or other media players)

---

## Privacy Policy, Support and Marketing URLs

All three ASC fields point at **https://keiver.dev/lab/tomotv**. The live page is
the content of record: its Privacy accordion covers no-analytics/Keychain/direct
streaming, Support covers contact + troubleshooting, and the body is the
marketing content. Keep the page's accordions in step with the app; source lives
at `keiver.dev/pages/lab/tomotv.tsx`.

---

## Copyright

**Seller line on the live listing (2026-08-19):** © Cubita Studio LLC
The repo's code license is separate: MIT, © 2025 Keiver Hernandez (LICENSE).

---

## App Store Screenshots Requirements

### Apple TV (Required if submitting tvOS app)

- **Size:** 3840x2160 pixels
- **Required:** 1-5 screenshots
- **Recommended:** 3-5 screenshots showing:
  1. Library grid view (with poster art)
  2. Video player with controls visible
  3. Settings screen (measured-link quality heading)
  4. Search screen with results
  5. Long-press info panel or Filters
     Current set lives in `applestore/`.

### iPhone (if applicable)

- **6.9" slot (hidden behind Media Manager):** 1320x2868 pixels, mask off via ScreenShotUseMask
- **Required:** 1-10 screenshots

### iPad (if applicable)

- **13" Display:** 2064x2752 pixels
- **Required:** 1-10 screenshots

### Mac

- **Size:** 2880x1800 pixels, from the manual captures in `applestore/captures/mac/`
- **Required:** 1-10 screenshots

---

## App Preview Video (Optional, none shipped yet)

15-30 seconds: browse, press play, playback opens instantly, end on the icon and
the live name "Tomo TV, an Open Media Player". 1920x1080 for Apple TV, H.264 or
HEVC, M4V/MP4/MOV, max 500 MB.

---

## App Store Review Notes (For Apple Reviewers)

Sent 2026-08-09 as the Resolution Center reply to the iOS 2.0.0 Guideline 2.1
information request (numbered to match Apple's seven questions), with the physical-device
recording attached; item 4 revised for 2.2.6, where the demo row became the Add Server placeholder. Also lives in App Review Information → Notes; adding a platform counts as a
new app submission, so that field is required for one.

```
1. SCREEN RECORDING
Attached, captured on a physical iPhone 17 Pro running iOS 27.0. It begins with launching the
app and shows: the iOS Local Network permission prompt with its purpose string, signing out,
automatic server discovery via local subnet scan, the connect screen with its one-tap demo
server row, username and password sign-in, library browsing with the Continue Watching row,
video playback in the native system player (close, AirPlay, and Picture in Picture controls),
library filters, the Help feature guide, and landscape support. The app has no account
registration and therefore no account deletion: it signs in to accounts that already exist on
the user's own server. No purchases or subscriptions, no user-generated content or social
features, no other permission prompts.

2. TESTED ON
iPhone 17 Pro, iOS 27.0 (physical device, via TestFlight). Apple TV 4K (1st generation),
tvOS 26.6 (physical device). An automated playback regression suite also runs on the iOS and
tvOS Simulators.

3. PURPOSE AND TARGET AUDIENCE
Tomo TV is a client for Jellyfin, the open-source self-hosted media server. Its audience is
people who already run a Jellyfin server on their own hardware and store their own media on it.
It solves codec compatibility: Apple devices reject many container/codec combinations, and the
usual workaround is slow, lossy server-side transcoding. Tomo TV repackages the original file
into HLS on the device, so video plays at original quality with no server load, falling back to
server transcoding only when the source requires it. The app ships no content of its own.

4. SETUP AND ACCESS
No login credentials are needed to review the app. A fresh install opens on a "Who's watching?"
screen; tap Demo to sign into the Tomo TV demo server (tomotv.cubita.studio, run by the
developer), a shared account with no password. Go on the empty Add Server field signs into it
too. It works over the public internet and needs no permissions. Its content is free to use: NASA and ESA space clips and photos,
public-domain chill beats by HoliznaCC0, public-domain books and Blender open movies (CC BY and CC BY-SA); each
item names its source and licence, and the demo account is reset every night. Any other Jellyfin
server works too (username and password or Jellyfin Quick Connect).

5. EXTERNAL SERVICES
Three, and no others: (1) the user's own Jellyfin server, at whatever address they enter; all
library, search, playback, progress, and subtitle requests go directly there. Live TV channels
from a tuner playlist the user added to that server play from, and read their playlist and guide
at, the addresses that server lists. (2) tomotv.cubita.studio, the developer's demo server, only
in demo mode. (3) LRCLIB (lrclib.net), a
public lyrics database: when the user's server has no lyrics for a song, the app sends the song's
artist, title and length to find them; "Find missing lyrics" in Settings turns this off. No
analytics, crash reporting, advertising or tracking SDKs, payment
processors, AI services, or other third-party metadata providers, other than Apple's
own built-in App Store analytics and crash reporting. Credentials are
stored only in the device Keychain. Media processing (remuxing and transcoding) happens on the
device using bundled open-source libraries (FFmpeg).

6. REGIONAL DIFFERENCES
None. The app functions identically in all regions. No geo-gating, no region-specific features
or content.

7. REGULATED INDUSTRY / PROTECTED THIRD-PARTY MATERIAL
Not applicable. Tomo TV ships no media content; the developer's demo server hosts only the demo
library described in item 4, each item with its source and licence. It is an independent client for the
open-source Jellyfin media server, not affiliated with the Jellyfin project; the name describes
compatibility. All media comes from the user's own self-hosted server, the same model as VLC or
the official Jellyfin client. The demo server's library is public domain and Creative Commons
material.
```

Demo mode lives in `services/jellyfin/demo.ts`. Its entry points are the Demo face on the Who's
watching screen (`components/settings/WhoIsWatchingScreen.tsx`, shown while no account is saved),
the Add Server placeholder in `components/settings/AddServerRow.tsx` (Go on the empty field) and
"Try Demo Server" in `app/(tabs)/search.tsx`. The server side (libraries, the `demo` user, the nightly reset, the
login disclaimer) is run outside this repo.

---

## Build Number & Version Notes

**Live version:** 2.2.16, published 2026-12-04 (iTunes lookup, read 2026-12-09).
**Local version:** 3.0.0, build 60 in app.json.
Check App Store Connect for the last uploaded build before choosing the next number.
**Build Number:** stamped into app.json by `npm run archive -- <buildNumber>`

**Version Naming Convention Going Forward:**

- 1.0.x - Bug fixes, minor tweaks
- 1.x.0 - New features (resume playback, metadata, etc.)
- x.0.0 - Major updates (UI overhaul, new platforms)

---

## Localization

**Current:** English, German, French and Spanish since 2.2.6, and Russian since 2.2.17, following the device language
(`services/i18n`). The store's Languages line comes from the `.lproj` folders in the binary,
not from the listing: `expo.locales` in `app.json` writes one per language at prebuild. A new
language needs an entry there as well as its catalogue. Measured 2026-11-03: Apple's Developer.app
has no `CFBundleLocalizations` and its store languages match its `.lproj` folders exactly.

**Priority languages for a future release:**

1. Japanese (ja)
2. Portuguese (pt-BR)

---

## Accessibility

The Accessibility Nutrition Labels are App Store Connect data, one declaration per device. They go
live the moment they are published, not with a version. `scripts/appstore/accessibility.json` holds
the answers for each device (iPhone, iPad, Mac, Apple TV) and is edited only when the app's
accessibility support changes. `npm run archive -- <build> --upload` makes the store match it; usage and the manual
commands are in `docs/RELEASING.md` ("Accessibility labels"). Apple's evaluation criteria decide
each value: a feature is true only when every common task works with it on that device.

---

## App Store Optimization (ASO) Strategy

**Primary Goal:** Reach Jellyfin users searching for Apple TV clients

**Target Search Terms:**

1. "jellyfin apple tv" (exact match - high intent)
2. "jellyfin player" (broad)
3. "media server apple tv" (adjacent - Plex users)
4. "video player apple tv" (broad - general market)
5. "dolby atmos apple tv" (specific - the users who notice when it is missing)

**Competitive Positioning:**

- Advantage: an on-device engine that plays H.264/HEVC from any container without a
  server transcode, Dolby passthrough with Atmos intact, and lossless carriage of
  TrueHD/DTS-HD MA/PCM/FLAC up to 7.1 and 24-bit
- Parity, not advantage: Apple TV cannot bitstream TrueHD or DTS in ANY app, so
  never imply otherwise
- Advantage (2.1): image subtitles (PGS, DVD/VobSub, DVB, XSUB) decode on the device and draw over the native player, so those files keep stream copy instead of forcing a server transcode

The old line here read "Disadvantage: Missing resume playback, metadata", which was
stale by years: resume, Continue Watching, Top Shelf and binge queueing all ship.

**Conversion Strategy:**

- Lead with playing files untouched, not with transcoding: 2.0 made the server
  transcode the exception, so selling the transcode sells the old product
- Emphasize Apple TV optimization (native feel)
- Name the formats (Atmos, TrueHD, DTS-HD MA, 7.1, 24-bit): the audience searching
  for a Jellyfin client is the audience that knows what those mean
- Show quality presets (control over experience)

---

## Character Count Summary

| Field            | Limit | Current   | Status |
| ---------------- | ----- | --------- | ------ |
| App Name         | 30    | 26        | ✅     |
| Subtitle         | 30    | 29        | ✅     |
| Promotional Text | 170   | 165       | ✅     |
| Description      | 4,000 | 2,177     | ✅     |
| Keywords         | 100   | 99        | ✅     |
| What's New 3.0.0 | 4,000 | 936 / 577 | ✅     |

Counts use the English notes; What's New is iOS / tvOS.
Keywords are counted in UTF-8 bytes; other fields use Unicode characters.

Only 160 of these characters are indexed for search: App Name, Subtitle and
Keywords. Description, Promotional Text and What's New contribute nothing to
ranking and exist to convert.

---

## Per-Submission Checklist

Done once and still valid:

- [x] Landing page at `https://keiver.dev/lab/tomotv` (Privacy Policy, Support, Marketing URL)
- [x] Icons generated at prebuild by `tvos-assets/plugin`
- [x] Export compliance: `usesNonExemptEncryption: false` in app.json

Regenerated by `npm run shots` from `applestore/captures/`:

- [x] tvOS screenshots, eight at 3840x2160
- [x] iPhone screenshots, nine at 1320x2868 in the 6.9" slot
- [x] iPad screenshots, nine at 2064x2752
- [x] Mac screenshots, nine at 2880x1800, from the manual captures in `applestore/captures/mac/`

Every submission:

- [ ] Bump build number via `npm run archive -- <n>`, reading the last used value off App Store Connect
- [ ] Fill App Review Information → Notes with the block above
- [ ] Physical-device screen recording if this is a platform's first submission
- [x] Update "What's New" for 3.0.0 in all five languages on iOS, tvOS and macOS
- [ ] Upload the approved 3.0.0 metadata and verify the draft matches

---

## Post-Launch Marketing

**Reddit:**

- r/jellyfin (main community)
- r/selfhosted
- r/AppleTV
- r/cordcutters

**Forums:**

- Jellyfin Community Forum
- Jellyfin Discord

**Messaging:**
"Built Tomo TV so a Jellyfin library plays in Apple's own player without the server transcoding: MKVs, Atmos passthrough, lossless surround, picture subtitles, all on the device. Free, open source, no ads, no tracking. Would love feedback from the community."
