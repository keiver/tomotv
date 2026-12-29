#!/usr/bin/env node
/**
 * Playback regression suite driver.
 *
 * Plays every item in test/playback/manifest.json through the real app on a
 * booted iOS/tvOS simulator by deep-linking the player
 * (tomotv://player?videoId=<id>&probe=1), reads the probe event file the app
 * writes (services/playbackProbe.ts), and asserts:
 *   1. the playback state machine chose the expected mode (direct / localRemux
 *      / transcode) and never silently fell back to the server,
 *   2. playback actually advanced past the manifest's progressMin,
 *   3. for local-remux items, the loopback HLS the engine serves matches the
 *      committed baseline (stream layout; exact packet hashes for stream-copied
 *      video, tolerant frame/duration checks for on-device transcodes).
 *
 * The simulator shares the host network stack, so host ffmpeg/ffprobe read the
 * engine's 127.0.0.1 HLS directly. Validation runs AFTER the play window while
 * the app (and remux session) is still alive, never concurrently with playback.
 *
 * Usage:
 *   npm run test:playback                        all items, booted simulator
 *   npm run test:playback -- --only T05,T07      subset
 *   npm run test:playback -- --update-baselines  record baselines (known-good build)
 *   npm run test:playback -- --udid <UDID>       target (and boot) a specific simulator
 *   npm run test:playback -- --device "Main Bedroom"  a paired device, by devicectl name
 *   npm run test:playback -- --release           build Release for the simulator's platform, install it, run
 *   npm run test:playback -- --app <path.app>    install a simulator build first (npm run build:sim-release)
 *   npm run test:playback -- --list              print selected tests and exit
 *   npm run test:playback -- --preflight         check prerequisites only, play nothing
 *   npm run test:playback -- --verify-manifest   manifest/baseline agreement, no device needed
 *   npm run test:playback -- --json out.json     write the run record for CI
 *
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commandFailure, redactTestOutput } from "./lib/test-environment.mjs";
import { startLiveChannels, LIVE_CHANNEL_NAMES, LIVE_SOURCE_FILES } from "./playback-live-channels.mjs";
import { DEFAULT_TAG, startJellyfin, stopJellyfin, waitUntilUp, runWizard, createUsers, addTuner, addLibrary, jellyfinCall } from "./lib/jellyfin-rig.mjs";

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = path.join(ROOT, "test", "playback", "manifest.json");
const BASELINE_DIR = path.join(ROOT, "test", "playback", "baselines");
const PROBE_FILENAME = "playback-probe.jsonl";
const HASH_WINDOW_SECONDS = 30;

/** Directories that hold the fixtures, the same three make-test-media.mjs writes.
 *  Item lookup is anchored here, so a copy of a fixture elsewhere on the server
 *  cannot collide with a test title. */
const DEFAULT_FIXTURE_ROOTS = [
  path.join(os.homedir(), "Movies", "development-videos"),
  path.join(os.homedir(), "Music", "Development Audio"),
  path.join(os.homedir(), "Music", "Development Surround"),
].join(",");
const AUDIO_FILE = /\.(flac|mp3|m4a|wav|wma|oga|ogg|opus|aac)$/i;
const VIDEO_FILE = /\.(mkv|mp4|m4v|mov|webm|ts|m2ts|avi|mpg|mpeg|wmv|flv|3gp|rm)$/i;

/**
 * Recursively sort object keys so a value can be compared and stored as JSON.
 *
 * The engine plan arrives from a Swift [String: Any], and Swift
 * dictionaries have no stable iteration order (the hash seed changes per
 * process). Identical plans therefore serialise with different key orders on
 * every run, which made a plain JSON.stringify comparison fail 32 items on
 * content that had not changed at all. Canonicalising on the way in fixes both
 * the comparison and the baseline file's git diff.
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  return value;
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};

function fail(msg) {
  console.error(`\n✗ ${redactTestOutput(String(msg), process.env)}`);
  process.exit(1);
}

export function loadEnv(environment = process.env) {
  const env = {};
  for (const key of [
    "JELLYFIN_URL",
    "JELLYFIN_API_KEY",
    "JELLYFIN_USER",
    "JELLYFIN_PASSWORD",
    "JELLYFIN_ACCESS_TOKEN",
    "JELLYFIN_USER_ID",
    "JELLYFIN_DEVICE_ID",
    "BUNDLE_ID",
    "JELLYFIN_FIXTURE_ROOTS",
    "PROBE_HOST",
  ]) {
    if (environment[key]) env[key] = environment[key];
  }
  if (!env.JELLYFIN_URL || !env.JELLYFIN_API_KEY) throw new Error("Set JELLYFIN_URL and JELLYFIN_API_KEY in the environment");
  env.JELLYFIN_URL = env.JELLYFIN_URL.replace(/\/$/, "");
  env.BUNDLE_ID = env.BUNDLE_ID || "dev.keiver.tomotv";
  env.JELLYFIN_FIXTURE_ROOTS = env.JELLYFIN_FIXTURE_ROOTS || DEFAULT_FIXTURE_ROOTS;
  return env;
}

// ---------- Jellyfin ----------

export async function jf(env, pathname, init = {}) {
  const res = await fetch(`${env.JELLYFIN_URL}${pathname}`, {
    ...init,
    // Jellyfin 12 dropped X-Emby-Token: the same key answers 200 through this
    // header and 401 through that one, which read as a dead key for a whole run.
    headers: { Authorization: `MediaBrowser Token="${env.JELLYFIN_API_KEY}"`, ...(init.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Jellyfin ${pathname} -> HTTP ${res.status}`);
  return res;
}

/**
 * Map each manifest title to a Jellyfin item, anchored to the fixture directories.
 * Library names cannot carry the scope: a library nested inside another library's
 * folder indexes empty, and libraries sharing a path answer the same item ids.
 */
export async function resolveItems(env, items) {
  const roots = env.JELLYFIN_FIXTURE_ROOTS.split(",")
    .map((p) => p.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  await jf(env, "/Library/Refresh", { method: "POST" }).catch((e) => console.warn(`  library refresh failed (continuing): ${e.message}`));

  // Live channels are not files under the roots: the caller resolves them by name.
  const wanted = new Map(items.filter((m) => !m.live).map((m) => [m.title, m]));
  const resolved = new Map();
  const deadline = Date.now() + 90000;
  while (resolved.size < wanted.size && Date.now() < deadline) {
    const res = await jf(env, "/Items?Recursive=true&EnableTotalRecordCount=false&mediaTypes=Video,Audio&fields=Path");
    const { Items = [] } = await res.json();
    const hits = new Map();
    for (const it of Items) {
      if (!it.Path || !roots.includes(path.dirname(it.Path))) continue;
      // Tagged audio is named by embedded metadata title, not filename, so
      // the path stem is checked too.
      const stem = path.basename(it.Path).replace(/\.[^.]+$/, "");
      const title = wanted.has(it.Name) ? it.Name : wanted.has(stem) ? stem : null;
      if (!title) continue;
      if (!hits.has(title)) hits.set(title, new Map());
      hits.get(title).set(it.Id, it.Path);
    }
    // Two ids under one title means two files inside the roots share a name.
    const ambiguous = [...hits].filter(([, v]) => v.size > 1);
    if (ambiguous.length) {
      fail(
        `More than one item matches the same test title:\n  - ${ambiguous
          .map(([t, v]) => `${t}\n      ${[...v.values()].join("\n      ")}`)
          .join("\n  - ")}\n\nKeep one copy inside the fixture roots.`,
      );
    }
    // The source path comes along for expect.audioCopy, which compares the
    // engine's audio packets against the original file's.
    for (const [title, ids] of hits) {
      if (resolved.has(title)) continue;
      const [id, filePath] = [...ids][0];
      resolved.set(title, { id, path: filePath });
    }
    if (resolved.size < wanted.size) await sleep(5000);
  }

  const missing = [...wanted.keys()].filter((t) => !resolved.has(t));
  if (missing.length) {
    fail(
      `Not found under the fixture roots after rescan: ${missing.join(", ")}\n\n` +
        `Roots searched:\n  ${roots.join("\n  ")}\n\n` +
        `A file on disk that answers nothing here is not indexed: its folder has to sit inside a library Jellyfin scans, and a library nested inside another one indexes empty.`,
    );
  }
  return resolved;
}

/**
 * Per-packet payload hashes for one audio stream, timestamps excluded.
 *
 * This is what separates a stream COPY from a lossless re-encode. Both produce
 * byte-identical audio once decoded, and both report the same codec, channel
 * count and bit depth, so nothing in the stream summary can tell them apart.
 * The packet payloads can: a copy carries the source's exact frames, while a
 * re-encode rebuilds them with its own block sizes and prediction. PTS is
 * dropped because the engine rebases the timeline.
 */
async function audioPacketHashes(url, seconds = 20) {
  const { stdout } = await exec("ffmpeg", ["-v", "error", "-t", String(seconds), "-i", url, "-map", "0:a:0", "-c", "copy", "-f", "framemd5", "-"], {
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(",").pop().trim());
}

/**
 * Fraction of the served stream's packets that appear verbatim in the source.
 *
 * Deliberately a membership test rather than a positional one. An encoder can
 * mark the first packet with SKIP_SAMPLES priming, which the muxer consumes, so
 * the served stream can start one packet later than the file does while still
 * being a faithful copy. Comparing "first N of each" called that a re-encode
 * (T61 failed, T88 passed, on the same code path), which was the check being
 * wrong rather than the engine.
 *
 * A genuine re-encode shares essentially no payloads with the source, so the
 * ratio separates the two cleanly even though membership is the weaker relation.
 */
function copyRatio(served, source) {
  if (!served.length || !source.length) return 0;
  const pool = new Set(source);
  return served.filter((h) => pool.has(h)).length / served.length;
}

/**
 * Clear resume position + played flag so every run starts at 0. Without this,
 * resume from the previous run seeks the player forward, the engine's
 * seek-restart discards the early segments (and init.mp4 -> 404), and the
 * host-side hash of the first 30s has nothing to read.
 */
async function resetResume(env, itemId, resumeFrom = 0) {
  try {
    // EVERY user, not just the administrator. Resume state is per user, and the
    // app is signed in as whichever account you last used — on this server that
    // is the non-admin "demo". Resetting only the admin left the app's own
    // resume point intact, so each run of an item started where the previous one
    // stopped: T82 (a 30s file) resumed at 22.3s, played to the end, and the
    // session tore down before validation could probe it. The driver has no way
    // to know which account the app holds, and clearing all of them on a test
    // server costs nothing.
    if (!env._userIds) {
      const users = await (await jf(env, "/Users")).json();
      env._userIds = users.map((u) => u.Id).filter(Boolean);
    }
    await Promise.all(
      env._userIds.map((userId) =>
        jf(env, `/UserItems/${itemId}/UserData?userId=${userId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ PlaybackPositionTicks: Math.round(resumeFrom * 10_000_000), Played: false }),
        }),
      ),
    );
  } catch (e) {
    console.log(`    (note: resume reset failed: ${e.message})`);
  }
}

/**
 * Prove the app under test is signed in to the SAME server this run resolves
 * item ids from, by looking for its session on that server after the prewarm
 * launch.
 *
 * Without this the whole matrix fails identically and silently: every item
 * reports "Video not found or unavailable", because ids resolved here do not
 * exist on whatever server the app is actually pointed at. That cost a full
 * 55-item run and a long diagnosis, and the answer was one line of evidence.
 *
 * Polled, not sampled once: the app registers its session on its first
 * authenticated request, which lands a moment after launch.
 */
async function assertAppOnSameServer(env) {
  const deadline = Date.now() + 20000;
  let seen = [];
  while (Date.now() < deadline) {
    try {
      const res = await jf(env, "/Sessions");
      const sessions = await res.json();
      seen = [...new Set(sessions.map((s) => s.Client).filter(Boolean))];
      if (sessions.some((s) => (s.Client ?? "").toLowerCase().includes("tomo"))) return;
    } catch {
      // Server hiccup: keep polling until the deadline rather than failing on one bad read.
    }
    await sleep(2000);
  }
  fail(
    `The app never registered a session on ${env.JELLYFIN_URL}.\n\n` +
      `It is almost certainly signed in to a DIFFERENT server, in which case every item\n` +
      `resolved here is a 404 there and all ${"items"} fail as "Video not found or unavailable".\n\n` +
      `Clients seen on this server: ${seen.length ? seen.join(", ") : "none"}\n\n` +
      `Fix: set JELLYFIN_USER and JELLYFIN_PASSWORD in the environment so the run signs the app in itself\n` +
      `(dev builds only), or open the app, Settings -> sign out, reconnect to ${env.JELLYFIN_URL}, and re-run.\n` +
      `To confirm what it is talking to: lsof -nP -a -p $(pgrep -f 'TomoTV.app/TomoTV') -i`,
  );
}

/** The device id one target signs in under: no two targets share one. */
export function harnessDeviceId(target) {
  const key = createHash("sha256")
    .update(String(target.udid ?? target.name))
    .digest("hex")
    .slice(0, 12);
  return `tomotv-playback-harness-${key}`;
}

/**
 * Signs the app into JELLYFIN_URL through the dev-session deep link when the env names a
 * user; otherwise the app keeps its own account and assertAppOnSameServer checks it.
 */
export async function signInApp(env, target) {
  if (!env.JELLYFIN_USER || !env.JELLYFIN_PASSWORD) return false;
  const deviceId = harnessDeviceId(target);
  const authHeader = `MediaBrowser Client="Tomo TV", Device="Playback harness", DeviceId="${deviceId}", Version="0"`;
  const authRes = await fetch(`${env.JELLYFIN_URL}/Users/AuthenticateByName`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: authHeader },
    body: JSON.stringify({ Username: env.JELLYFIN_USER, Pw: env.JELLYFIN_PASSWORD }),
  });
  if (!authRes.ok) fail(`Sign-in as ${env.JELLYFIN_USER} on ${env.JELLYFIN_URL} failed: HTTP ${authRes.status}`);
  const auth = await authRes.json();
  const info = await (await fetch(`${env.JELLYFIN_URL}/System/Info/Public`)).json();
  // A device cannot reach this Mac's loopback, so it is handed the LAN address instead.
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((a) => a.family === "IPv4" && !a.internal)?.address;
  const appUrl = target.kind === "device" ? env.JELLYFIN_URL.replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/, `//${lan}`) : env.JELLYFIN_URL;
  const query = new URLSearchParams({
    server: appUrl,
    token: auth.AccessToken,
    userId: auth.User.Id,
    userName: auth.User.Name,
    serverName: info.ServerName ?? env.JELLYFIN_URL,
    serverId: info.Id ?? "",
    deviceId,
  });
  await openDeepLink(env, target, `tomotv://dev-session?${query}`);
  await sleep(8000);
  console.log(`Signed in as ${auth.User.Name} via dev-session (a fresh install shows tvOS's "Open in Tomo TV?" once; click Open)`);
  return true;
}

async function sessionPosition(env, itemId) {
  try {
    const res = await jf(env, "/Sessions");
    const sessions = await res.json();
    const s = sessions.find((x) => x.NowPlayingItem?.Id === itemId);
    return s ? (s.PlayState?.PositionTicks ?? 0) / 10000000 : null;
  } catch {
    return null;
  }
}

/** Jellyfin's log directory, readable when the server runs on this Mac. */
const JELLYFIN_LOG_DIR = process.env.JELLYFIN_LOG_DIR || path.join(os.homedir(), "Library", "Application Support", "jellyfin", "log");

/** Where Jellyfin's current log ends, so an item reads only what its own play wrote; null without a log. */
export function serverLogMark(dir = JELLYFIN_LOG_DIR) {
  try {
    const file = fs
      .readdirSync(dir)
      .filter((name) => /^log_\d+\.log$/.test(name))
      .sort()
      .at(-1);
    if (!file) return null;
    const full = path.join(dir, file);
    return { file: full, offset: fs.statSync(full).size };
  } catch {
    return null;
  }
}

/** The ffmpeg jobs Jellyfin started on this file since `mark`: its transcodes and subtitle extractions. */
export function serverJobsSince(mark, sourcePath) {
  if (!mark || !sourcePath) return null;
  let text;
  try {
    const fd = fs.openSync(mark.file, "r");
    const length = Math.max(0, fs.fstatSync(fd).size - mark.offset);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, mark.offset);
    fs.closeSync(fd);
    text = buffer.toString("utf8");
  } catch {
    return null;
  }
  const name = path.basename(sourcePath);
  const starts = text.split("\n").filter((line) => line.includes(name) && line.includes('/ffmpeg" '));
  return { transcodes: starts.filter((line) => line.includes("TranscodeManager:")).length, extractions: starts.filter((line) => line.includes("SubtitleEncoder:")).length };
}

// ---------- Simulator ----------

export async function simctl(cmdArgs, options = {}) {
  return exec("xcrun", ["simctl", ...cmdArgs], { timeout: 30000, ...options });
}

// xcode-select points at CommandLineTools on the dev Mac, so `xcrun devicectl`
// finds nothing. Same path transcode-bench.mjs uses.
const DEVICECTL = "/Applications/Xcode.app/Contents/Developer/usr/bin/devicectl";

export async function devicectl(cmdArgs, options = {}) {
  return exec(DEVICECTL, cmdArgs, { timeout: 180000, ...options });
}

/**
 * What the run drives: a simulator, or a paired device named as devicectl names it.
 *
 * A device is not a nicety. Everything below the app differs there — a real
 * VideoToolbox, a real disk, a real network — and the simulator has no HEVC
 * decoder at all, so a whole class of item can only be judged on hardware.
 */
export async function pickTarget() {
  const name = opt("--device");
  if (!name) return { kind: "sim", ...(await pickSimulator()) };
  const { stdout } = await devicectl(["list", "devices"]).catch((e) => {
    throw new Error(`devicectl failed: ${e.stderr || e.message}`);
  });
  const row = stdout.split("\n").find((l) => l.includes(name));
  if (!row) throw new Error(`No paired device named "${name}":\n${stdout}`);
  // "available (paired)" is a sleeping device, not an absent one: devicectl opens a
  // tunnel on demand. Only "unavailable" is out of reach.
  if (row.includes("unavailable")) throw new Error(`Device "${name}" is unavailable: ${row.trim()}`);
  return { kind: "device", name, udid: null };
}

export function describeTarget(target) {
  return target.kind === "sim" ? `${target.name} (${target.udid})` : `${target.name} (paired device)`;
}

/** Opens a deep link. A device has no `openurl`, so the app is relaunched onto it. */
/** A link can carry a session token, so a failed open is rethrown without the command line. */
export async function openDeepLink(env, target, url) {
  if (target.kind === "sim") {
    await simctl(["openurl", target.udid, url]).catch((error) => {
      throw commandFailure("simctl openurl", error, [url]);
    });
    return;
  }
  await devicectl(["device", "process", "launch", "--device", target.name, "--terminate-existing", "--payload-url", url, env.BUNDLE_ID]).catch((error) => {
    throw commandFailure("devicectl process launch", error, [url]);
  });
}

/** No devicectl equivalent: every device launch above carries --terminate-existing. */
async function terminateApp(env, target) {
  if (target.kind === "sim") await simctl(["terminate", target.udid, env.BUNDLE_ID]).catch(() => {});
}

async function assertInstalled(env, target) {
  if (target.kind === "sim") {
    await simctl(["get_app_container", target.udid, env.BUNDLE_ID, "app"]);
    return;
  }
  const { stdout } = await devicectl(["device", "info", "apps", "--device", target.name, "--bundle-id", env.BUNDLE_ID]);
  if (!stdout.includes(env.BUNDLE_ID)) throw new Error(`${env.BUNDLE_ID} is not installed on ${target.name}`);
}

/** Builds the Release configuration for the simulator's platform with scripts/build-sim-release.sh and answers the .app path. */
async function buildReleaseApp(target) {
  if (target.kind !== "sim") throw new Error("--release builds for a simulator; a device runs the build installed on it");
  const platform = target.deviceTypeIdentifier?.includes("Apple-TV") ? "tvos" : "ios";
  console.log(`Building Release for the ${platform} simulator (scripts/build-sim-release.sh ${platform})...`);
  const { stdout } = await exec("bash", [path.join(ROOT, "scripts", "build-sim-release.sh"), platform], { cwd: ROOT, timeout: 3600000, maxBuffer: 1e7 });
  return stdout.trim().split("\n").at(-1);
}

/** Installs a simulator build over the one the simulator has; the app's data, sign-in included, stays. */
async function installApp(target, appPath) {
  if (target.kind !== "sim") throw new Error("--app installs a simulator build; a device runs the build installed on it");
  if (!fs.existsSync(path.join(appPath, "Info.plist"))) throw new Error(`${appPath} is not an app bundle`);
  await simctl(["install", target.udid, appPath], { timeout: 180000 });
}

/** "2.2.15 (48), JS in the app" for the build a simulator runs; null on a device. */
async function describeInstalledApp(env, target) {
  if (target.kind !== "sim") return null;
  const app = (await simctl(["get_app_container", target.udid, env.BUNDLE_ID, "app"])).stdout.trim();
  const read = async (key) => (await exec("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, path.join(app, "Info.plist")])).stdout.trim();
  const bundled = fs.existsSync(path.join(app, "main.jsbundle"));
  return `${await read("CFBundleShortVersionString")} (${await read("CFBundleVersion")}), ${bundled ? "JS in the app" : "JS from Metro"}`;
}

/**
 * Receives the app's probe events. The deep link names this listener and the app POSTs each
 * event the moment it happens, so an item ends on the event itself, never on a file read back.
 */
export async function startProbeListener() {
  const received = [];
  let wake = null;
  let unseen = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        received.push(JSON.parse(body));
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(204).end();
      if (wake) wake();
      else unseen = true;
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  return {
    port: server.address().port,
    /** Drops what an earlier item sent, so a late event from it cannot count for the next. */
    reset() {
      received.length = 0;
      unseen = false;
    },
    events(itemId) {
      return received.filter((e) => e.itemId === itemId);
    },
    /** Resolves on the next event, or when `ms` runs out. */
    next(ms) {
      if (unseen) {
        unseen = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const timer = setTimeout(done, Math.max(0, ms));
        function done() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = done;
      });
    },
    close() {
      server.close();
    },
  };
}

/**
 * The Mac's address as the target reaches it: loopback from a simulator; from a device, the
 * address of the interface that routes to the device's own session on Jellyfin.
 */
export async function probeHost(env, target) {
  if (env.PROBE_HOST) return env.PROBE_HOST;
  if (target.kind === "sim") return "127.0.0.1";
  const sessions = await (await jf(env, "/Sessions")).json();
  // A session from one of this Mac's own addresses is a simulator, whatever interface it came in on.
  const own = new Set(Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address)));
  const remote = sessions
    .map((s) => ({ ...s, ip: (s.RemoteEndPoint ?? "").replace(/^::ffff:/, "") }))
    .filter((s) => (s.Client ?? "").toLowerCase().includes("tomo") && s.ip && !own.has(s.ip))
    .sort((x, y) => Date.parse(y.LastActivityDate ?? 0) - Date.parse(x.LastActivityDate ?? 0))[0];
  if (!remote) throw new Error(`no device session on ${env.JELLYFIN_URL} to route the probe to; set PROBE_HOST`);
  const { stdout } = await exec("route", ["-n", "get", remote.ip]);
  const iface = stdout.match(/interface:\s*(\S+)/)?.[1];
  const address = iface && os.networkInterfaces()[iface]?.find((a) => a.family === "IPv4" && !a.internal)?.address;
  if (!address) throw new Error(`no IPv4 address on ${iface ?? "the interface"} that routes to ${remote.ip}; set PROBE_HOST`);
  return address;
}

/** Throws rather than exiting, so --preflight can report it beside the other checks. */
export async function pickSimulator() {
  const udid = opt("--udid");
  const { stdout } = await simctl(["list", "devices", "-j"]);
  const devices = Object.values(JSON.parse(stdout).devices).flat();
  if (udid) {
    const dev = devices.find((d) => d.udid === udid);
    if (!dev) throw new Error(`No simulator with UDID ${udid}`);
    if (dev.state !== "Booted") {
      console.log(`Booting ${dev.name}...`);
      await simctl(["boot", udid]);
      await simctl(["bootstatus", udid], { timeout: 120000 });
    }
    return dev;
  }
  const booted = devices.filter((d) => d.state === "Booted");
  if (booted.length !== 1) {
    throw new Error(
      `Need exactly one booted simulator (found ${booted.length}). Boot one or pass --udid <UDID>.\n` +
        devices
          .filter((d) => d.isAvailable)
          .map((d) => `  ${d.udid}  ${d.name}`)
          .join("\n"),
    );
  }
  return booted[0];
}

// ---------- ffmpeg validation ----------

async function ffprobeStreams(url) {
  // Deep probe on purpose. E-AC-3's JOC (Atmos) marker only surfaces once the
  // decoder has parsed enough frames, so at default depth the profile comes back
  // empty and Atmos looks lost when it is merely unread.
  const { stdout } = await exec("ffprobe", ["-v", "error", "-analyzeduration", "20M", "-probesize", "20M", "-of", "json", "-show_streams", "-i", url], {
    timeout: 90000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const streams = JSON.parse(stdout).streams || [];
  const byType = { video: [], audio: [], subtitle: [] };
  // Channel layout and bit depth alongside the codec name. A codec check alone
  // cannot see a downmix or a 24-to-16-bit truncation, and those are exactly
  // the two ways the audio path degrades silently.
  const audioDetail = [];
  for (const s of streams) {
    if (byType[s.codec_type]) byType[s.codec_type].push(s.codec_name);
    if (s.codec_type === "audio") {
      audioDetail.push({
        codec: s.codec_name,
        // "Dolby Digital Plus + Dolby Atmos" for E-AC-3 carrying JOC. This is
        // how Atmos survival is proven without a receiver: the object metadata
        // rides inside the elementary stream, so if the profile still names it,
        // the pipeline did not strip it.
        profile: s.profile ?? null,
        channels: s.channels ?? null,
        layout: s.channel_layout ?? null,
        bitDepth: Number(s.bits_per_raw_sample) || null,
      });
    }
  }
  byType.audioDetail = audioDetail;
  // Not enumerable: the baselines compare this object as JSON.
  Object.defineProperty(byType, "resolution", { value: streams.filter((s) => s.codec_type === "video").map((s) => `${s.width}x${s.height}`) });
  return byType;
}

/**
 * framemd5 over the first HASH_WINDOW_SECONDS of one stream.
 * copy=true hashes the untouched packets (bit-exact for stream-copied video,
 * and the lines embed PTS so timeline shifts change the digest). copy=false
 * decodes (frame count + last PTS are the stable signal for transcoded media).
 */
async function framemd5(url, mapSpec, copy) {
  const codecArgs = copy ? ["-c", "copy"] : [];
  const { stdout } = await exec("ffmpeg", ["-v", "error", "-t", String(HASH_WINDOW_SECONDS), "-i", url, "-map", mapSpec, ...codecArgs, "-f", "framemd5", "-"], {
    timeout: 180000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const lines = stdout.split("\n").filter((l) => l && !l.startsWith("#"));
  const tb = stdout.match(/#tb 0: (\d+)\/(\d+)/);
  const tbNum = tb ? Number(tb[1]) / Number(tb[2]) : 0;
  const lastPts = lines.length ? Number(lines[lines.length - 1].split(",")[2]) * tbNum : 0;
  return { digest: createHash("md5").update(stdout).digest("hex"), frames: lines.length, lastPtsSec: Number(lastPts.toFixed(2)) };
}

/** Container duration in seconds, or null when ffprobe cannot read it. */
async function mediaDuration(file) {
  try {
    const { stdout } = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { timeout: 20000 });
    const seconds = Number(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

/** The audio rendition carrying the file's first audio stream: its position in the master, whatever language the account prefers. */
export function sourceOrderAudioIndex(planAudio) {
  if (!Array.isArray(planAudio) || planAudio.length < 2) return 0;
  const first = planAudio.reduce((lowest, entry) => (entry.streamIndex < lowest.streamIndex ? entry : lowest));
  return Number(/^a(\d+)$/.exec(first.rendition ?? "")?.[1] ?? 0);
}

/** A baseline record with its audio in source order: the engine lists the preferred language first, and that follows the account. */
export function inSourceOrder(record) {
  const byJson = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  const streams = record.streams && { ...record.streams, audio: [...(record.streams.audio ?? [])].sort(), audioDetail: [...(record.streams.audioDetail ?? [])].sort(byJson) };
  const plan = record.enginePlan?.audio
    ? { ...record.enginePlan, audio: [...record.enginePlan.audio].sort((a, b) => a.streamIndex - b.streamIndex).map(({ rendition, active, ...entry }) => entry) }
    : record.enginePlan;
  return { ...record, streams, enginePlan: plan };
}

// Match VideoCodecDeclaration.validateLevel for the binary running the probe.
const avcLevelLimits = new Map([
  ["Mac Catalyst", 50],
  ["tvOS", 51],
  ["iOS", 52],
  ["iPadOS", 52],
  ["iPad on Mac", 52],
]);

export function primaryEncodeProblem(plan, platform) {
  const { primaryCodecs, video } = plan ?? {};
  const output = video?.output;
  if (typeof primaryCodecs !== "string" || !primaryCodecs || !output) return "missing primary encoder declaration";
  if (!(output.width > 0 && output.height > 0) || output.width !== video.source?.width || output.height !== video.source?.height) return "primary encode changed dimensions";
  if (!(output.bitRate > 0 && output.bitRate <= video.source?.bitRate)) return "invalid primary encoder bitrate";
  if (output.codec === "hevc") {
    const hevc = /^hvc1\.2\.[\da-fA-F]{1,8}\.([LH])(\d{1,3})(?:\.[\da-fA-F]{1,2}){0,6}$/.exec(primaryCodecs);
    if (hevc) {
      const level = Number(hevc[2]);
      if (level >= (hevc[1] === "H" ? 120 : 1) && level <= 153) return null;
    }
  } else if (output.codec === "h264") {
    const limit = avcLevelLimits.get(platform);
    if (!limit) return `missing or unknown dev-prefs platform for H.264: ${platform}`;
    const avc = /^avc1\.(?:42|4[dD]|64)[\da-fA-F]{2}([\da-fA-F]{2})$/.exec(primaryCodecs);
    if (avc) {
      const level = parseInt(avc[1], 16);
      if (level > 0 && level <= limit) return null;
      return `unexpected primary encoder declaration ${primaryCodecs} for ${platform} (H.264 limit ${limit / 10})`;
    }
  }
  return `unexpected primary encoder declaration ${primaryCodecs} for ${output.codec}`;
}

export function localSdrPlanProblem(plan) {
  if (!plan) return "missing engine plan for local SDR";
  const { localSdr, sdrRejections, video } = plan;
  if (!localSdr) return "no local SDR encoder selected" + (sdrRejections?.length ? ` (${sdrRejections.join(", ")})` : "");
  if (!/^(hvc1|avc1)\./.test(localSdr.codecs)) return `unexpected local SDR codec ${localSdr.codecs}`;
  if (!(localSdr.width > 0 && localSdr.height > 0) || localSdr.width !== video?.source?.width || localSdr.height !== video?.source?.height) {
    return "local SDR dimensions missing or different from source";
  }
  return null;
}

export function localSdrProblem(codecs, served) {
  const expected = codecs?.startsWith("hvc1.") ? "hevc" : codecs?.startsWith("avc1.") ? "h264" : null;
  if (!expected) return `Unexpected local SDR declaration: ${codecs || "missing CODECS"}`;
  if (served?.codec_name !== expected) return `SDR variant serves ${served?.codec_name ?? "no video"}, expected ${expected}`;
  for (const key of ["color_transfer", "color_primaries", "color_space"]) {
    if (served[key] !== "bt709") return `SDR ${key} is ${served[key] ?? "unknown"}, expected bt709`;
  }
  return null;
}

async function validateRemuxOutput(item, masterUrl, updateBaselines, sourcePath, events = []) {
  const problems = [];
  const streams = await ffprobeStreams(masterUrl);
  const expect = item.expect || {};
  // The engine's own account of what it decided, emitted from the pipeline
  // thread the moment the renditions exist (services/localRemux.ts). Everything
  // else here infers the decision from the output; this is the one source that
  // reports it.
  const plan = events.find((e) => e.event === "enginePlan") || null;

  if (expect.video && !streams.video.includes(expect.video)) problems.push(`video codec ${JSON.stringify(streams.video)}, expected ${expect.video}`);
  if (expect.audio && !streams.audio.includes(expect.audio)) problems.push(`audio codec ${JSON.stringify(streams.audio)}, expected ${expect.audio}`);
  if (expect.subtitles !== undefined && streams.subtitle.length !== expect.subtitles) problems.push(`${streams.subtitle.length} subtitle renditions, expected ${expect.subtitles}`);
  if (expect.audioRenditions !== undefined && streams.audio.length !== expect.audioRenditions) problems.push(`${streams.audio.length} audio renditions, expected ${expect.audioRenditions}`);

  // Guards the two silent degradations: losing channels to a downmix, and
  // losing depth because the encoder's first sample format was 16-bit.
  if (expect.audioChannels !== undefined && !streams.audioDetail.some((a) => a.channels === expect.audioChannels)) {
    problems.push(`audio channels ${JSON.stringify(streams.audioDetail.map((a) => a.channels))}, expected ${expect.audioChannels}`);
  }
  if (expect.audioBitDepth !== undefined && !streams.audioDetail.some((a) => a.bitDepth === expect.audioBitDepth)) {
    problems.push(`audio bit depth ${JSON.stringify(streams.audioDetail.map((a) => a.bitDepth))}, expected ${expect.audioBitDepth}`);
  }

  // Atmos survival, provable without a receiver: the JOC object metadata lives
  // inside the E-AC-3 elementary stream, so if the decoder still names the
  // profile on what the engine serves, the pipeline preserved it.
  if (expect.audioProfile !== undefined && !streams.audioDetail.some((a) => a.profile === expect.audioProfile)) {
    problems.push(`audio profile ${JSON.stringify(streams.audioDetail.map((a) => a.profile))}, expected ${JSON.stringify(expect.audioProfile)}`);
  }

  // Proves the audio was COPIED rather than re-encoded, which no amount of
  // stream metadata can show: identical codec, channels and depth result either
  // way. Only the packet payloads differ.
  if (expect.audioCopy) {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      problems.push(`audioCopy check needs the source file; Jellyfin reported ${sourcePath || "no path"}`);
    } else {
      // The source window is wider than the served one so a packet-level offset
      // (encoder priming) cannot push served packets outside it.
      const [served, original] = await Promise.all([audioPacketHashes(masterUrl, 20), audioPacketHashes(sourcePath, 40)]);
      if (!served.length || !original.length) problems.push("audioCopy check could not hash one of the streams");
      else {
        const ratio = copyRatio(served, original);
        if (ratio < 0.95) problems.push(`only ${(ratio * 100).toFixed(1)}% of audio packets match the source: stream was re-encoded, not copied`);
      }
    }
  }

  // Cross-check the engine's claim against the packet evidence. These two
  // disagreeing is the interesting failure: it means the engine believes it is
  // copying while the bytes say otherwise (or the reverse), which no
  // single-sided check can catch.
  if (plan) {
    const copied = plan.audio.filter((track) => track.action === "copy");
    if (expect.audioCopy && copied.length === 0) {
      problems.push(`engine reports every audio track encoded (${plan.audio.map((t) => t.encoder || "?").join(", ")}) but the manifest expects a copy`);
    }
    if (expect.audioCopy === false && copied.length > 0) {
      problems.push(`engine reports audio stream ${copied.map((t) => t.streamIndex).join(", ")} copied, but the manifest expects a re-encode`);
    }
  } else if (item.expect) {
    problems.push("no enginePlan event: the remux engine did not report its decisions (native emitter or its JS listener is broken)");
  }

  if (expect.localSdr || expect.videoRange || expect.subtitles !== undefined || expect.tier !== undefined || expect.imageSubtitleSets !== undefined) {
    const master = await (await fetch(masterUrl, { signal: AbortSignal.timeout(10000) })).text();
    if (expect.videoRange && !master.includes(`VIDEO-RANGE=${expect.videoRange}`)) problems.push(`master playlist missing VIDEO-RANGE=${expect.videoRange}`);

    // The harness link carries every fixture, so a ladder-eligible item's master names the copy alone.
    const variants = [];
    {
      const lines = master.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
        const uri = lines.slice(i + 1).find((line) => line.trim() && !line.startsWith("#")) ?? "";
        variants.push({
          uri: uri.trim(),
          line: lines[i],
          audio: /AUDIO="([^"]*)"/.exec(lines[i])?.[1] ?? null,
          subs: /SUBTITLES="([^"]*)"/.exec(lines[i])?.[1] ?? null,
          bandwidth: Number(/BANDWIDTH=(\d+)/.exec(lines[i])?.[1] ?? 0),
          codecs: /CODECS="([^"]*)"/.exec(lines[i])?.[1] ?? "",
        });
      }
    }
    if (expect.localSdr) {
      const copy = variants.find((v) => v.uri === "media.m3u8");
      const sdr = variants.find((v) => v.uri === "sdr.m3u8");
      const size = (variant) => /RESOLUTION=(\d+x\d+)/.exec(variant.line)?.[1];
      const range = /,VIDEO-RANGE=(PQ|HLG)(?:,|$)/.exec(copy?.line)?.[1];
      if (!range || (expect.videoRange && range !== expect.videoRange) || !sdr?.line.includes("VIDEO-RANGE=SDR")) {
        problems.push("expected both the original HDR stream and local SDR video in the master");
      } else if (copy.audio !== sdr.audio || copy.subs !== sdr.subs) {
        problems.push("HDR and SDR versions use different rendition groups");
      } else if (!size(copy) || size(copy) !== size(sdr)) {
        problems.push(`SDR video is ${size(sdr)}, the original ${size(copy)}`);
      }
      try {
        const { stdout } = await exec(
          "ffprobe",
          ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,color_transfer,color_primaries,color_space,width,height", "-of", "json", new URL("sdr.m3u8", masterUrl).href],
          {
            timeout: 90000,
          },
        );
        const served = JSON.parse(stdout).streams?.[0];
        const problem = localSdrProblem(sdr?.codecs, served);
        if (problem) problems.push(problem);
        else if (size(sdr) !== `${served.width}x${served.height}`) problems.push("SDR video dimensions differ from its declaration");
      } catch (e) {
        problems.push(`SDR variant did not open: ${e.message}`);
      }
    }
    if (expect.tier === "copy" || expect.localSdr) {
      const rungs = variants.filter((v) => /^t\d+\.m3u8$/.test(v.uri));
      if (rungs.length > 0) problems.push(`master playlist lists ${rungs.length} server rungs on a link that carries the copy`);
      if (master.includes('GROUP-ID="audio-lo"')) problems.push("master playlist declares the server audio group on a link that carries the copy");
      if (!variants.some((v) => v.uri === "media.m3u8")) problems.push("master playlist withholds the on-device copy on a link that carries it");
    }

    // Without this, the player cannot rule out captions embedded in the video
    // and offers a legible option with an empty title that AVKit lists as "CC"
    // and that draws nothing. Seen on T88, which has no subtitle streams at all.
    // A source whose copied packets carry A/53 captions names a group instead.
    if (variants.some((v) => !v.line.includes("CLOSED-CAPTIONS="))) problems.push("an EXT-X-STREAM-INF does not declare CLOSED-CAPTIONS, so the player will offer a phantom CC track");

    // Apple's authoring specification requires these on every variant that has
    // video: RESOLUTION (9.2), FRAME-RATE (9.15) and AVERAGE-BANDWIDTH (9.14).
    // All three describe the source we copy and come from Jellyfin's metadata.
    for (const [attribute, requirement] of [
      ["RESOLUTION=", "9.2"],
      ["FRAME-RATE=", "9.15"],
      ["AVERAGE-BANDWIDTH=", "9.14"],
    ]) {
      if (!master.includes(attribute)) problems.push(`EXT-X-STREAM-INF is missing ${attribute.slice(0, -1)}, required by authoring spec ${requirement}`);
    }

    // The whole CODECS string, not just its presence. Every combination was
    // diffed against the string Jellyfin publishes for the same bitstream, so
    // this pins the formula end to end rather than trusting it.
    if (expect.codecs) {
      const actual = /CODECS="([^"]*)"/.exec(master)?.[1];
      if (actual !== expect.codecs) problems.push(`CODECS is ${JSON.stringify(actual ?? null)}, expected ${JSON.stringify(expect.codecs)}`);
    }

    // The count above is what ffprobe found in the served stream. This is what
    // the master playlist ADVERTISES, which is a different claim and the one
    // the app resolves a viewer's pick against.
    //
    // A disc's PGS tracks carry no language and no title, so Jellyfin labels
    // every one of them identically. That collapsed the app's lookup onto the
    // last track and made AVKit list a column of identical rows, and nothing
    // here could see it: T85 and T86 validate "none", so the suite only proved
    // they played. Prove the group is well formed instead — distinct names, and
    // the single DEFAULT=YES RFC 8216 allows.
    if (expect.subtitles !== undefined) {
      const renditions = master.split("\n").filter((line) => line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=SUBTITLES"));
      const names = renditions.map((line) => /NAME="([^"]*)"/.exec(line)?.[1] ?? "");
      const defaults = renditions.filter((line) => line.includes("DEFAULT=YES"));

      if (renditions.length !== expect.subtitles) problems.push(`master playlist advertises ${renditions.length} subtitle renditions, expected ${expect.subtitles}`);
      if (new Set(names).size !== names.length) {
        const repeated = [...new Set(names.filter((name, at) => names.indexOf(name) !== at))];
        problems.push(`subtitle renditions share names (${repeated.map((name) => JSON.stringify(name)).join(", ")}): a pick cannot resolve to one track`);
      }
      if (defaults.length > 1) problems.push(`${defaults.length} subtitle renditions marked DEFAULT=YES; RFC 8216 allows one per group and AVFoundation rejects the playlist`);
      if (names.some((name) => !name)) problems.push("a subtitle rendition carries no NAME attribute");

      // Order and SDH CHARACTERISTICS, rendition by rendition (authoring spec 9.17 and 4.5).
      if (expect.subtitleRenditions) {
        const actual = renditions.map((line, at) => ({ name: names[at], characteristics: /CHARACTERISTICS="([^"]*)"/.exec(line)?.[1] ?? null }));
        if (JSON.stringify(actual) !== JSON.stringify(expect.subtitleRenditions))
          problems.push(`subtitle renditions are ${JSON.stringify(actual)}, expected ${JSON.stringify(expect.subtitleRenditions)}`);
      }

      // AVKit withholds a FORCED=YES rendition from the subtitle picker, as
      // something it applies for the viewer rather than something the viewer
      // picks — and then does not apply it. A group where every member is
      // forced is therefore a group the viewer cannot reach at all: T05 shipped
      // one and lost its only subtitle track, on screen and in the picker.
      if (renditions.length > 0 && renditions.every((line) => line.includes("FORCED=YES"))) {
        problems.push(`all ${renditions.length} subtitle renditions are FORCED=YES, so AVKit offers the viewer no way to reach any of them`);
      }
    }

    // Everything above proves a rendition is ADVERTISED. None of it proves a
    // bitmap decoded, and those are different claims: a zlib-compressed PGS
    // track on a build without zlib advertises normally and draws nothing.
    // The engine's own display-set manifest is the only evidence of pixels.
    if (expect.imageSubtitleSets !== undefined) {
      const uris = master
        .split("\n")
        .filter((line) => line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=SUBTITLES"))
        .map((line) => /URI="([^"]+)"/.exec(line)?.[1])
        .filter(Boolean);

      const counts = [];
      for (const uri of uris) {
        const stream = /sub(\d+)\.m3u8/.exec(uri)?.[1];
        if (!stream) continue;
        // Only an image track serves a pgsN.json; a text track 404s here.
        const url = new URL(`pgs${stream}.json`, new URL(uri, masterUrl)).href;
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => null);
        if (!res?.ok) continue;
        const manifest = await res.json().catch(() => null);
        if (manifest) counts.push({ stream: Number(stream), sets: manifest.events?.length ?? 0 });
      }

      const total = counts.reduce((sum, entry) => sum + entry.sets, 0);
      if (total < expect.imageSubtitleSets) {
        const detail = counts.length ? counts.map((c) => `stream ${c.stream}: ${c.sets}`).join(", ") : "no pgsN.json served by the session";
        problems.push(`image subtitle tracks decoded ${total} display sets, expected at least ${expect.imageSubtitleSets} (${detail})`);
      }
    }
  }

  // Everything above needs no baseline, so it now runs for `validate: "none"`
  // items too. Their expect blocks used to be dead: the whole function was
  // gated on the hash policy, which is why T85's 13 identically-named PGS
  // renditions got past the very check written for them.
  if (item.validate === "none") return { problems, note: problems.length ? "FAIL" : "expect only" };

  const exact = item.validate === "copy";
  const video = await framemd5(masterUrl, "0:v:0", exact);
  // Some sources carry no audio at all (T27's VC1 wmv is video-only).
  const audio = streams.audio.length > 0 ? await framemd5(masterUrl, `0:a:${sourceOrderAudioIndex(plan?.audio)}`, false) : null;

  const baselinePath = path.join(BASELINE_DIR, `${item.id}.json`);
  const current = inSourceOrder({
    streams,
    // Pinned like the streams are: a change in which soundtracks the engine
    // copies, which encoder it picks, or the layout and depth it targets is
    // exactly the kind of silent regression the output-side probes missed.
    // The session token is deliberately absent from the emitted payload, and
    // canonical() sorts the keys Swift hands over in arbitrary
    // order, so this is stable run to run.
    enginePlan: plan ? canonical({ video: plan.video, audio: plan.audio }) : null,
    video: { policy: item.validate, ...video },
    audio: audio ? { frames: audio.frames, lastPtsSec: audio.lastPtsSec } : null,
  });
  if (!exact) delete current.video.digest;

  if (updateBaselines) {
    // Refuse to pin a truncated capture. T27's baseline was recorded from one:
    // 449 frames ending at 17.92s inside a 30s window, because the item had
    // resumed mid-file and the engine's seek-restart discarded the early
    // segments. It recorded silently and only surfaced as a failure a run
    // later, where it read like a regression instead of a bad baseline.
    const sourceSeconds = sourcePath ? await mediaDuration(sourcePath) : null;
    const expectedWindow = sourceSeconds ? Math.min(HASH_WINDOW_SECONDS, sourceSeconds) : HASH_WINDOW_SECONDS;
    if (video.lastPtsSec < expectedWindow - 3) {
      problems.push(
        `refusing to write a truncated baseline: video reaches only ${video.lastPtsSec}s of an expected ${expectedWindow.toFixed(1)}s window ` +
          `(${video.frames} frames). The session was probably restarted by a seek, or playback ran past the end of the file.`,
      );
      return { problems, note: "capture rejected" };
    }
    fs.writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n");
    return { problems, note: "baseline written" };
  }

  if (!fs.existsSync(baselinePath)) {
    problems.push(`no baseline (run with --update-baselines on a known-good build)`);
    return { problems };
  }
  const base = inSourceOrder(JSON.parse(fs.readFileSync(baselinePath, "utf8")));

  if (JSON.stringify(base.streams) !== JSON.stringify(current.streams)) problems.push(`stream layout changed: ${JSON.stringify(current.streams)} vs baseline ${JSON.stringify(base.streams)}`);
  // canonical() on the baseline too, so baselines written before the plan was
  // canonicalised still compare on content rather than key order.
  if (JSON.stringify(canonical(base.enginePlan)) !== JSON.stringify(current.enginePlan)) {
    problems.push(`engine plan changed: ${JSON.stringify(current.enginePlan)} vs baseline ${JSON.stringify(base.enginePlan)}`);
  }
  if (exact && base.video.digest !== video.digest) problems.push(`stream-copied video packet hashes diverged from baseline (bitstream or timestamps changed)`);
  const frameTolerance = Math.max(5, base.video.frames * 0.05);
  if (Math.abs(base.video.frames - video.frames) > frameTolerance) problems.push(`video frames in first ${HASH_WINDOW_SECONDS}s: ${video.frames} vs baseline ${base.video.frames}`);
  if (Math.abs(base.video.lastPtsSec - video.lastPtsSec) > 2) problems.push(`video last PTS ${video.lastPtsSec}s vs baseline ${base.video.lastPtsSec}s`);
  if (base.audio && audio) {
    const audioFrameTolerance = Math.max(10, base.audio.frames * 0.05);
    if (Math.abs(base.audio.frames - audio.frames) > audioFrameTolerance) problems.push(`audio frames in first ${HASH_WINDOW_SECONDS}s: ${audio.frames} vs baseline ${base.audio.frames}`);
    if (Math.abs(base.audio.lastPtsSec - audio.lastPtsSec) > 2) problems.push(`audio last PTS ${audio.lastPtsSec}s vs baseline ${base.audio.lastPtsSec}s`);
  } else if (!!base.audio !== !!audio) {
    problems.push(`audio presence changed: ${audio ? "now has audio" : "audio disappeared"} vs baseline`);
  }
  return { problems };
}

/**
 * Server-lane subtitle-sync invariant (validate: "subsync", mode: transcode): the subtitle
 * rendition's time base lands within half a second of the first media segment's time. A WebVTT
 * cut by the engine carries X-TIMESTAMP-MAP (MPEGTS:0 on a timeline that starts at 0); a text
 * sidecar handed through whole carries none, so its cues are absolute source time and the media
 * timeline must start at 0. A track inside the file never reaches a server lane: Jellyfin reads
 * the whole film to answer for it.
 */
async function validateSubtitleSync(masterUrl) {
  const problems = [];
  const get = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`GET ${res.status} ${new URL(url).pathname}`);
    return res.text();
  };
  const firstUri = (playlist) =>
    playlist
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));

  const master = await get(masterUrl);
  const subMedia = master.split("\n").find((l) => l.startsWith("#EXT-X-MEDIA:") && l.includes("TYPE=SUBTITLES"));
  const subUri = subMedia?.match(/URI="([^"]+)"/)?.[1];
  if (!subUri) return ["master playlist has no subtitle rendition (the fixture's text sidecar is missing, or renditions were dropped)"];

  const videoPlaylistUri = firstUri(master);
  if (!videoPlaylistUri) return ["master playlist has no variant stream"];
  const videoPlaylistUrl = new URL(videoPlaylistUri, masterUrl).href;
  const mediaPlaylist = await get(videoPlaylistUrl);
  const segUri = firstUri(mediaPlaylist);
  if (!segUri) return ["video media playlist has no segments yet"];
  // An fMP4 segment only parses behind its init section, so the pair is probed as one file.
  const mapUri = mediaPlaylist.match(/#EXT-X-MAP:URI="([^"]+)"/)?.[1];
  let probeTarget = new URL(segUri, videoPlaylistUrl).href;
  if (mapUri) {
    const bytes = async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`GET ${res.status} ${new URL(url).pathname}`);
      return Buffer.from(await res.arrayBuffer());
    };
    const [init, media] = await Promise.all([bytes(new URL(mapUri, videoPlaylistUrl).href), bytes(probeTarget)]);
    probeTarget = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-subsync-")), "segment.mp4");
    fs.writeFileSync(probeTarget, Buffer.concat([init, media]));
  }

  // The app session is still alive here, and its AVPlayer read-ahead can trip
  // Jellyfin's gap-seek (kills the from-zero ffmpeg mid-probe -> transient 5XX
  // on segment 0, server-logged as "A task was canceled"). A delayed retry
  // lands after the seek settles and spawns a fresh from-zero job.
  // The target can be a server URL carrying the session's key: a failure names ffprobe, not its arguments.
  const probeSegment = () =>
    exec("ffprobe", ["-v", "error", "-of", "json", "-show_format", "-i", probeTarget], { timeout: 60000, maxBuffer: 8 * 1024 * 1024 }).catch((error) => {
      throw commandFailure("ffprobe", error, [probeTarget]);
    });
  const { stdout } = await probeSegment().catch(async () => {
    await new Promise((r) => setTimeout(r, 4000));
    return probeSegment();
  });
  const fmt = JSON.parse(stdout).format || {};
  const segStart = Number(fmt.start_time ?? NaN);
  const expected = mapUri ? "mp4" : "mpegts";
  if (!(fmt.format_name || "").includes(expected)) {
    problems.push(`media segments are "${fmt.format_name}", expected ${expected}${mapUri ? "" : " (SegmentContainer=ts regressed to fMP4, which offsets cues by ~10s)"}`);
  }

  const subPlaylistUrl = new URL(subUri, masterUrl).href;
  const vttUri = firstUri(await get(subPlaylistUrl));
  if (!vttUri) return [...problems, "subtitle media playlist has no segments"];
  const vtt = await get(new URL(vttUri, subPlaylistUrl).href);
  if (!vtt.includes("-->")) return [...problems, "subtitle rendition carries no cues"];
  const map = vtt.match(/X-TIMESTAMP-MAP=MPEGTS:(\d+)(?:,LOCAL:(\d+):(\d+):([\d.]+))?/);

  // No map: a sidecar handed through whole, its cues at absolute source time.
  const local = map?.[2] ? Number(map[2]) * 3600 + Number(map[3]) * 60 + Number(map[4]) : 0;
  const mapSec = map ? Number(map[1]) / 90000 - local : 0;
  if (Number.isNaN(segStart)) {
    problems.push("could not read first media segment start_time");
  } else if (Math.abs(mapSec - segStart) > 0.5) {
    problems.push(`subtitle timestamp map ${mapSec.toFixed(2)}s vs segment PTS base ${segStart.toFixed(2)}s: cues offset by ${(mapSec - segStart).toFixed(2)}s`);
  }
  return problems;
}

/**
 * Live window invariants (validate: "live", mode: localRemux). The engine's live playlist never
 * ends, slides (its newest segment advances between two reads), carries the spec's live tags,
 * and the master offers every audio track the source carries.
 */
async function validateLiveOutput(masterUrl, item) {
  const problems = [];
  const get = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`GET ${res.status} ${new URL(url).pathname}`);
    return res.text();
  };
  const lines = (playlist) => playlist.split("\n").map((l) => l.trim());
  const tag = (playlist, name) => lines(playlist).find((l) => l.startsWith(name));
  const newest = (playlist) =>
    Math.max(
      -1,
      ...lines(playlist)
        .filter((l) => /^seg\d+\.m4s$/.test(l))
        .map((l) => Number(l.slice(3, -4))),
    );

  const master = await get(masterUrl);
  const audioRenditions = lines(master).filter((l) => l.startsWith("#EXT-X-MEDIA:") && l.includes("TYPE=AUDIO")).length;
  const variantUri = lines(master).find((l) => l && !l.startsWith("#"));
  if (!variantUri) return ["master playlist has no variant stream"];
  const mediaUrl = new URL(variantUri, masterUrl).href;

  const first = await get(mediaUrl);
  if (tag(first, "#EXT-X-ENDLIST")) problems.push("live playlist carries EXT-X-ENDLIST");
  if (tag(first, "#EXT-X-PLAYLIST-TYPE")) problems.push("live playlist carries EXT-X-PLAYLIST-TYPE");
  for (const required of ["#EXT-X-MEDIA-SEQUENCE:", "#EXT-X-TARGETDURATION:", "#EXT-X-PROGRAM-DATE-TIME:", "#EXT-X-MAP:"]) {
    if (!tag(first, required)) problems.push(`live playlist lacks ${required}`);
  }
  await sleep(14000);
  const second = await get(mediaUrl);
  if (newest(second) <= newest(first)) problems.push(`window did not advance in 14s (newest segment ${newest(first)} -> ${newest(second)})`);

  const expectedAudio = item.expect?.audioTracks;
  if (expectedAudio != null) {
    // A lone track rides muxed in the variant (no EXT-X-MEDIA); several ride as renditions.
    const served = audioRenditions > 0 ? audioRenditions : 1;
    if (served !== expectedAudio) problems.push(`master offers ${served} audio track(s), expected ${expectedAudio}`);
  }
  const { video, audio, resolution } = item.expect ?? {};
  if (video || audio || resolution) {
    const streams = await ffprobeStreams(masterUrl);
    if (video && !streams.video.includes(video)) problems.push(`video codec ${JSON.stringify(streams.video)}, expected ${video}`);
    if (audio && !streams.audio.includes(audio)) problems.push(`audio codec ${JSON.stringify(streams.audio)}, expected ${audio}`);
    if (resolution && !streams.resolution.includes(resolution)) problems.push(`picture ${JSON.stringify(streams.resolution)}, expected ${resolution}`);
  }
  if (item.expect?.discontinuity) {
    let seen = tag(first, "#EXT-X-DISCONTINUITY") || tag(second, "#EXT-X-DISCONTINUITY");
    for (let i = 0; i < 8 && !seen; i++) {
      await sleep(3000);
      seen = tag(await get(mediaUrl), "#EXT-X-DISCONTINUITY");
    }
    if (!seen) problems.push("no EXT-X-DISCONTINUITY in the window after the splice");
  }
  return problems;
}

// ---------- Per-item run ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The driver kills the app between items, so a one-connection provider can still hold the previous channel's stream. */
const PROVIDER_RETRY_MS = 60000;

/** A text subtitle file Jellyfin attaches to the video: named after it, then `.`, ending in .srt, .ass, .ssa or .vtt. */
export function textSidecarBeside(videoPath) {
  const { dir, name } = path.parse(videoPath);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return files.find((file) => file.startsWith(`${name}.`) && /\.(srt|ass|ssa|vtt)$/i.test(file)) ?? null;
}

/** The channel's open was refused by the provider's connection limit. */
export function providerRefused(events) {
  return events.some((e) => e.event === "errorCode" && String(e.code).startsWith("PB-LIVE-LIMIT"));
}

export function hardwareAV1Skip(item, av1) {
  if (!item.requiresHardwareAV1) return null;
  if (typeof av1 !== "boolean") throw new Error(`${item.id}: missing hardware AV1 capability from dev-prefs`);
  return av1 ? null : "No hardware AV1 decoder";
}

export function av1PlaybackProblem(events) {
  const plans = events.filter((e) => e.event === "enginePlan");
  if (!plans.length || plans.some((e) => e.video?.source?.codec !== "av1" || e.video?.action !== "copy")) return "expected copied AV1 video";
  if (!events.some((e) => e.event === "displayReady")) return "AV1 video never reached displayReady";
  if (!events.some((e) => e.event === "playing")) return "AV1 video never reached playing";
  return null;
}

export function subtitleOnProblem(events) {
  return events.some((e) => e.event === "textTracks" && e.selected >= 0) ? null : "no subtitle track was on in the player";
}

async function runItem(env, target, item, resolved, updateBaselines, probe, platform) {
  const { id: itemId, path: sourcePath } = resolved;
  const result = { id: item.id, expected: item.mode, actual: "-", position: 0, validation: "-", problems: [] };
  await terminateApp(env, target);
  // resumeFrom items deliberately start mid-file: the app then auto-seeks on
  // open, which drives the engine's seek-restart. That is the path a real
  // Continue Watching launch takes on every play, and the one the suite used to
  // skip entirely by always clearing the position — which is how an
  // overlapping-session freeze reached a device untested.
  await resetResume(env, itemId, item.resumeFrom ?? 0);
  await sleep(1500);

  // Arming the probe clears the app's engine verdicts (services/playbackProbe.ts).
  probe.listener.reset();
  const serverLog = serverLogMark(env.JELLYFIN_LOG_DIR);

  await openDeepLink(env, target, `tomotv://player?videoId=${itemId}&probe=${encodeURIComponent(probe.url)}`);

  const startedAt = Date.now();
  const deadline = startedAt + (item.playSeconds + 60) * 1000;
  let events = [];
  let maxPosition = 0;
  // `validate: "none"` items are checked against the served playlist alone, and their
  // fixtures run 4-10s: the player reaches EOF and takes the engine session down with it
  // long before the poll loop ends, so probing afterwards hits a dead port. Start their
  // probe as soon as the engine has published its plan and let it run beside playback.
  // The hash lanes stay post-loop: they compare a filled 30s window against a baseline.
  // A probe of both versions requests SDR media itself. Let the player choose first.
  const probeWhileLive = !item.expect?.localSdr && target.kind === "sim" && item.mode === "localRemux" && item.validate === "none" && Boolean(item.expect);
  let liveValidation = null;
  while (Date.now() < deadline) {
    await probe.listener.next(deadline - Date.now());
    events = probe.listener.events(itemId);
    maxPosition = events.filter((e) => e.event === "progress").reduce((m, e) => Math.max(m, e.position), 0);
    if (probeWhileLive && !liveValidation && !events.some((e) => e.event === "ended")) {
      const live = events.find((e) => e.event === "stream" && e.mode === "localRemux");
      // enginePlan too: it carries the copy/encode decisions the expect block reads,
      // and starting on the stream event alone would judge the item before it exists.
      if (live && events.some((e) => e.event === "enginePlan")) {
        liveValidation = validateRemuxOutput(item, live.url, updateBaselines, sourcePath, events);
        liveValidation.catch(() => {}); // awaited below; this only stops an unhandled rejection meanwhile
      }
    }
    // allowRetry items (e.g. Ogg audio: AVPlayer has no demuxer, the app's
    // real-world behavior IS direct -> transcode retry) keep polling through
    // auto-retried errors and judge the retried playback instead.
    const fatal = events.find((e) => (e.event === "error" && !(item.allowRetry && e.willRetry)) || (e.event === "fallback" && !item.allowRetry));
    const ended = events.some((e) => e.event === "ended");
    const playedLongEnough = maxPosition >= item.progressMin && Date.now() - startedAt >= item.playSeconds * 1000;
    if (fatal || ended || playedLongEnough) break;
  }
  result.position = Math.round(maxPosition);

  const modeEvent = events.find((e) => e.event === "mode");
  result.actual = modeEvent?.mode ?? "(no mode event)";
  // Level-pinned items that expect the lane to be refused judge the app's error code alone.
  if (item.expect?.errorId) {
    const code = events.find((e) => e.event === "errorCode")?.code;
    result.actual = code ?? result.actual;
    result.validation = code === item.expect.errorId ? "ok" : "FAIL";
    if (code !== item.expect.errorId) result.problems.push(`expected error ${item.expect.errorId}, app answered ${code ?? "no errorCode event"}`);
    return finish(env, target, result);
  }
  if (!modeEvent) {
    // Errors without a mode event are the common case and they name the cause:
    // a 404 here means the app is signed in to a DIFFERENT server than
    // JELLYFIN_URL, so the item id resolved from this one does not exist there.
    // Reporting only "no probe events" sent a whole debugging session looking
    // at the engine when the answer was sitting in the probe file.
    const errors = events.filter((e) => e.event === "error");
    if (errors.length) {
      result.problems.push(`playback never chose a mode; app reported: ${errors.map((e) => `${e.mode}: ${e.message}`).join(" | ")}`);
    } else {
      result.problems.push(
        `no probe events arrived at ${probe.url} (app not launching, Metro not running, app not signed in to the server ${env.JELLYFIN_URL} points at, the listener unreachable from the target, or deep link broken; see test/playback/README.md)`,
      );
    }
    return finish(env, target, result);
  }
  if (modeEvent.mode !== item.mode) result.problems.push(`chose ${modeEvent.mode}, expected ${item.mode}`);
  if (item.allowRetry && item.finalMode) {
    // The lane that actually played: a retry through the ladder emits a second mode event, a
    // start-time fallback (engine below realtime, session failed to open) emits none and the
    // stream event carries the lane instead. Both end in a stream.
    const lastMode = events.filter((e) => e.event === "stream").at(-1) ?? events.filter((e) => e.event === "mode").at(-1);
    if (lastMode?.mode !== item.finalMode) result.problems.push(`final mode ${lastMode?.mode}, expected ${item.finalMode}`);
    result.actual = `${modeEvent.mode}->${lastMode?.mode}`;
  }
  if (item.requiresHardwareAV1) {
    const problem = av1PlaybackProblem(events);
    if (problem) result.problems.push(problem);
  }
  if (item.subtitleOn) {
    const problem = subtitleOnProblem(events);
    if (problem) result.problems.push(problem);
  }
  if (item.expect?.localSdr || item.expect?.primaryEncode) {
    const plan = events.filter((e) => e.event === "enginePlan").at(-1);
    const problem = item.expect.localSdr ? localSdrPlanProblem(plan) : primaryEncodeProblem(plan, platform);
    if (problem) result.problems.push(problem);
    if (!events.some((e) => e.event === "displayReady")) result.problems.push("video never reached displayReady");
    if (events.filter((e) => e.event === "stream").length !== 1) result.problems.push("expected one stream without a restart");
  }
  const fallback = events.find((e) => e.event === "fallback");
  if (fallback && !item.allowRetry) result.problems.push(`silently fell back ${fallback.from} -> ${fallback.to}: ${fallback.reason}`);
  for (const e of events.filter((x) => x.event === "error" && !(item.allowRetry && x.willRetry)))
    result.problems.push(`playback error (${e.mode}${e.willRetry ? ", auto-retried" : ""}): ${e.message}`);
  if (maxPosition < item.progressMin && !events.some((e) => e.event === "ended")) {
    result.problems.push(`position reached ${maxPosition.toFixed(1)}s, needed ${item.progressMin}s`);
  }
  // The engine's tier verdict reaches the probe file on a device too, where the master cannot be read.
  const tier = events.filter((e) => e.event === "tier").at(-1);
  if (item.mode === "localRemux" && tier?.state === "listed") result.problems.push("engine reports server rungs listed on a link that carries the file");
  if (item.expect?.tier && tier?.state !== item.expect.tier) result.problems.push(`tier report ${tier?.state ?? "(none)"}, expected ${item.expect.tier}`);
  // Copy or on-device re-encode, as the engine itself reports it, on every target.
  const videoAction = events.find((e) => e.event === "enginePlan")?.video?.action;
  if (item.expect?.videoAction && videoAction !== item.expect.videoAction) result.problems.push(`engine video ${videoAction ?? "(no plan)"}, expected ${item.expect.videoAction}`);
  // Jellyfin's own log is the proof: a file the device plays never makes the server run ffmpeg on it.
  const serverJobs = serverJobsSince(serverLog, sourcePath);
  const lane = item.finalMode ?? item.mode;
  if (serverJobs && lane !== "transcode" && serverJobs.transcodes + serverJobs.extractions > 0) {
    result.problems.push(`Jellyfin ran ffmpeg on the file: ${serverJobs.transcodes} transcode(s), ${serverJobs.extractions} subtitle extraction(s)`);
  }
  if (serverJobs && lane === "transcode" && serverJobs.transcodes === 0) result.problems.push("expected a server transcode, but Jellyfin started none");

  // Cross-check the server saw this playback advancing (reporting path).
  const serverPos = await sessionPosition(env, itemId);
  if (serverPos === null && result.problems.length === 0) console.log(`    (note: no matching /Sessions entry for ${item.id}; reporter check skipped)`);

  // The engine binds 127.0.0.1 (LocalHTTPServer.requiredLocalEndpoint) so its media
  // never reaches the LAN. On a device that loopback is the device's, so the checks
  // below, which read the served playlist from this Mac, have nothing to open. The
  // lane, the plan, the progress and every error above are still judged; this says
  // plainly what was not, rather than reporting a pass nobody made.
  const hostCanReachEngine = target.kind === "sim";
  if (!hostCanReachEngine && result.problems.length === 0) {
    result.validation = "skipped (device: engine is loopback-only)";
    return finish(env, target, result);
  }

  // Subtitle-sync invariant on the server HLS lane, only when playback itself passed.
  if (item.mode === "transcode" && item.validate === "subsync" && result.problems.length === 0) {
    const streamEvent = events.find((e) => e.event === "stream" && e.mode === "transcode");
    const sidecar = sourcePath ? textSidecarBeside(sourcePath) : null;
    if (sourcePath && !sidecar) {
      result.problems.push(`no subtitle file beside ${path.basename(sourcePath)}: restore "${path.parse(sourcePath).name}.eng.srt" (test/playback/README.md, T44 and T45)`);
    } else if (!streamEvent) {
      result.problems.push("no transcode stream URL in probe events");
    } else {
      try {
        const problems = await validateSubtitleSync(streamEvent.url);
        result.problems.push(...problems);
        result.validation = problems.length ? "FAIL" : "ok";
      } catch (e) {
        result.problems.push(`subsync validation error: ${e.message}`);
        result.validation = "error";
      }
    }
  }

  // Live window invariants on the still-running channel session, only when playback itself passed.
  if (item.mode === "localRemux" && item.validate === "live" && result.problems.length === 0) {
    const streamEvent = events.find((e) => e.event === "stream" && e.mode === "localRemux");
    if (!streamEvent) {
      result.problems.push("no localRemux stream URL in probe events");
    } else {
      try {
        const problems = await validateLiveOutput(streamEvent.url, item);
        result.problems.push(...problems);
        result.validation = problems.length ? "FAIL" : "ok";
      } catch (e) {
        result.problems.push(`live validation error: ${e.message}`);
        result.validation = "error";
      }
    }
  }

  // Validation on the still-live remux session, only when playback itself passed.
  // `validate: "none"` still enters when the item declares an expect block: that
  // half needs no baseline (see the early return in validateRemuxOutput).
  if (item.mode === "localRemux" && item.validate !== "live" && (item.validate !== "none" || item.expect) && result.problems.length === 0) {
    const streamEvent = events.find((e) => e.event === "stream" && e.mode === "localRemux");
    if (!streamEvent) {
      result.problems.push("no localRemux stream URL in probe events");
    } else {
      try {
        // Already in flight for the short items; the rest start here.
        const { problems, note } = await (liveValidation ?? validateRemuxOutput(item, streamEvent.url, updateBaselines, sourcePath, events));
        result.problems.push(...problems);
        result.validation = note || (problems.length ? "FAIL" : "ok");
      } catch (e) {
        result.problems.push(`validation error: ${e.message}`);
        result.validation = "error";
      }
    }
  }
  return finish(env, target, result);
}

async function finish(env, target, result) {
  await terminateApp(env, target);
  return result;
}

// ---------- Manifest verification ----------

/**
 * Structural check on the manifest and its baselines, with no simulator, server or
 * media involved. This is the only part of the suite CI can run, so it has to be the
 * part that catches drift: an item added without recording a baseline, or a baseline
 * left behind by an item that is gone.
 */
function verifyManifest(manifest) {
  const problems = [];
  const MODES = ["direct", "localRemux", "transcode"];
  const VALIDATIONS = ["none", "copy", "devtc", "subsync", "live"];
  const NEEDS_BASELINE = ["copy", "devtc"];

  const seen = new Set();
  for (const item of manifest.items) {
    if (!item.id) problems.push(`item without an id: ${JSON.stringify(item).slice(0, 80)}`);
    if (seen.has(item.id)) problems.push(`${item.id}: duplicate id`);
    seen.add(item.id);
    if (!item.title) problems.push(`${item.id}: no title to resolve in Jellyfin`);
    if (!MODES.includes(item.mode)) problems.push(`${item.id}: mode "${item.mode}" is not one of ${MODES.join(", ")}`);
    if (!VALIDATIONS.includes(item.validate)) problems.push(`${item.id}: validate "${item.validate}" is not one of ${VALIDATIONS.join(", ")}`);
    if (item.live && !LIVE_CHANNEL_NAMES.includes(item.title)) problems.push(`${item.id}: "${item.title}" is not a generated channel (${LIVE_CHANNEL_NAMES.join(", ")})`);
  }

  const files = fs.existsSync(BASELINE_DIR) ? fs.readdirSync(BASELINE_DIR).filter((f) => f.endsWith(".json")) : [];
  const have = new Set(files.map((f) => f.replace(/\.json$/, "")));

  // A skipped item never runs, so it has no baseline to record. Reported, not failed.
  const skipped = manifest.items.filter((i) => NEEDS_BASELINE.includes(i.validate) && i.skip);
  for (const item of manifest.items) {
    if (!NEEDS_BASELINE.includes(item.validate) || item.skip) continue;
    if (!have.has(item.id)) problems.push(`${item.id}: validate=${item.validate} but no baseline recorded (--update-baselines on a build you trust)`);
  }

  for (const id of have) {
    if (!seen.has(id)) problems.push(`${id}.json: baseline with no manifest item`);
  }

  for (const file of files) {
    try {
      JSON.parse(fs.readFileSync(path.join(BASELINE_DIR, file), "utf8"));
    } catch (e) {
      problems.push(`${file}: not parseable (${e.message})`);
    }
  }

  console.log(`${manifest.items.length} items, ${files.length} baselines`);
  for (const item of skipped) console.log(`  skipped, no baseline expected: ${item.id}`);
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  console.log(problems.length ? `\n${problems.length} problem${problems.length === 1 ? "" : "s"}` : "\nManifest and baselines agree");
  return problems.length === 0;
}

// ---------- Preflight ----------

/**
 * Checks every prerequisite the suite needs and reports each one, without playing
 * anything or writing to Jellyfin. This is what a CI job runs before it commits to
 * a full pass, and what turns "the run died on item 1" into a named missing piece.
 */
async function preflight() {
  const checks = [];
  const check = async (name, fn) => {
    try {
      checks.push({ name, ok: true, detail: (await fn()) ?? "" });
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message });
    }
  };

  let env = null;
  await check("playback environment", async () => {
    env = loadEnv();
    return env.JELLYFIN_URL;
  });

  await check("ffprobe", async () => {
    const { stdout } = await exec("ffprobe", ["-version"]);
    return stdout.split("\n")[0];
  });

  await check("ffmpeg", async () => {
    const { stdout } = await exec("ffmpeg", ["-version"]);
    return stdout.split("\n")[0];
  });

  await check("docker", async () => {
    const { stdout } = await exec("docker", ["version", "--format", "{{.Server.Version}}"]);
    return `server ${stdout.trim()}`;
  });

  await check("jellyfin image", async () => {
    await exec("docker", ["image", "inspect", `jellyfin/jellyfin:${DEFAULT_TAG}`]);
    return `jellyfin/jellyfin:${DEFAULT_TAG}`;
  });

  await check("fixture files", async () => {
    if (!env) throw new Error("skipped, no env");
    const roots = (env.JELLYFIN_FIXTURE_ROOTS || DEFAULT_FIXTURE_ROOTS).split(",").map((p) => p.trim().replace(/\/+$/, ""));
    const empty = roots.filter((root) => !fs.existsSync(root) || fs.readdirSync(root).length === 0);
    if (empty.length) throw new Error(`nothing in ${empty.join(", ")}`);
    return `${roots.length} roots`;
  });

  await check("live sources", async () => {
    const missing = LIVE_SOURCE_FILES.filter((file) => !fs.existsSync(file));
    if (missing.length) throw new Error(`missing ${missing.map((file) => path.basename(file)).join(", ")}`);
    return `${LIVE_CHANNEL_NAMES.length} channels from ${LIVE_SOURCE_FILES.length} fixtures`;
  });

  let target = null;
  await check("target", async () => {
    target = await pickTarget();
    return describeTarget(target);
  });

  await check("app installed", async () => {
    if (!env || !target) throw new Error("skipped, no env or target");
    await assertInstalled(env, target);
    return env.BUNDLE_ID;
  });

  await check("baselines", async () => {
    if (!fs.existsSync(BASELINE_DIR)) throw new Error(`missing ${BASELINE_DIR}`);
    return `${fs.readdirSync(BASELINE_DIR).filter((f) => f.endsWith(".json")).length} committed`;
  });

  for (const c of checks) console.log(`${c.ok ? "✓" : "✗"} ${c.name.padEnd(22)}${c.detail}`);
  const broken = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - broken.length}/${checks.length} prerequisites met`);
  return broken.length === 0;
}

// ---------- Main ----------

async function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  for (const item of manifest.items) {
    item.playSeconds = item.playSeconds ?? manifest.defaults.playSeconds;
    item.progressMin = item.progressMin ?? manifest.defaults.progressMin;
  }

  if (flag("--verify-manifest")) {
    if (!verifyManifest(manifest)) process.exit(1);
    return;
  }

  if (flag("--preflight")) {
    if (!(await preflight())) process.exit(1);
    return;
  }

  const only = opt("--only")?.split(",");
  const skip = opt("--skip")?.split(",") ?? [];
  const unknown = only?.filter((id) => !manifest.items.some((item) => item.id === id));
  if (unknown?.length) fail(`Unknown playback IDs in --only: ${unknown.join(", ")}`);
  // Manifest-level skips are simulator limitations: a device runs them, and --only names them anywhere.
  const onDevice = Boolean(opt("--device"));
  const items = manifest.items.filter((i) => (!only || only.includes(i.id)) && !skip.includes(i.id) && (!i.skip || onDevice || only?.includes(i.id)));
  if (flag("--list")) {
    const listed = !onDevice && !only && !skip.length ? manifest.items : items;
    for (const i of listed) console.log(`${i.id}  ${i.mode.padEnd(10)} validate=${i.validate.padEnd(5)} ${i.title}`);
    return;
  }

  if (!onDevice) for (const i of manifest.items.filter((x) => x.skip && !only && !skip.includes(x.id))) console.log(`SKIP ${i.id}: ${i.skip}`);
  if (!items.length) fail("No manifest items match --only/--skip");
  const updateBaselines = flag("--update-baselines");

  const env = loadEnv();
  await exec("ffprobe", ["-version"]).catch(() => fail("ffprobe not on PATH (brew install ffmpeg)"));
  const target = await pickTarget().catch((e) => fail(e.message));
  const appPath = opt("--app") ?? (flag("--release") ? await buildReleaseApp(target).catch((e) => fail(`--release: ${e.stderr || e.message}`)) : null);
  if (appPath) await installApp(target, appPath).catch((e) => fail(`--app ${appPath}: ${e.stderr || e.message}`));
  await assertInstalled(env, target).catch(() =>
    fail(`${env.BUNDLE_ID} is not installed on ${target.name}. Build it first (npm run ios / npm run both), or pass --app from npm run build:sim-release.`),
  );
  console.log(`Target:    ${describeTarget(target)}`);
  const appDescription = await describeInstalledApp(env, target).catch(() => null);
  if (appDescription) console.log(`App:       ${appDescription}`);

  const fileItems = items.filter((i) => !i.live);
  const liveItems = items.filter((i) => i.live);

  // The run's own Jellyfin: fixture roots mounted read-only, the generated channels as its m3u tuner.
  const hostRoots = env.JELLYFIN_FIXTURE_ROOTS.split(",")
    .map((p) => p.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  // A root is a music library when the files in it are audio and none is video.
  const audioOnly = (dir) => {
    const names = fs.readdirSync(dir);
    return names.some((name) => AUDIO_FILE.test(name)) && !names.some((name) => VIDEO_FILE.test(name));
  };
  const mounts = fileItems.length ? hostRoots.map((host, i) => ({ host, container: `/fixtures/${i}`, movies: !audioOnly(host) })) : [];

  console.log("\nStanding up a throwaway Jellyfin for the run...");
  const channels = liveItems.length ? await startLiveChannels({ only: liveItems.map((i) => i.id) }) : null;
  const rigName = "tomo-suite-jf";
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-playback-"));
  // The rig writes its log here, where the per-item ffmpeg-job check reads it.
  const rigLog = path.join(work, "jellyfin-log");
  fs.mkdirSync(rigLog);
  const rig = startJellyfin({ name: rigName, port: 18114, mounts: [...mounts, { host: rigLog, container: "/config/log", writable: true }] });
  // fail() exits without unwinding, so the container is also stopped from the exit hook.
  process.once("exit", () => stopJellyfin(rigName));
  const listener = await startProbeListener();
  const results = [];
  const skipped = [];
  let restorePreferences;
  // An interrupted run still puts the target's Server transcoding level back.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => (restorePreferences?.() ?? Promise.resolve()).finally(() => process.exit(130)));

  try {
    await waitUntilUp(rig.urlBase);
    const call = jellyfinCall(rig.urlBase);
    await runWizard(call, { admin: { name: "rig", pw: "rig" } });
    const { token, adminUserId } = await createUsers(call, { admin: { name: "rig", pw: "rig" }, viewer: { name: "viewer", pw: "viewer" } });
    const rigEnv = {
      ...env,
      JELLYFIN_URL: rig.urlBase,
      JELLYFIN_API_KEY: token,
      JELLYFIN_USER: "viewer",
      JELLYFIN_PASSWORD: "viewer",
      JELLYFIN_FIXTURE_ROOTS: mounts.map((m) => m.container).join(","),
      JELLYFIN_LOG_DIR: rigLog,
    };
    console.log(`Jellyfin:  ${rig.urlBase} (throwaway rig, ${DEFAULT_TAG})`);

    if (fileItems.length) {
      console.log("Adding fixture libraries (metadata providers off)...");
      for (const m of mounts) {
        await addLibrary(
          call,
          token,
          m.movies
            ? { name: `fixtures-${m.container.slice(1)}`, collectionType: "movies", path: m.container, types: ["Movie"] }
            : { name: `fixtures-${m.container.slice(1)}`, collectionType: "music", path: m.container, types: ["Audio"] },
        );
      }
    }
    if (liveItems.length) {
      await addTuner(call, token, { Type: "m3u", Url: channels.m3uUrl, FriendlyName: "Tomo Suite", TunerCount: 0 }, { expect: liveItems.length, adminUserId });
    }

    console.log("Resolving manifest items in Jellyfin...");
    const fileIds = fileItems.length ? await resolveItems(rigEnv, fileItems) : new Map();
    // The rig names each file by its mount; the validators open the same file on this Mac.
    const ids = new Map(
      [...fileIds].map(([title, hit]) => {
        const mount = mounts.find((m) => hit.path.startsWith(`${m.container}/`));
        return [title, { ...hit, path: mount.host + hit.path.slice(mount.container.length) }];
      }),
    );
    const { Items: rigChannels = [] } = liveItems.length ? await (await jf(rigEnv, "/LiveTv/Channels?EnableTotalRecordCount=false")).json() : {};
    for (const m of liveItems) {
      const hit = rigChannels.find((c) => c.Name === m.title);
      if (!hit) fail(`generated live channel "${m.title}" is not listed on the rig (channel names must match manifest titles)`);
      ids.set(m.title, { id: hit.Id, path: null });
    }

    // Prewarm: a dev build's first launch pays the Metro bundle download; without
    // this the first item's probe window can expire before JS even runs.
    console.log("Prewarming app (JS bundle load)...");
    await terminateApp(rigEnv, target);
    if (target.kind === "sim") await simctl(["launch", target.udid, rigEnv.BUNDLE_ID]).catch(() => {});
    else await devicectl(["device", "process", "launch", "--device", target.name, "--terminate-existing", rigEnv.BUNDLE_ID]).catch(() => {});
    await sleep(15000);
    await signInApp(rigEnv, target);
    // While it is still running: a terminated app has no session to find.
    await assertAppOnSameServer(rigEnv);
    await terminateApp(rigEnv, target);

    const host = await probeHost(rigEnv, target).catch((e) => fail(e.message));
    const probe = { listener, url: `http://${host}:${listener.port}/probe` };
    console.log(`Probe:     port ${listener.port}`);

    // The run assumes the default Server transcoding level; the target's own is read before any level is set.
    const transcoding = transcodingKeeper((level) => devPrefs(rigEnv, target, probe, level));
    const initial = await transcoding.read();
    const priorTranscoding = transcoding.prior();
    if (!priorTranscoding) console.warn("dev-prefs answered nothing (release build?); the target's Server transcoding setting is not touched");
    else {
      restorePreferences = async () => {
        const changed = transcoding.changed();
        if (!(await transcoding.restore())) console.error(`\n✗ Server transcoding is not confirmed back at ${priorTranscoding} on the target: check Settings > Streaming > Server transcoding`);
        else if (changed) console.log(`Server transcoding: back at ${priorTranscoding}`);
      };
      if (priorTranscoding !== "linkOrFile") {
        await transcoding.set("linkOrFile");
        console.log(`Server transcoding: linkOrFile for the run (device had ${priorTranscoding})`);
      }
    }

    // Check before starting any playback so an outdated app cannot invalidate a long run.
    const runnable = items.filter((item) => {
      const reason = hardwareAV1Skip(item, initial?.av1);
      if (reason) {
        skipped.push({ id: item.id, reason });
        console.log(`SKIP ${item.id}: ${reason}`);
      }
      return !reason;
    });
    for (const item of runnable) {
      console.log(`\n▶ ${item.id} ${item.title} (expect ${item.mode}, play ${item.playSeconds}s)`);
      const itemWork = fs.mkdtempSync(path.join(work, `${item.id}-`));
      // An item that pins its own Server transcoding level runs under it; the run's level returns after.
      if (item.serverTranscoding) {
        const reply = await transcoding.set(item.serverTranscoding);
        if (item.requiresHardwareAV1 && reply?.applied !== "never") throw new Error(`${item.id}: server transcoding off was not confirmed`);
      }
      let r = await runItem(rigEnv, target, item, ids.get(item.title), updateBaselines, probe, initial?.platform);
      // Read before the level is restored: a dev-prefs link resets the listener.
      let received = listener.events(ids.get(item.title).id);
      const deniedSince = Date.now();
      while (item.live && providerRefused(received) && Date.now() - deniedSince < PROVIDER_RETRY_MS) {
        console.log("    (provider refused the open, a connection is still held; trying again in 5s)");
        await sleep(5000);
        r = await runItem(rigEnv, target, item, ids.get(item.title), updateBaselines, probe, initial?.platform);
        received = listener.events(ids.get(item.title).id);
      }
      if (item.serverTranscoding) {
        const restored = await transcoding.set("linkOrFile");
        if (item.requiresHardwareAV1 && restored?.applied !== "linkOrFile") throw new Error(`${item.id}: could not confirm server preference restoration`);
      }
      if (received.length) {
        r.probePath = path.join(itemWork, PROBE_FILENAME);
        fs.writeFileSync(r.probePath, received.map((e) => JSON.stringify(e)).join("\n") + "\n");
      }
      results.push(r);
      console.log(r.problems.length ? `  ✗ ${r.problems.join("\n    ")}` : `  ✓ mode=${r.actual} pos=${r.position}s validation=${r.validation}`);
      if (r.problems.some((p) => p.includes("Server transcoding is off"))) {
        throw new Error(`${item.id}: the app's Server transcoding setting blocks this run and dev-prefs could not set it; set Settings > Streaming > Server transcoding to "When needed" and rerun`);
      }
    }
  } finally {
    await restorePreferences?.().catch((error) => console.warn(error.message));
    // Put the app back on your server, then tear the rig and channels down whatever happened.
    if (env.JELLYFIN_USER && env.JELLYFIN_PASSWORD) await signInApp(env, target).catch(() => {});
    else console.warn(`app is left signed into the torn-down rig; reconnect it to your server in the app (set JELLYFIN_USER/PASSWORD to restore it automatically)`);
    stopJellyfin(rigName);
    if (channels) await channels.stop();
    listener.close();
  }

  const failed = results.filter((r) => r.problems.length);
  console.log(`\n${"=".repeat(72)}`);
  console.log(`${"ID".padEnd(5)}${"EXPECTED".padEnd(11)}${"ACTUAL".padEnd(16)}${"POS".padEnd(6)}${"VALIDATION".padEnd(18)}RESULT`);
  for (const r of results) {
    console.log(`${r.id.padEnd(5)}${r.expected.padEnd(11)}${String(r.actual).padEnd(16)}${String(r.position).padEnd(6)}${String(r.validation).padEnd(18)}${r.problems.length ? "FAIL" : "PASS"}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} passed${updateBaselines ? " (baselines updated)" : ""}`);

  // Machine-readable run record, for a CI job to publish or a bisect to diff.
  if (skipped.length) console.log(`${skipped.length} skipped`);
  const jsonPath = opt("--json");
  if (jsonPath) {
    fs.writeFileSync(jsonPath, JSON.stringify({ total: results.length, passed: results.length - failed.length, target: describeTarget(target), server: rig.urlBase, results, skipped }, null, 2));
    console.log(`Wrote ${jsonPath}`);
  }

  // The fixture inventory (docs/playback-fixtures.{md,html}) is rebuilt after every run and written when it changed.
  try {
    const { stdout } = await exec(process.execPath, [path.join(ROOT, "scripts", "playback-report.mjs"), "--fixtures"], { maxBuffer: 1e7 });
    process.stdout.write(stdout);
  } catch (e) {
    console.warn(`fixture inventory not written: ${e.message}`);
  }

  if (failed.length) process.exit(1);
}

/**
 * The target's Server transcoding level over a run. `send(level)` opens one dev-prefs link and answers the app's reply
 * or null; without a level the link only reads. Nothing is set until the level to put back is known, and it is read back.
 */
export function transcodingKeeper(send, attempts = 3) {
  let prior;
  let current;
  let restoring;
  let changed = false;
  const set = async (level) => {
    if (!prior) return null;
    changed = true;
    const reply = await send(level);
    current = reply?.applied ?? null;
    return reply;
  };
  return {
    async read() {
      let reply = null;
      for (let n = 0; n < attempts && !reply?.previous?.serverTranscoding; n++) reply = await send();
      prior = current = reply?.previous?.serverTranscoding;
      return reply;
    },
    prior: () => prior,
    changed: () => changed,
    set,
    restore: () =>
      (restoring ??= (async () => {
        for (let n = 0; n < attempts && prior && current !== prior; n++) {
          await set(prior);
          current = (await send())?.previous?.serverTranscoding ?? null;
        }
        return current === prior;
      })()),
  };
}

/**
 * One dev-prefs deep link: sets Settings > Streaming > Server transcoding to `level`, or only reads without one.
 * Returns the app's answer (the level before it and the device's capabilities), or null after 15 s.
 */
async function devPrefs(env, target, probe, level) {
  probe.listener.reset();
  await openDeepLink(env, target, `tomotv://dev-prefs?${level ? `serverTranscoding=${level}&` : ""}probe=${encodeURIComponent(probe.url)}`);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const reply = probe.listener.events("dev-prefs")[0];
    if (reply) {
      probe.listener.reset();
      return reply;
    }
    await probe.listener.next(500);
  }
  return null;
}

// Imported by scripts/transcode-bench.mjs for its helpers; only the CLI runs the suite.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => fail(e.stack || String(e)));
