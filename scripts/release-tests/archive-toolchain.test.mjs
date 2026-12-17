import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const source = fs.readFileSync("scripts/archive-both.sh", "utf8");
const functions = ["is_seed_build", "xcode_license", "upload_verdict"].map((name) => source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m"))[0]).join("\n");
const run = (command) => spawnSync("bash", ["-c", `${functions}\n${command}`], { encoding: "utf8" });

function fakeXcode(t, licenseType) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-xcode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "Contents/Developer"), { recursive: true });
  fs.mkdirSync(path.join(root, "Contents/Resources"));
  if (licenseType) {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>licenseType</key><string>${licenseType}</string></dict></plist>\n`;
    fs.writeFileSync(path.join(root, "Contents/Resources/LicenseInfo.plist"), plist);
  }
  return path.join(root, "Contents/Developer");
}

const macOnly = { skip: process.platform !== "darwin" && "plutil is macOS only" };

test("an Xcode release or RC reads as GM", macOnly, (t) => {
  assert.equal(run(`xcode_license "${fakeXcode(t, "GM")}"`).stdout.trim(), "GM");
});

test("a beta Xcode reads as Beta", macOnly, (t) => {
  assert.equal(run(`xcode_license "${fakeXcode(t, "Beta")}"`).stdout.trim(), "Beta");
});

test("an Xcode without LicenseInfo.plist reads as missing", (t) => {
  assert.equal(run(`xcode_license "${fakeXcode(t, null)}"`).stdout.trim(), "missing");
});

test("macOS builds numbered 5000 and up are seeds, lower ones are releases", () => {
  for (const build of ["26A5368g", "26A5421a"]) assert.equal(run(`is_seed_build ${build}`).status, 0, build);
  for (const build of ["25G83", "26A434", "23F81a"]) assert.equal(run(`is_seed_build ${build}`).status, 1, build);
});

function uploadLogs(t, upload, delivery) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-upload-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "upload.log"), upload);
  fs.writeFileSync(path.join(dir, "delivery.log"), delivery);
  return `upload_verdict "${dir}/upload.log" "${dir}/delivery.log"`;
}

test("the upload summary reports the build status App Store Connect returned", (t) => {
  const command = uploadLogs(t, "UPLOAD SUCCEEDED with no errors\n", '=== attempt 1/3 ===\n{\n  "build-status" : "VALID",\n  "is-on-app-store-connect" : true\n}\n');
  assert.equal(run(command).stdout.trim(), "Apple build status VALID");
});

test("the upload summary says so when altool skipped its validation", (t) => {
  const command = uploadLogs(t, "WARN: A non-validation error occurred during validation. (-1009) Skipping validation.\n", '{\n  "build-status" : "VALID"\n}\n');
  assert.equal(run(command).stdout.trim(), "Apple build status VALID, altool skipped its validation");
});

test("the upload summary reads unknown when the delivery answer has no build status", (t) => {
  assert.equal(run(uploadLogs(t, "", "{}\n")).stdout.trim(), "Apple build status unknown");
});
