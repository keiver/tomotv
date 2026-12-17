import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appVersion, failureText, parseOptions, readJsonFile } from "../appstore/cli.mjs";
import { readListing } from "../appstore/listing.mjs";

function tree(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-cli-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test("a JSON file that is missing or does not parse fails with its path", (t) => {
  const dir = tree(t, { "good.json": '{"a":1}', "bad.json": '{"a":' });
  assert.deepEqual(readJsonFile(path.join(dir, "good.json")), { a: 1 });
  assert.throws(
    () => readJsonFile(path.join(dir, "bad.json")),
    (e) => e.constructor === Error && e.message.startsWith(`${path.join(dir, "bad.json")} is not valid JSON: `),
  );
  assert.throws(() => readJsonFile(path.join(dir, "none.json")), { message: `Cannot read ${path.join(dir, "none.json")}: ENOENT` });
});

test("the app version comes from app.json, and an app.json without one is named", (t) => {
  assert.equal(appVersion(tree(t, { "app.json": '{"expo":{"version":"3.0.0"}}' })), "3.0.0");
  for (const text of ["{}", '{"expo":{}}', '{"expo":{"version":3}}', "null"]) {
    assert.throws(() => appVersion(tree(t, { "app.json": text })), { message: "app.json has no expo.version" });
  }
});

test("a listing file without a locales object, or with a locale that is not an object, is named", (t) => {
  const listing = path.join("applestore", "listing.json");
  for (const text of ["{}", "null", '{"locales":[]}']) {
    assert.throws(() => readListing(tree(t, { [listing]: text }), "3.0.0"), { message: `${listing} has no "locales" object` });
  }
  assert.throws(() => readListing(tree(t, { [listing]: '{"locales":{"en-US":null}}' }), "3.0.0"), { message: `${listing}: locales.en-US is not an object of fields` });
  const root = tree(t, { [listing]: '{"locales":{"en-US":{"name":"Tomo"}}}', [path.join("applestore", "whats-new", "3.0.0.json")]: "{}" });
  assert.deepEqual(readListing(root, "3.0.0"), { "en-US": { name: "Tomo" } });
});

const SPEC = { flags: ["--dry-run", "--create-version"], values: ["--locale", "--platform"] };

test("flags and values a script takes are read, and one not given reads as off or null", () => {
  const { flag, opt, positionals } = parseOptions(["--dry-run", "--platform", "TV_OS"], SPEC);
  assert.equal(flag("--dry-run"), true);
  assert.equal(flag("--create-version"), false);
  assert.equal(opt("--platform"), "TV_OS");
  assert.equal(opt("--locale"), null);
  assert.deepEqual(positionals, []);
});

test("a misspelled option stops the run and lists the ones the script takes", () => {
  assert.throws(() => parseOptions(["--dryrun"], SPEC), { message: "Unknown option --dryrun. Options: --dry-run, --create-version, --locale, --platform." });
  assert.throws(() => parseOptions(["-n"], SPEC), /Unknown option -n/);
  assert.throws(() => parseOptions(["--dry-run=1"], SPEC), /Unknown option --dry-run=1/);
});

test("a value option with no value, or followed by another option, stops the run", () => {
  assert.throws(() => parseOptions(["--platform"], SPEC), { message: "Option --platform needs a value." });
  assert.throws(() => parseOptions(["--platform", "--dry-run"], SPEC), /Option --platform needs a value/);
  assert.throws(() => parseOptions(["--locale", ""], SPEC), /Option --locale needs a value/);
});

test("an option given twice stops the run", () => {
  assert.throws(() => parseOptions(["--dry-run", "--dry-run"], SPEC), /Option --dry-run is given twice/);
  assert.throws(() => parseOptions(["--locale", "de", "--locale", "fr"], SPEC), /Option --locale is given twice/);
});

test("bare arguments are counted against what the script takes", () => {
  assert.deepEqual(parseOptions(["63", "--no-submit"], { flags: ["--no-submit"], positionals: 1 }).positionals, ["63"]);
  assert.throws(() => parseOptions(["--no-submit"], { flags: ["--no-submit"], positionals: 1 }), /Expected 1 argument\(s\), got 0/);
  assert.throws(() => parseOptions(["63", "64"], { positionals: 1 }), /got 2: 63 64/);
  assert.throws(() => parseOptions(["de"], SPEC), /Expected 0 argument\(s\), got 1: de/);
  assert.deepEqual(parseOptions([], { positionals: [0, 1] }).positionals, []);
  assert.deepEqual(parseOptions(["Shots", "--list"], { flags: ["--list"], positionals: [0, 1] }).positionals, ["Shots"]);
  assert.throws(() => parseOptions(["Shots", "More"], { positionals: [0, 1] }), /Expected 0 to 1 argument\(s\), got 2: Shots More/);
});

test("a script's own error prints as its message and any other kind prints with its stack", () => {
  assert.equal(failureText(new Error("No editable IOS version.")), "No editable IOS version.");
  const bug = new TypeError("Cannot read properties of null (reading 'data')");
  assert.match(failureText(bug), /^TypeError: Cannot read properties of null \(reading 'data'\)\n\s+at /);
  assert.equal(failureText("plain"), "plain");
});

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (script, args) => spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });

for (const [script, args, message] of [
  ["appstore-upload-shots.mjs", ["--dryrun"], /Unknown option --dryrun/],
  ["appstore-upload-shots.mjs", ["--platform"], /Option --platform needs a value/],
  ["appstore-upload-meta.mjs", ["--dry-rum"], /Unknown option --dry-rum/],
  ["appstore-upload-meta.mjs", ["--locale", "--check"], /Option --locale needs a value/],
  ["appstore-testflight.mjs", ["63", "--nosubmit"], /Unknown option --nosubmit/],
  ["appstore-testflight.mjs", ["63", "--platform"], /Option --platform needs a value/],
  ["appstore-testflight.mjs", ["63", "--platform", "macOS"], /Unknown platform macOS/],
  ["appstore-testflight.mjs", ["--no-submit"], /Usage: node scripts\/appstore-testflight.mjs/],
  ["appstore-attach-build.mjs", ["63", "--platform"], /Option --platform needs a value/],
  ["appstore-attach-build.mjs", ["63", "--platfrom", "IOS"], /Unknown option --platfrom/],
  ["appstore-attach-build.mjs", ["sixty"], /Usage: node scripts\/appstore-attach-build.mjs/],
  ["appstore-shots.mjs", ["--dryrun"], /Unknown option --dryrun/],
  ["appstore-shots.mjs", ["--locale", "--render"], /Option --locale needs a value/],
  ["appstore-shots.mjs", ["Shots", "More"], /Expected 0 to 1 argument\(s\)/],
]) {
  test(`${script} ${args.join(" ")} stops before it reads the key or sends anything`, () => {
    const result = run(script, args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr + result.stdout, /App Store Connect:|ASC_KEY_ID|AuthKey/);
  });
}

test("the listing check takes its options", () => {
  const result = run("appstore-upload-meta.mjs", ["--check", "--locale", "en-US"]);
  assert.doesNotMatch(result.stderr, /Unknown option|needs a value|given twice|argument\(s\)/);
  assert.match(result.stdout + result.stderr, /Listing text for .* is complete: en-US|RELEASE NOTES MISSING/);
});

test("metadata checks the whole upload after pagination and before creating a draft", (t) => {
  const copy = { name: "App", subtitle: "Subtitle", keywords: "video", description: "Description", promotionalText: "Promotion" };
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const dir = tree(t, {
    "app.json": JSON.stringify({ expo: { version: "1.0" } }),
    "applestore/listing.json": JSON.stringify({ locales: { "en-US": copy }, reviewNotes: "Notes" }),
    ".env.archive": "ASC_KEY_ID=TEST\nASC_ISSUER_ID=test\nAPI_PRIVATE_KEYS_DIR=.",
    "AuthKey_TEST.p8": privateKey.export({ type: "pkcs8", format: "pem" }),
    "scripts/appstore-upload-meta.mjs": fs.readFileSync(path.join(SCRIPTS, "appstore-upload-meta.mjs")),
    "mock.mjs": `
      globalThis.fetch = async (url, { method }) => {
        console.log(method, url);
        const apps = url.includes("/apps?");
        const history = url.includes("/appStoreVersions?");
        const data = apps ? [{ id: "app", attributes: {} }] : [];
        const links = history ? { next: "/page2" } : {};
        return Response.json({ data, links }, { headers: { "X-Rate-Limit": "user-hour-rem:" + (url.endsWith("/page2") ? 9 : 10) } });
      };
    `,
  });
  fs.symlinkSync(path.join(SCRIPTS, "appstore"), path.join(dir, "scripts/appstore"), "dir");
  const result = spawnSync(process.execPath, ["--import", "./mock.mjs", "scripts/appstore-upload-meta.mjs", "--platform", "IOS", "--create-version"], { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /can need 10 requests and the key has 9 left/);
  assert.equal(result.stdout.match(/^GET /gm)?.length, 3);
  assert.doesNotMatch(result.stdout, /POST|PATCH|DELETE/);
});
