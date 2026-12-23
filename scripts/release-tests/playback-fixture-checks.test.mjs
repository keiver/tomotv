import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { localSdrPlanProblem, localSdrProblem, providerRefused, textSidecarBeside } from "../playback-regression.mjs";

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
