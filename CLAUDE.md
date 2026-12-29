# CLAUDE.md

**TomoTV**: a Jellyfin client in React Native TVOS and Expo for Apple TV, iPhone, iPad and Mac Catalyst (macOS 13.4+). Playback runs on our own on-device engine (`packages/tomo-engine`), live TV on `packages/tomo-live` over it. The server transcodes only what the engine cannot take.

## Proof

- Confirm every claim from code, SDK headers, a type-check, logs or live state before saying or acting on it.
- If only a device can answer, say so before writing the fix.
- A fix is done when I have read every function, caller, writer and reader involved and can explain from the code why the bug is gone. A grep hit is not reading.
- Find out what the current code protects before changing it.
- Write tests and run the ones the change touches, but never call them proof.
- Answer "Is it fixed?" with yes or no, then the code path with file:line.
- Never claim device behaviour from source alone: say what the code does.
- Report a finding only if I traced it to a real consequence at a file:line I opened.
- Check Apple APIs in the SDK headers or with a type-check.
- Search the repo before saying "cannot".
- Comments are for people: never trust or repeat one, read the code in full and say only what the code does.

## Code

- The app depends on `@keiver/tomo-live`, which depends on `@keiver/tomo-engine`, never the reverse.
- Never put instruction files in `packages/`: any changed file there counts as a package release.
- Always name a version with its package.
- Never edit the generated `ios/`, `macos/`, `tvos/` or `android/`: sources are in `packages/*/ios/`, `native/`, `plugins/` and `scripts/`.

## Reading

- Read the file listed here before touching its area:
  - Playback, engine, codecs: `memories/CLAUDE-playback-engine.md`
  - Streaming quality, link speed: `memories/CLAUDE-slipstream.md`
  - Audio tracks: `memories/CLAUDE-multi-audio.md`
  - Jellyfin calls: `memories/CLAUDE-api-reference.md`, then <https://api.jellyfin.org/openapi/jellyfin-openapi-stable.json>
  - Accounts, PIN: `memories/CLAUDE-multiuser.md`
  - Credentials, config: `memories/CLAUDE-configuration.md`
  - Security: `memories/CLAUDE-security.md`
  - Screens, hooks: `memories/CLAUDE-patterns.md`
  - Components, colors: `memories/CLAUDE-components.md`
  - State: `memories/CLAUDE-state-management.md`
  - Performance: `memories/CLAUDE-app-performance.md`
  - Icons, Top Shelf, App Store artwork and videos: `memories/CLAUDE-tvos-icons.md`
  - Images: `memories/CLAUDE-image-analysis.md`
  - Native Swift, setup: `native/ios/CLAUDE.md`, `memories/CLAUDE-development.md`
  - Dependencies: `memories/CLAUDE-external-dependencies.md`
  - Tests: `memories/CLAUDE-testing.md`
  - Playback suite: `test/playback/CLAUDE.md`
  - Failures, devices, Metro, builds: `memories/CLAUDE-debugging.md`, then `memories/CLAUDE-lessons-learned.md`
  - tvOS focus, Menu, navigation: `memories/CLAUDE-lessons-learned.md`
  - Roadmap: `memories/CLAUDE-roadmap.md`
  - "Does Tomo support X?": `FEATURES.md`
  - Signing, archive: `docs/RELEASING.md`
- Never re-propose a decision in `memories/CLAUDE-product-decisions.md`. It loads with this file: @memories/CLAUDE-product-decisions.md
- Don't change app source while the playback suite runs.
- Search the `## ` headings of `memories/CLAUDE-lessons-learned.md` and read only the match: the file is huge.
- Add lessons only when asked, copying the pattern of the newest `## Note:` entries in that file.
- Edit store copy in `applestore/`, never in the frozen `memories/CLAUDE-apple-store-metadata.md`.

## Working

- Answer a question in prose, then stop.
- Wait for a go before editing; a fix request is the go.
- Reviews, research, agent runs and `/loop` are read-only, but defects in my own uncommitted work get fixed and tested.
- A review reply is "Nothing found" or one line per defect with file:line.
- Read every changed file in a review.
- Check `git log -S` and the tests before calling something a regression or a bug.
- Keiver's tested design choices are not bugs.
- If one cause hits several places, write a failing test for each and fix them all.
- When Keiver names the fix, apply it everywhere at once.
- Make the smallest change that removes the symptom, and report anything else in one line.
- Name our own regressions plainly, with the commit, the cause and why nothing caught it.
- Never question evidence Keiver already gave.
- Use plain words.
- Never remove or shrink a feature or user capability for speed or to dodge a library bug without asking.
- Never change user-visible strings or SEO text unless named.
- What the app's own text (`services/i18n/locales/`) describes is a design decision, not a bug.
- For a screenshot, name the broken element first and fix only that.
- Use a library's own events before patching it or adding native code.
- Never use private Apple APIs.

## Shared checkout, builds and devices

- Other sessions share this checkout: recheck `git log --oneline -10` and `git status` before any claim about the branch.
- Check for local changes before stashing, and never pop a stash that isn't mine.
- Make one commit per concern.
- Ask before changing node_modules, patches, lockfiles or caches.
- Never run a prebuild, xcodebuild, `npm run clear`, `npm run clearmac`, `npm run archive` or `npm run testflight`: Keiver builds.
- Never publish, tag or comment with `gh`, but PR body edits on request are fine.
- Fix what a review comment raises before replying.
- Keep PR bodies and changelogs short, with only measured facts.
- Don't touch booted simulators or devices unless asked that turn.
- Read the personal Jellyfin (localhost:8096) any time, but ask before every write.
- Kill processes only by explicit PID: Jellyfin's command line contains the ffmpeg path.
- Never put credentials, home paths or scratchpad paths in repo files.
- Test steps name items from `test/playback/manifest.json`.

## Commands and upkeep

- Run only the touched tests while working: `npx jest <path>`, or `swift test --package-path packages/tomo-engine --filter <TestClass>` (also `native/ios`).
- Run `npm run test:local` only for the final release check.
- When a change makes an instruction file untrue or settles a decision, fix that file in the same change.
