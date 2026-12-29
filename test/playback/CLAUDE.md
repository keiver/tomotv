# Playback regression suite

**The testing library is `~/Movies/development-videos`.** That directory is what
identifies the fixture set. A Jellyfin library name is not, and never was, a
reliable handle on it.

Full runbook: [`README.md`](./README.md). This file is the part that must be true
before anything else is worth reading.

## The three fixture roots

| Root                           | Holds                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `~/Movies/development-videos`  | every video fixture (T01-T45, T60-T112, T118-T128) and the bench ladder (B01-B09, B12) |
| `~/Music/Development Audio`    | stereo audio-only (T50-T55) and the lyric songs (T113-T117)                            |
| `~/Music/Development Surround` | surround audio-only (T56, T70-T73)                                                     |

101 file items resolve out of these, and five Live TV channels (L01-L05) out of
`scripts/playback-live-channels.mjs`. `resolveItems` matches a title only when the
item's own directory is one of the roots.
Override the roots with `JELLYFIN_FIXTURE_ROOTS` in `.env.playback-test`.

Fixtures are synthetic: no real library paths, volume names or titles.

## The server is the run's own

Every run starts a throwaway Jellyfin in Docker (`scripts/lib/jellyfin-rig.mjs`),
mounts the roots into it read-only, adds the generated channels as its tuner, and
removes the container when it ends. The personal Jellyfin is never read or written
by the suite: the run only signs the app back into it afterwards.

`npm run make:test-media -- --with-library` registers three named libraries on the
server `JELLYFIN_URL` names. The suite does not need them.

## Duplicate copies of the fixtures

`~/Movies/Computer Media/tomotv-demo-staging/` holds a second copy of 30 fixtures,
staged for the cubita demo server. It is outside the roots, so it is ignored by
construction. Two files sharing a title **inside** a root still fail the run
loudly, which is the case worth failing on.

## Before a run

- `.env.playback-test` (gitignored): `JELLYFIN_URL`, `JELLYFIN_API_KEY`, naming
  the server the app normally uses. Optional `BUNDLE_ID`, `JELLYFIN_FIXTURE_ROOTS`.
- `npm run test:playback:preflight` covers all ten prerequisites: the environment,
  ffprobe, ffmpeg, Docker, the Jellyfin image, the fixture folders, the live
  channel sources, the target, the installed app and the baselines.
- Pass `--udid` whenever more than one simulator is booted.
- The run signs a dev build into its throwaway Jellyfin (`tomotv://dev-session`).
  `JELLYFIN_USER` + `JELLYFIN_PASSWORD` in the env let it sign the app back into
  `JELLYFIN_URL` when it ends; without them the app is left on a server that is gone.
- Do not edit app source while a run plays on a dev build: a Metro reload reopens
  the item and the engine session the driver is probing answers 404.
- Metro must be running for a dev build, and detached, not inside a tool call
  that times out.
- A fresh install shows tvOS's one-time "Open in Tomo TV?" dialog on the first
  deep link. Every item reads "no probe events" until someone clicks it.
- Warm the platform with `--only T01` before a full run. Metro builds one bundle
  per platform, the suite's prewarm does not cover a cold one, and a first iOS
  run after a tvOS run fails every item with "no probe events" while the app is
  playing correctly. The probe file's own timestamps, later than the driver's
  window, are what tell the two apart.

## During a run

App source and Jellyfin configuration are frozen. Stop the run, change, restart.
Never pipe the run through `tail`: it eats the per-item detail and the exit code.

## Baselines

34 committed under `baselines/`: stream-copy packet hashes for five items (T05, T07,
T08, T09, T11; T10 is skipped on the simulator) and tolerant layout checks for the
29 device-transcode items. `--update-baselines` records them again, and it
erases whatever an engine change did to the copy path, so it runs only on a build
someone has confirmed is good.

## Generated files

Never edit these by hand, a rewrite erases the edit. Change the source, then run the command.

| File                               | Source                                                                                          | Command                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `test/playback/provenance.json`    | `manifest.json` (`demoServerFlag`), `media-sources.json`, the generator's tables, the file tags | `npm run report:playback -- --provenance`              |
| `docs/playback-fixtures.{md,html}` | the fixture files and `provenance.json`                                                         | `npm run report:playback -- --fixtures`, and every run |

A run writes the two pages only when something other than their date changed.
