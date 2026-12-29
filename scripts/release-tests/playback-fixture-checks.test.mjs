import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { av1PlaybackProblem, hardwareAV1Skip, localSdrPlanProblem, localSdrProblem, primaryEncodeProblem, providerRefused, subtitleOnProblem, textSidecarBeside } from "../playback-regression.mjs";

test("primary ProRes playback requires compatible encoder output on device", () => {
  const source = { width: 1280, height: 720, bitRate: 43815844 };
  const output = { ...source, codec: "hevc", bitRate: 40000000 };
  const video = { source, output };
  assert.ok(primaryEncodeProblem({ video }));
  assert.ok(primaryEncodeProblem({ video, primaryCodecs: "hvc1.2.4.L156.B0" }));
  assert.equal(primaryEncodeProblem({ video, primaryCodecs: "hvc1.2.4.L153.B0" }), null);
  assert.ok(primaryEncodeProblem({ video, primaryCodecs: "avc1.640033" }));
  for (const primaryCodecs of ["hvc1.2.4.L93.B0", "hvc1.2.4.H120", "hvc1.2.4.H153.B0"]) {
    assert.equal(primaryEncodeProblem({ video, primaryCodecs }), null, primaryCodecs);
  }
  for (const primaryCodecs of ["hvc1.2.4.H93.B0", "hvc1.2.4.H119", "hvc1.2.4.H156", "hvc1.2.4.L0", "hvc1.1.6.L153.B0", "hvc1.2.4.L153.bad"]) {
    assert.ok(primaryEncodeProblem({ video, primaryCodecs }), primaryCodecs);
  }
});

test("primary AVC level follows the build platform and rejects unknown targets", () => {
  const source = { width: 1280, height: 720, bitRate: 43815844 };
  const video = { source, output: { ...source, codec: "h264" } };
  const check = (platform, primaryCodecs) => primaryEncodeProblem({ video, primaryCodecs }, platform);
  for (const [platform, limit, above] of [
    ["Mac Catalyst", "32", "33"],
    ["tvOS", "33", "34"],
    ["iOS", "34", "35"],
    ["iPadOS", "34", "35"],
    ["iPad on Mac", "34", "35"],
  ]) {
    for (const profile of ["42", "4D", "64"]) {
      assert.equal(check(platform, `avc1.${profile}00${limit}`), null, platform);
      assert.ok(check(platform, `avc1.${profile}00${above}`), platform);
    }
  }
  for (const platform of [undefined, "unknown"]) assert.match(check(platform, "avc1.640032"), /platform/);
  for (const codec of ["avc1.6E0032", "avc1.640000", "avc1.64", "hvc1.2.4.L153.B0"]) assert.ok(check("tvOS", codec), codec);
});

test("device playback requires a selected SDR encoder and permits successful fallback", () => {
  const source = { width: 3840, height: 2160 };
  const plan = { video: { source }, sdrRejections: ["hevcMain10 (encoder setup failed)"] };
  assert.ok(localSdrPlanProblem());
  assert.match(localSdrPlanProblem(plan), /hevcMain10/);
  for (const codecs of ["hvc1.1.6.L150.B0", "avc1.640033"]) {
    const localSdr = { ...source, codecs };
    assert.equal(localSdrPlanProblem({ ...plan, localSdr }), null);
    assert.ok(localSdrPlanProblem({ ...plan, localSdr: { ...localSdr, width: 1920 } }));
  }
  assert.ok(localSdrPlanProblem({ ...plan, localSdr: { ...source, codecs: "" } }));
});

test("local SDR must serve the advertised codec with BT.709 color metadata", () => {
  const hevc = { codec_name: "hevc", color_transfer: "bt709", color_primaries: "bt709", color_space: "bt709" };
  const avc = { ...hevc, codec_name: "h264" };
  assert.equal(localSdrProblem("hvc1.2.4.L120.B0,mp4a.40.2", hevc), null);
  assert.equal(localSdrProblem("avc1.640033,mp4a.40.2", avc), null);
  assert.ok(localSdrProblem("avc1.640033", hevc));
  assert.ok(localSdrProblem("hvc1.2.4.L120.B0", avc));
  assert.ok(localSdrProblem("avc1.640033", { ...avc, color_transfer: "smpte2084" }));
  assert.ok(localSdrProblem("avc1.640033", { ...avc, color_primaries: "bt2020" }));
  assert.ok(localSdrProblem("avc1.640033", { ...avc, color_space: "bt2020nc" }));
  assert.ok(localSdrProblem("", hevc));
});

test("a channel the provider's connection limit refused is retried, any other failure is not", () => {
  assert.equal(providerRefused([{ event: "errorCode", code: "PB-LIVE-LIMIT · ENG" }]), true);
  assert.equal(providerRefused([{ event: "errorCode", code: "PB-ENGINE-FAILED · ENG" }]), false);
  assert.equal(providerRefused([]), false);
});

test("a subtitle file named after the video is found beside it, and one named after another video is not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-"));
  const video = path.join(dir, "T44 clip.mkv");
  fs.writeFileSync(video, "");
  fs.writeFileSync(path.join(dir, "T44 clip other.eng.srt"), "");
  assert.equal(textSidecarBeside(video), null);
  fs.writeFileSync(path.join(dir, "T44 clip.eng.srt"), "");
  assert.equal(textSidecarBeside(video), "T44 clip.eng.srt");
});

test("the full Apple TV run includes each manual playback fixture and rejects unknown IDs", () => {
  const list = (...args) => spawnSync(process.execPath, ["scripts/playback-regression.mjs", "--device", "Main Bedroom", "--list", ...args], { encoding: "utf8" });
  const result = list();
  assert.equal(result.status, 0, result.stderr);
  const ids = result.stdout.split("\n").map((line) => line.split(" ")[0]);
  for (const id of ["T10", "T127", "T97", "T98", "T09", "T106"]) assert.ok(ids.includes(id), id);
  const missing = list("--only", "T10,UNKNOWN");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /UNKNOWN/);
});

test("only T118 and T126 require AV1 hardware and forbid fallback", () => {
  const { items } = JSON.parse(fs.readFileSync(new URL("../../test/playback/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(
    items.filter((item) => hardwareAV1Skip(item, false)).map((item) => item.id),
    ["T118", "T126"],
  );
  for (const item of items.filter((item) => item.requiresHardwareAV1)) {
    assert.equal(hardwareAV1Skip(item, true), null);
    assert.throws(() => hardwareAV1Skip(item, undefined), /missing hardware/);
    assert.equal(item.serverTranscoding, "never");
    assert.equal(item.mode, "localRemux");
    assert.equal(item.expect.videoAction, "copy");
    assert.ok(item.progressMin >= 8);
    assert.ok(!item.allowRetry);
  }
});

test("AV1 hardware playback requires a copied AV1 source, display readiness and playback", () => {
  const plan = (codec, action) => ({ event: "enginePlan", video: { source: { codec }, action } });
  const copy = plan("av1", "copy");
  const ready = { event: "displayReady" };
  const playing = { event: "playing" };
  assert.equal(av1PlaybackProblem([copy, ready, playing]), null);
  for (const events of [
    [ready, playing],
    [copy, ready],
    [copy, playing],
    [plan("hevc", "copy"), ready, playing],
    [copy, plan("av1", "encode"), ready, playing],
  ]) {
    assert.ok(av1PlaybackProblem(events));
  }
});

test("a subtitle item passes only with a track reported on, and T128 leaves its session to the player", () => {
  const off = { event: "textTracks", subtitles: 1, selected: -1 };
  assert.equal(subtitleOnProblem([off, { event: "textTracks", subtitles: 1, selected: 0 }]), null);
  assert.ok(subtitleOnProblem([off]));
  assert.ok(subtitleOnProblem([]));
  const { items } = JSON.parse(fs.readFileSync(new URL("../../test/playback/manifest.json", import.meta.url), "utf8"));
  const sparse = items.find((item) => item.id === "T128");
  assert.equal(sparse.subtitleOn, true);
  assert.equal(sparse.expect, undefined);
});
