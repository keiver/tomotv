# Testing

## Commands

```bash
npx jest <path>                              # the tests a change touches
npm run test:engine -- --filter <TestClass>  # the matching Swift tests in packages/tomo-engine, with their fixtures
npm run test:engine                          # every Swift test, packages/tomo-engine and native/ios
npm run test:coverage                        # all of jest, with the coverage floor
npm run test:local                           # everything the PR gate checks, for the final release check
npm run test:playback                        # the playback suite, on a simulator
```

## CI gate

`.github/workflows/test-pr.yml` runs on every PR to `main`:

- ubuntu: type check, jest with the coverage floor, lint, license currency, package versions and tarballs,
  playback manifest against baselines, screenshot captions, release tests.
- macos: `npm run test:engine`. `scripts/engine-tests.mjs` generates every clip, film and live channel the Swift
  tests read, and a skipped test fails it. A new test that needs a source gets its recipe in
  `scripts/lib/engine-fixtures.mjs` and its variable in the runner. A run keeps its test output in
  `packages/tomo-engine/.build/test.log` and its servers' logs in `packages/tomo-engine/.build/test-logs`; a failed CI
  run uploads both as an `engine-test-logs-<attempt>` artifact.

The playback suite and device checks stay out of CI, which holds only the manifest check.

## Rules

- Every new hook or component that carries logic ships with a unit test. Test the logic, not the pixels: no UI
  snapshots, no rendering a component to assert its native output.
- Extract a component's logic to a named pure export and test that: `storageBarFill` in
  `components/storage-bar.tsx`, `sweepStart` in `components/card-nav-progress.tsx`.
- Test a hook through `react-test-renderer` and a component that renders null, as in
  `hooks/__tests__/usePlaybackReporter.test.tsx`.
- Never write a test that reads a source file to check its text for how code is written. Call the function and assert
  on its result. If no behavior can be tested, write no test; code style belongs to ESLint.
- The coverage floor in `jest.config.js` is raised when coverage rises, never lowered to pass a run.
- Tests live in a `__tests__` folder beside the source, named `*.test.ts` or `*.test.tsx`. Release script tests are
  `scripts/release-tests/*.test.mjs` and run on `node --test`.
- Mocks every suite needs are in `jest.setup.js`.
- Test a native field by what the native side sends, never by filling it in on the JS side. T43 is the fixture for image subtitles in a download.
- Check what was drawn, not what was listed: `expect.imageSubtitleSets` fails on a subtitle track that decodes to nothing.
- A test name says plainly what it checks.
- Leave no open handles: clear timers, `.unref()` them, remove listeners.
- The `test` and `engine` CI checks on `main` stay required.

## Playback suite

Read `test/playback/README.md` before running or changing it: setup, media, manifest fields, baselines, the
Slipstream drill and live TV.

Two sources behind its fixtures:

- T09 is `test5.mkv` from the [IETF Matroska test files](https://github.com/ietf-wg-matroska/matroska-test-files/blob/master/test_files/test5.mkv).
- T07, T08 and T11 are Sintel, from the [Blender Foundation](https://durian.blender.org/download/).
