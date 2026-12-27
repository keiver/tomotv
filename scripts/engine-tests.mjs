#!/usr/bin/env node
/**
 * Runs the Swift tests of packages/tomo-engine and native/ios with everything they read: generated clips and films,
 * live channels on loopback servers, and a throwaway Jellyfin. A skipped test fails the run.
 *
 *   npm run test:engine                       every test
 *   npm run test:engine -- --filter <regex>   the engine tests that match, with only the fixtures they read
 *
 * A TOMO_* or *_FIXTURE variable set by the caller is used as it is. JELLYFIN_* is always the throwaway server's.
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FFMPEG, FFPROBE, buildFixtures } from "./lib/engine-fixtures.mjs";
import { addLibrary, addTuner, createUsers, jellyfinCall, runWizard, startNativeJellyfin, waitUntilUp } from "./lib/jellyfin-rig.mjs";
import { startOrigins } from "./lib/live-origins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = "packages/tomo-engine";
const MEMORY = "TomoLiveSourcesTests.MemoryTests/";
const passed = process.argv.slice(2);
const filter = passed.includes("--filter") ? new RegExp(passed[passed.indexOf("--filter") + 1]) : null;

const work = mkdtempSync(join(tmpdir(), "tomo-engine-tests-"));
const children = new Set();
let origins;

function cleanUp() {
  origins?.stop();
  for (const child of children) child.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanUp();
    process.exit(1);
  });
}

function track(child) {
  children.add(child);
  child.on("close", () => children.delete(child));
  return child;
}

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail).listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

const HIGH = 'BANDWIDTH=2400000,RESOLUTION=1280x720,FRAME-RATE=25,CODECS="avc1.64001f,mp4a.40.2"';
const LOW = 'BANDWIDTH=700000,RESOLUTION=640x360,FRAME-RATE=25,CODECS="avc1.64001e,mp4a.40.2"';
const ladder = (files) => [
  { name: "high", file: files["channel-high.ts"], attributes: HIGH },
  { name: "low", file: files["channel-low.ts"], attributes: LOW },
];
const LADDER = ["channel-high.ts", "channel-low.ts"];
const FULL_LENGTH = ["full-length.mp4"];
const paced = (variable, file, tests) => ({ tests, files: [file], env: (files) => ({ [variable]: origins.paced(basename(file, ".ts"), files[file]) }) });

/** What each group of tests reads: the files to build, and the variables that name them. */
const GROUPS = [
  paced("TOMO_LIVE_SOURCE", "splice.ts", ["LivePipelineTests/testAnUnboundedSourceFormsAWindowAndRollsOnASplice"]),
  paced("TOMO_LIVE_SOURCE_H264", "uneven-gop.ts", ["LivePipelineTests/testAnH264TransportStreamCopiesWithParameterSetsInItsInit"]),
  paced("TOMO_LIVE_SOURCE_MULTI", "two-aac.ts", ["LivePipelineTests/testAdtsAacTracksCopyIntoAudioRenditions"]),
  paced("TOMO_LIVE_SOURCE_LONGGOP", "long-gop.ts", ["LivePipelineTests/testALongGopCopySourceCutsOnKeyframesNotAtTheTarget", "LiveAVPlayerTests/testAVPlayerPlaysKeyframeCutLongGopSegments"]),
  paced("TOMO_LIVE_SOURCE_CC", "captions.ts", [
    "LivePipelineTests/testACaptionedCopySourceDeclaresAndCarriesClosedCaptions",
    "LiveAVPlayerTests/testAVPlayerListsTheDeclaredClosedCaptions",
    "LiveAVPlayerTests/testAVPlayerRecoversFromAPauseLongerThanTheWindow",
  ]),
  paced("TOMO_LIVE_SOURCE_TELETEXT", "teletext.ts", [
    "LivePipelineTests/testATeletextCopySourceServesLiveSubtitlePages",
    "LiveAVPlayerTests/testASubtitleSelectionAsSeenByTracksAndByTheEngine",
    "LiveAVPlayerTests/testLowLatencyTeletextSelectionKeepsPlaybackMoving",
  ]),
  paced("TOMO_LIVE_SOURCE_DVB", "dvb.ts", ["LivePipelineTests/testADvbSubtitleCopySourceServesLiveCues"]),
  paced("TOMO_LIVE_SOURCE_HEAAC", "he-aac.ts", ["LiveHeAacTests/testARealHeAacChannelCopiesWithSbr"]),
  paced("TOMO_LIVE_GRAB_URL", "channel-low.ts", ["LiveFrameOriginTests/"]),
  {
    tests: ["LivePipelineTests/testADashOriginCopiesIntoAWindow"],
    files: ["channel-low.ts"],
    env: (files) => ({ TOMO_LIVE_SOURCE_DASH: origins.dash("dash", files["channel-low.ts"]) }),
  },
  {
    tests: ["LivePipelineTests/testAnOriginRefusingSegmentsFails"],
    files: LADDER,
    env: (files) => ({ TOMO_LIVE_SOURCE_DEAD: origins.hls("refused", { variants: ladder(files), refuseSegments: true }) }),
  },
  {
    tests: ["LiveSelectiveOpenTests/testARealChannelBuildsItsStartBuffer"],
    files: LADDER,
    env: (files) => ({ TOMO_LIVE_HLS_SOURCE: origins.hls("channel", { variants: ladder(files) }) }),
  },
  {
    tests: ["LiveSubtitleTests/testLiveOriginServesCaptionsWithoutHTTPRetries"],
    files: LADDER,
    env: (files) => ({ TOMO_LIVE_WEBVTT_SOURCE: origins.hls("captioned", { variants: ladder(files), captions: true }) }),
  },
  {
    tests: ["LiveZapTests/"],
    files: LADDER,
    env: (files) => {
      const master = origins.hls("zap", { variants: ladder(files) });
      const list = join(work, "zap.json");
      writeFileSync(list, JSON.stringify([{ name: "loopback", top: new URL("high.m3u8", master).href, low: new URL("low.m3u8", master).href }]));
      return { TOMO_LIVE_ZAP_SOURCES: list };
    },
  },
  {
    tests: ["LiveAVPlayerTests/testLiveStartOnAContinuousSource", "LiveAVPlayerTests/testWhereAVPlayerAcceptsALiveStartPoint"],
    files: [],
    env: () => ({ TOMO_CONTINUOUS_START: "25:1", TOMO_START_RUNS: "2", TOMO_START_WATCH: "15", TOMO_START_BUFFERS: "2,6" }),
  },
  {
    tests: ["ByteSeekTests/testARealRecordingSeeksOnTheMap"],
    files: ["recording.ts"],
    env: (files) => ({ TOMO_TS_SOURCE: origins.file("recording", files["recording.ts"]), TOMO_TS_DURATION: "1620" }),
  },
  {
    tests: ["CopySegmentIndependenceTests/testARealFilmsSegmentsStandAlone"],
    files: ["long-film.mkv"],
    env: (files) => ({ TOMO_COPY_SOURCE: origins.file("film", files["long-film.mkv"]), TOMO_COPY_DURATION: "1600" }),
  },
  { tests: ["FullLengthResumeTests/"], files: FULL_LENGTH, env: (files) => ({ TOMO_FULL_REPLICA: files["full-length.mp4"] }) },
  { tests: ["SDRStreamLevelTests/"], files: ["hdr-4k.mkv"], env: (files) => ({ TOMO_HDR_FILE: files["hdr-4k.mkv"], TOMO_HDR_SECONDS: "150.15" }) },
  { tests: ["FastLinkPlaybackTests/"], files: ["film.mkv"], env: (files) => ({ TOMO_FAST_LINK_SOURCE: files["film.mkv"] }) },
  { tests: ["DolbyVisionEndToEndTests/"], files: ["dolby-vision-7.mp4"], env: (files) => ({ TOMO_DV_P7_SAMPLE: files["dolby-vision-7.mp4"] }) },
  {
    tests: ["RealTextSubtitleSampleTests/", "ServedSubtitleSegmentTests/", "SubtitleStartupRaceTests/"],
    files: ["T99 REMUX H264 ASS real.mkv", "T100 REMUX H264 SSA real.mkv"],
    env: (files) => {
      const dir = join(work, "subtitles");
      mkdirSync(dir);
      for (const [name, file] of Object.entries(files)) if (/^T(99|100) /.test(name)) symlinkSync(file, join(dir, name));
      return { TOMO_FIXTURE_DIR: dir };
    },
  },
  { module: "TomoLiveSourcesTests", tests: ["XmltvParserTests/testRealGuide", "MemoryTests/"], files: ["guide.xml.gz"], env: (files) => ({ GUIDE_FIXTURE: files["guide.xml.gz"] }) },
  { module: "TomoLiveSourcesTests", tests: ["MemoryTests/"], files: ["playlist.m3u"], env: (files) => ({ PLAYLIST_FIXTURE: files["playlist.m3u"] }) },
  { tests: ["LiveAVPlayerTests/testAVPlayerPlaysTheServerLiveMaster", "SlipstreamDrillTests/"], files: ["jellyfin.tar.xz", "film.mkv", "long-gop.ts"], env: jellyfin },
];

/** Every engine test by name, building them first. */
function listTests() {
  const list = spawnSync("swift", ["test", "list", "--package-path", ENGINE], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (list.status !== 0) throw new Error(`could not list the tests:\n${list.stdout.slice(-3000)}${list.stderr.slice(-3000)}`);
  return list.stdout.split("\n").filter((name) => /^\w+\.\w+\/\w+$/.test(name));
}

/** A Jellyfin with one channel and one film: the channel as the server's own live master, the film as the drill's engine config. */
async function jellyfin(files) {
  const { urlBase, child } = startNativeJellyfin({ archive: files["jellyfin.tar.xz"], dir: join(work, "jellyfin"), port: await freePort(), ffmpeg: FFMPEG });
  track(child);
  await waitUntilUp(urlBase);
  const call = jellyfinCall(urlBase);
  const accounts = { admin: { name: "rig", pw: "rig" }, viewer: { name: "viewer", pw: "viewer" } };
  await runWizard(call, accounts);
  const { token, adminUserId } = await createUsers(call, accounts);

  const channel = origins.paced("server-channel", files["long-gop.ts"]);
  const tuner = origins.route("tuner", (_, response) => response.writeHead(200, { "Content-Type": "audio/x-mpegurl" }).end(`#EXTM3U\n#EXTINF:-1 tvg-id="one.test",One\n${channel}\n`), "channels.m3u");
  const [listed] = await addTuner(call, token, { Type: "m3u", Url: tuner, TunerCount: 0, FriendlyName: "Loopback" }, { expect: 1, adminUserId });
  const profile = {
    DirectPlayProfiles: [],
    TranscodingProfiles: [{ Type: "Video", Container: "ts", Protocol: "hls", VideoCodec: "h264", AudioCodec: "aac", Context: "Streaming", MaxAudioChannels: "2" }],
    CodecProfiles: [],
    SubtitleProfiles: [],
  };
  // The channel is opened when its master is asked for, so no transcode waits idle for its test.
  const master = origins.route(
    "server-master",
    async (_, response) => {
      const body = {
        UserId: adminUserId,
        DeviceProfile: profile,
        AutoOpenLiveStream: true,
        EnableDirectPlay: false,
        EnableDirectStream: false,
        EnableTranscoding: true,
        MaxStreamingBitrate: 8_000_000,
      };
      const info = await call(`/Items/${listed.Id}/PlaybackInfo?UserId=${adminUserId}`, { method: "POST", token, body });
      const url = info.MediaSources?.[0]?.TranscodingUrl;
      if (!url) throw new Error(`no server transcode offered: ${JSON.stringify(info).slice(0, 400)}`);
      response.writeHead(302, { Location: `${urlBase}${url}` }).end();
    },
    "master.m3u8",
  );

  const library = join(work, "library");
  mkdirSync(join(library, "Drill Film"), { recursive: true });
  symlinkSync(files["film.mkv"], join(library, "Drill Film", "Drill Film.mkv"));
  await addLibrary(call, token, { name: "Films", collectionType: "movies", path: library, types: ["Movie"] });
  await call("/Library/Refresh", { method: "POST", token });
  let film;
  for (let i = 0; !film?.MediaStreams?.length; i++) {
    if (i === 60) throw new Error("Jellyfin did not index the drill film");
    await new Promise((wait) => setTimeout(wait, 1000));
    film = (await call(`/Items?Recursive=true&IncludeItemTypes=Movie&Fields=MediaStreams&UserId=${adminUserId}`, { token })).Items[0];
  }
  const config = join(work, "drill-config.json");
  const capture = spawnSync("npx", ["jest", "test/playback/drill", "--silent", "--coverage=false"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, DRILL_ITEM_ID: film.Id, DRILL_OUT: config, JELLYFIN_URL: urlBase, JELLYFIN_API_KEY: token },
  });
  if (capture.status !== 0 || !existsSync(config)) throw new Error(`the drill config was not captured:\n${capture.stderr.slice(-3000)}`);

  const port = await freePort();
  track(spawn(process.execPath, [join(ROOT, "scripts/netsim-proxy.mjs"), "--port", String(port), "--upstream", urlBase, "--log", join(work, "netsim.jsonl")], { stdio: "ignore" }));
  const proxy = `http://127.0.0.1:${port}`;
  return {
    TOMO_LIVE_SERVER_MASTER: master,
    JELLYFIN_URL: proxy,
    JELLYFIN_API_KEY: token,
    TOMO_DRILL_CONFIG: config,
    TOMO_DRILL_OUT: join(work, "drill.jsonl"),
    TOMO_DRILL_PROXY: proxy,
    TOMO_DRILL_PROFILE: JSON.stringify([{ atSec: 0, kbps: 0 }]),
    TOMO_DRILL_SECONDS: "30",
    TOMO_DRILL_BUFFER: "12",
    TOMO_DRILL_CAP: "1",
    TOMO_DRILL_EXPECT_ORIGINAL: "1",
  };
}

const skipped = new Map();
const failed = [];

/** One `swift test`, printed and logged as it goes. */
async function swiftTest(label, packagePath, args, log, env) {
  const child = track(spawn("swift", ["test", "--package-path", packagePath, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] }));
  let ran = 0;
  for (const stream of [child.stdout, child.stderr]) {
    let line = "";
    stream.setEncoding("utf8").on("data", (chunk) => {
      process.stdout.write(chunk);
      log.write(chunk);
      const lines = (line + chunk).split("\n");
      line = lines.pop();
      for (const text of lines) {
        const reason = /-\[(\S+ \w+)\] : Test skipped(?: - (.*))?$/.exec(text);
        if (reason) skipped.set(reason[1], reason[2] ?? "no reason given");
        const ended = /Test Case '-\[(\S+ \w+)\]' (passed|failed|skipped) \(/.exec(text);
        if (ended) ran++;
        if (ended?.[2] === "skipped" && !skipped.has(ended[1])) skipped.set(ended[1], "no reason given");
      }
    });
  }
  const code = await new Promise((done) => child.on("error", () => done(1)).on("close", (exit, signal) => done(signal ?? exit)));
  if (code !== 0) failed.push(`${label} (${code})`);
  else if (!ran) failed.push(`${label} (ran no test)`);
}

async function main() {
  for (const tool of [FFMPEG, FFPROBE]) if (!existsSync(tool)) throw new Error(`${tool} is missing: brew install ffmpeg`);
  if (process.arch !== "arm64") throw new Error("the engine tests need an Apple silicon Mac");
  const names = listTests();
  const reached = filter ? names.filter((name) => filter.test(name)) : names;
  if (!reached.length) throw new Error(`no test matches ${filter?.source}`);
  const groups = GROUPS.filter(({ module = "TomoEngineTests", tests }) => tests.some((test) => reached.some((name) => name.startsWith(`${module}.${test}`))));
  const files = await buildFixtures(groups.flatMap((group) => group.files));
  origins = await startOrigins();
  const env = { ...process.env, FFPROBE };
  for (const group of groups) for (const [name, value] of Object.entries(await group.env(files))) env[name] = name.startsWith("JELLYFIN_") ? value : (process.env[name] ?? value);

  const logs = { [ENGINE]: null, "native/ios": null };
  for (const path of Object.keys(logs)) {
    mkdirSync(join(ROOT, path, ".build"), { recursive: true });
    if (!passed.length || path === ENGINE) logs[path] = createWriteStream(join(ROOT, path, ".build", "test.log"));
  }
  if (passed.length) {
    await swiftTest("tomo-engine", ENGINE, passed, logs[ENGINE], env);
  } else {
    await swiftTest("tomo-engine", ENGINE, ["--skip", MEMORY], logs[ENGINE], env);
    // Each reads its whole process's heap, so each gets a process.
    for (const test of names.filter((name) => name.startsWith(MEMORY))) {
      await swiftTest(test, ENGINE, ["--skip-build", "--filter", `${test}$`], logs[ENGINE], env);
    }
    await swiftTest("native/ios", "native/ios", [], logs["native/ios"], env);
  }

  await Promise.all(Object.values(logs).map((log) => log && new Promise((done) => log.end(done))));

  if (skipped.size) {
    console.error(`\n${skipped.size} test(s) skipped:`);
    for (const [test, reason] of skipped) console.error(`  ${test.replace(" ", "/")}: ${reason}`);
  }
  if (failed.length) console.error(`\nFailed: ${failed.join(", ")}`);
  if (skipped.size || failed.length) process.exitCode = 1;
  else console.log("\nEvery engine test ran and passed.");
}

try {
  await main();
} catch (error) {
  console.error(`\n${error.stack ?? error}`);
  process.exitCode = 1;
} finally {
  cleanUp();
}
process.exit();
