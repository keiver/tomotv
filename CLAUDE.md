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
9. Don't wait for a device run, and don't close with "not tested on device" or "needs a prebuild".
10. Report a finding only if I traced it to a real consequence at a file:line I opened.
11. Check Apple APIs in the SDK headers or with a type-check, never the forums.
12. Search the repo before saying "cannot".

## Code

13. The app depends on `@keiver/tomo-live`, which depends on `@keiver/tomo-engine`, never the reverse.
14. Never put instruction files in `packages/`: any changed file there counts as a package release.
15. Always name a version with its package.
16. Import from `@/services/jellyfinApi` whatever it exports: tests mock it, and a direct `services/jellyfin/` import escapes the mock.
17. Never edit the generated `ios/`, `macos/`, `tvos/` or `android/`: sources are in `packages/*/ios/`, `native/`, `plugins/` and `scripts/`.

## Reading

18. Read the file listed here before touching its area:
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
    - Icons, Top Shelf: `memories/CLAUDE-tvos-icons.md`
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
19. Never re-propose a decision in `memories/CLAUDE-product-decisions.md`. It loads with this file: @memories/CLAUDE-product-decisions.md
20. Don't change app source while the playback suite runs.
21. Search the `## ` headings of `memories/CLAUDE-lessons-learned.md` and read only the match: the file is huge.
22. Add lessons only when asked, copying the pattern of the newest `## Note:` entries in that file.
23. Edit store copy in `applestore/`, never in the frozen `memories/CLAUDE-apple-store-metadata.md`.

## Working

24. Answer a question in prose, then stop.
25. Wait for a go before editing; a fix request is the go.
26. Reviews, research, agent runs and `/loop` are read-only, but defects in my own uncommitted work get fixed and tested.
27. A review reply is "Nothing found" or one line per defect with file:line.
28. Read every changed file in a review.
29. Check `git log -S` and the tests before calling something a regression or a bug.
30. Keiver's tested design choices are not bugs.
31. If one cause hits several places, write a failing test for each and fix them all.
32. When Keiver names the fix, apply it everywhere at once.
33. Make the smallest change that removes the symptom, and report anything else in one line.
34. Name our own regressions plainly, with the commit, the cause and why nothing caught it.
35. Never question evidence Keiver already gave.
36. Use plain words.
37. Never remove or shrink a feature or user capability for speed or to dodge a library bug without asking.
38. Never change user-visible strings or SEO text unless named.
39. What the app's own text (`services/i18n/locales/`) describes is a design decision, not a bug.
40. For a screenshot, name the broken element first and fix only that.
41. Use a library's own events before patching it or adding native code.
42. Never use private Apple APIs.

## Shared checkout, builds and devices

43. Other sessions share this checkout: recheck `git log --oneline -10` and `git status` before any claim about the branch.
44. Check for local changes before stashing, and never pop a stash that isn't mine.
45. Make one commit per concern.
46. Rename with `mv`, never `git mv`.
47. Ask before changing node_modules, patches, lockfiles or caches.
48. Never run a prebuild, xcodebuild, `npm run clear`, `npm run clearmac` or `npm run archive`: Keiver builds.
49. Never publish, tag or comment with `gh`, but PR body edits on request are fine.
50. Fix what a review comment raises before replying.
51. Keep PR bodies and changelogs short, with only measured facts.
52. Don't touch booted simulators or devices unless asked that turn.
53. Read the personal Jellyfin (localhost:8096) any time, but ask before every write.
54. Kill processes only by explicit PID: Jellyfin's command line contains the ffmpeg path.
55. Never put credentials, home paths or scratchpad paths in repo files.
56. Test steps name items from `test/playback/manifest.json`.

## Commands and upkeep

57. Run only the touched tests while working: `npx jest <path>`, or `swift test --package-path packages/tomo-engine --filter <TestClass>` (also `native/ios`).
58. Run `npm run test:local` only for the final release check.
59. When a change makes an instruction file untrue or settles a decision, fix that file in the same change and run `npx jest __tests__/claudeMd.test.ts`.
