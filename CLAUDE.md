# CLAUDE.md

**TomoTV**: a Jellyfin client in React Native TVOS and Expo for Apple TV, iPhone, iPad and Mac Catalyst (macOS 13.4+). Playback runs on our own on-device engine (`packages/tomo-engine`), live TV on `packages/tomo-live` over it. The server transcodes only what the engine cannot take.

## Proof

1. Confirm every claim from code, SDK headers, a type-check, logs or live state before saying or acting on it.
2. Never build a probe app or test harness.
3. If only a device can answer, say so before writing the fix.
4. A fix is done when I have read every function, caller, writer and reader involved and can explain from the code why the bug is gone. A grep hit is not reading.
5. Find out what the current code protects before changing it.
6. Write tests and run the ones the change touches, but never call them proof.
7. Answer "Is it fixed?" with yes or no, then the code path with file:line.
8. Never claim device behaviour from source alone: say what the code does.
9. Report a finding only if I traced it to a real consequence at a file:line I opened.
10. Check Apple APIs in the SDK headers or with a type-check.
11. Search the repo before saying "cannot".

## Code

12. The app depends on `@keiver/tomo-live`, which depends on `@keiver/tomo-engine`, never the reverse.
13. Never put instruction files in `packages/`: any changed file there counts as a package release.
14. Always name a version with its package.
15. Never edit the generated `ios/`, `macos/`, `tvos/` or `android/`: sources are in `packages/*/ios/`, `native/`, `plugins/` and `scripts/`.

## Reading

16. Read the file listed here before touching its area:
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
17. Never re-propose a decision in `memories/CLAUDE-product-decisions.md`. It loads with this file: @memories/CLAUDE-product-decisions.md
18. Don't change app source while the playback suite runs.
19. Search the `## ` headings of `memories/CLAUDE-lessons-learned.md` and read only the match: the file is huge.
20. Add lessons only when asked, copying the pattern of the newest `## Note:` entries in that file.
21. Edit store copy in `applestore/`, never in the frozen `memories/CLAUDE-apple-store-metadata.md`.

## Working

22. Answer a question in prose, then stop.
23. Wait for a go before editing; a fix request is the go.
24. Reviews, research, agent runs and `/loop` are read-only, but defects in my own uncommitted work get fixed and tested.
25. A review reply is "Nothing found" or one line per defect with file:line.
26. Read every changed file in a review.
27. Check `git log -S` and the tests before calling something a regression or a bug.
28. Keiver's tested design choices are not bugs.
29. If one cause hits several places, write a failing test for each and fix them all.
30. When Keiver names the fix, apply it everywhere at once.
31. Make the smallest change that removes the symptom, and report anything else in one line.
32. Name our own regressions plainly, with the commit, the cause and why nothing caught it.
33. Never question evidence Keiver already gave.
34. Use plain words.
35. Never remove or shrink a feature or user capability for speed or to dodge a library bug without asking.
36. Never change user-visible strings or SEO text unless named.
37. What the app's own text (`services/i18n/locales/`) describes is a design decision, not a bug.
38. For a screenshot, name the broken element first and fix only that.
39. Use a library's own events before patching it or adding native code.
40. Never use private Apple APIs.

## Shared checkout, builds and devices

41. Other sessions share this checkout: recheck `git log --oneline -10` and `git status` before any claim about the branch.
42. Check for local changes before stashing, and never pop a stash that isn't mine.
43. Make one commit per concern.
44. Ask before changing node_modules, patches, lockfiles or caches.
45. Never run a prebuild, xcodebuild, `npm run clear`, `npm run clearmac` or `npm run archive`: Keiver builds.
46. Never publish, tag or comment with `gh`, but PR body edits on request are fine.
47. Fix what a review comment raises before replying.
48. Keep PR bodies and changelogs short, with only measured facts.
49. Don't touch booted simulators or devices unless asked that turn.
50. Read the personal Jellyfin (localhost:8096) any time, but ask before every write.
51. Kill processes only by explicit PID: Jellyfin's command line contains the ffmpeg path.
52. Never put credentials, home paths or scratchpad paths in repo files.
53. Test steps name items from `test/playback/manifest.json`.

## Commands and upkeep

54. Run only the touched tests while working: `npx jest <path>`, or `swift test --package-path packages/tomo-engine --filter <TestClass>` (also `native/ios`).
55. Run `npm run test:local` only for the final release check.
56. When a change makes an instruction file untrue or settles a decision, fix that file in the same change.
