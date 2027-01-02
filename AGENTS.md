# AGENTS.md

**TomoTV**: a Jellyfin client in React Native TVOS and Expo for Apple TV, iPhone, iPad and Mac Catalyst (macOS 13.4+). Playback runs on our own on-device engine (`packages/tomo-engine`), live TV on `packages/tomo-live` over it. The server transcodes only what the engine cannot take.

This is the only entry file for agent instructions, whatever the tool. Deeper notes are in `memories/`, listed under Reading.

## Communication

- Keep replies short: lead with the answer, give the evidence that matters, skip repeated background.
- Use concise prose and minimal Markdown, and avoid listicles.
- Use plain words.
- Answer the user before making changes, including when a new message arrives during ongoing work. A progress update is not an answer.
- Treat discussion as discussion until the user authorizes changes.
- Answer a question in prose, then stop.
- When reporting remaining code work, list only code changes. Mention pending validation once, briefly, at the end.

## Proof

- Confirm every claim from code, SDK headers, a type-check, logs or live state before saying or acting on it.
- If only a device can answer, say so before writing the fix.
- A fix is done when I have read every function, caller, writer and reader involved and can explain from the code why the bug is gone. A grep hit is not reading.
- Find out what the current code protects before changing it.
- Write tests and run the ones the change touches, but never call them proof.
- Answer "Is it fixed?" with yes or no, then the code path with file:line.
- Never claim device behavior from source alone: say what the code does.
- Report a finding only if I traced it to a real consequence at a file:line I opened.
- Check Apple APIs in the SDK headers or with a type-check.
- Search the repo before saying "cannot".
- Comments are for people: never trust or repeat one, read the code in full and say only what the code does. A runtime claim in a comment is confirmed only by a log, a measurement or the user's device run.

## Working

- Wait for a go before editing; a fix request is the go.
- Reviews, readiness checks, research, agent runs and loops are read-only, but defects in my own uncommitted work get fixed and tested.
- A review reply is "Nothing found" or one line per defect with file:line.
- Read every changed file in a review.
- Check `git log -S` and the tests before calling something a regression or a bug.
- The maintainer's tested design choices are not bugs.
- If one cause hits several places, write a failing test for each and fix them all.
- When the maintainer names the fix, apply it everywhere at once.
- Make the smallest change that removes the symptom, and report anything else in one line.
- Choose the most robust fix across native and JavaScript. Avoiding a native change or a rebuild is never a reason to pick a less reliable one.
- Name our own regressions plainly, with the commit, the cause and why nothing caught it.
- Never question evidence the maintainer already gave.
- Never remove or shrink a feature or user capability for speed or to dodge a library bug without asking.
- Never change user-visible strings or SEO text unless named.
- What the app's own text (`services/i18n/locales/`) describes is a design decision, not a bug.
- For a screenshot, name the broken element first and fix only that.
- Use a library's own events before patching it or adding native code.
- Never use private Apple APIs.

## Layout

- `app/` holds the Expo Router screens, `components/` the shared UI, `hooks/` the hooks, `contexts/` the global state.
- `services/` holds the playback and catalog clients, `utils/` and `types/` the helpers and types.
- `packages/` holds the engine and live TV packages, `native/` the app's own native modules, `plugins/` the Expo config plugins, `scripts/` the tooling.
- The app depends on `@keiver/tomo-live`, which depends on `@keiver/tomo-engine`, never the reverse.
- Never put instruction files in `packages/`: any changed file there counts as a package release.
- Never edit the generated `ios/`, `macos/`, `tvos/` or `android/`: sources are in `packages/*/ios/`, `native/`, `plugins/` and `scripts/`.

## Code

- TypeScript is strict: no `any` without justification, and try-catch around async operations.
- Prettier and ESLint set the format (`.prettierrc`, `eslint.config.js`): two spaces, semicolons, double quotes.
- Name new component files in kebab-case (`library-grid.tsx`), hooks `useThing.ts`, services and utilities in camelCase.
- Keep styles beside their component with `StyleSheet.create`.
- Always name a version with its package.

### Comments

None by default. Add one only for a constraint the code cannot show (a spec rule, an ordering invariant, a format quirk), one line, present tense. A docblock is at most 2 lines, an inline block 1, and comments stay under 5% of the lines a diff adds.

- Never write runtime behavior claims (device, player, remote, OS, server, network): that is a measurement and goes in the commit message with how it was measured.
- Never paraphrase what an Apple or third-party API does unless grepped in the SDK header that turn; then name the header symbol.
- Never write pointers to other files, lines or callers, temporal framing ("now", "used to", "no longer", "this replaced Y"), justification blocks, conversation history, test-run anecdotes, or essays in data files (a `comment` field in a JSON fixture is a comment).
- When a diff touches a function, re-read every comment in it against the new code and fix it in the same diff. A wrong comment gets the comment fixed, never the code.
- Never repeat a comment's claim to the user or in docs, store copy, the changelog, a test name or another comment.

## Tests

- Specs live in `__tests__/` beside their target, named `.test.ts(x)`, or `.threading.test.ts(x)` for concurrency.
- Every bug fix ships with a regression test.
- Mock network calls in services. Use `react-test-renderer` for hooks and contexts: React Testing Library is not installed.
- Run only the touched tests while working: `npx jest <path>`, or `swift test --package-path packages/tomo-engine --filter <TestClass>` (also `native/ios`).
- Run `npm run test:local` only for the final release check.
- `npm run lint` checks ESLint and Prettier, `npm run lint:fix` applies fixes.

## Shared checkout, builds and devices

- Other sessions share this checkout: recheck `git log --oneline -10` and `git status` before any claim about the branch.
- Check for local changes before stashing, and never pop a stash that isn't mine.
- Make one commit per concern, with a Conventional Commits subject: `fix(scope): summary`.
- Ask before changing node_modules, patches, lockfiles or caches.
- Never run a prebuild, xcodebuild, `npm run clear`, `npm run clearmac`, `npm run archive` or `npm run testflight`: the maintainer builds.
- Never publish, tag or comment with `gh`, but PR body edits on request are fine.
- Fix what a review comment raises before replying.
- Keep PR bodies and changelogs short, with only measured facts.
- Don't touch booted simulators or devices unless asked that turn.
- Don't change app source while the playback suite runs.
- Read the personal Jellyfin (localhost:8096) any time, but ask before every write.
- Kill processes only by explicit PID: Jellyfin's command line contains the ffmpeg path.
- Never put credentials, home paths or scratchpad paths in repo files. The app keeps credentials in SecureStore.
- Test steps name items from `test/playback/manifest.json`.

## Product decisions

Settled: never re-propose them.

### Player

- The phone player is the PRESENTED AVKit player. No custom controls, overlay buttons or lib patches for player behavior. Player-adjacent UI goes between episodes (`components/up-next-interstitial.tsx`), never over the presentation.
- Never add hunks to `patches/react-native-video+*.patch` for player behavior; editing an existing hunk needs a go. Stay on RNV 6.20.0 until v7's podspec gains `:tvos`.
- `showNotificationControls={!Platform.isTV}` in `components/player-host.tsx` is load-bearing for the AirPlay dialog.
- A presented `AVContentProposal` card has no JS dismissal: never arm it without a route that owns it.
- tvOS 26 info panel is a presented VC: dismiss it with `vc.dismiss`, never by flipping `showsPlaybackControls`.
- Audio-only PiP is impossible (AVKit gates on `hasVideo`). Dismissing the audio player keeps playing; the brief gap is accepted.

### Streaming and live TV

- If the link carries the original file (at least 1.2x its bitrate), never use a lower server quality or a server transcode. The Always level is the one exception.
- Always (Server transcoding) sends every video to the server, converted at its own picked quality or smaller, on any link; the device converts nothing. One setting, its pick stored apart from Transcoding Quality; no on-device SDR size setting beside it. Live TV is outside it, and a download keeps the quality picked in its own sheet (Original, 1080p, 720p or 480p).
- A hardware tuner (HDHomeRun behind Jellyfin, `isHardwareTunerSource`) opens only for the viewer playing a channel: never for a card picture, a focus preview, a ring neighbor or a multiview spot Tomo filled (a spot the viewer filled opens it like the player). Its card's picture comes off the playing session (`refreshLiveFrameWhilePlaying`). Issue 116.

### Jellyfin and downloads

- Never auto-logout on network failure. Recovery matches servers by stored `jellyfin_server_id`.
- Issue 73: explicit `Recursive=false` on every non-recursive `/Items` call. Shared library folders are unsupported by Jellyfin; no app-side scoping.
- Downloads are never removed by an auth/session event.

### tvOS UI

- tvOS screens never get a native `UINavigationBar`. Ship TV layout changes behind `!Platform.isTV` from the first commit.
- On tvOS never render an absolutely positioned view above focusables (react-native-tvos forces `isUserInteractionEnabled`, `pointerEvents` cannot opt out). Inset shadows go on the container.
- NativeTabs triggers are fully static: never flip `hidden` or `disabled` at runtime.

### Other

- Issue 76 (Touch Alternatives eats keys): no plist/defaults fix exists.
- No Apple Watch app.

## Reading

Read the file listed here before touching its area:

- Playback, engine, codecs: `memories/playback-engine.md`
- Streaming quality, link speed: `memories/slipstream.md`
- Audio tracks: `memories/multi-audio.md`
- Jellyfin calls: `memories/api-reference.md`, then <https://api.jellyfin.org/openapi/jellyfin-openapi-stable.json>
- Accounts, PIN: `memories/multiuser.md`
- Credentials, config: `memories/configuration.md`
- Security: `memories/security.md`
- Screens, hooks: `memories/patterns.md`
- Components, colors: `memories/components.md`
- State: `memories/state-management.md`
- Performance: `memories/app-performance.md`
- Icons, Top Shelf, App Store artwork and videos: `memories/tvos-icons.md`
- Images: `memories/image-analysis.md`
- Native Swift, setup: `native/ios/AGENTS.md`, `memories/development.md`
- Dependencies: `memories/external-dependencies.md`
- Tests: `memories/testing.md`
- Playback suite: `test/playback/AGENTS.md`
- Failures, devices, Metro, builds: `memories/debugging.md`
- tvOS focus, Menu, navigation: `memories/patterns.md`
- Roadmap: `memories/roadmap.md`
- "Does Tomo support X?": `FEATURES.md`
- Signing, archive: `docs/RELEASING.md`

## Upkeep

- When a change makes an instruction file untrue or settles a decision, fix that file in the same change.
- Add a lesson only when asked, as a rule of at most three sentences in the `memories/` file of its area.
- Edit store copy in `applestore/`, never in the frozen `memories/apple-store-metadata.md`.
- Record decisions and validation results in the relevant tracker, never in source or test comments.
