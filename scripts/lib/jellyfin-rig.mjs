// A throwaway Jellyfin, in Docker or from the macOS archive: the first-run wizard, an admin and a viewer, libraries, a tuner and its channels.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_TAG = "12.2";
const CLIENT = 'MediaBrowser Client="rig-setup", Device="rig-setup", DeviceId="rig-setup-1", Version="1"';

export function jellyfinCall(urlBase) {
  return async (path, { method = "GET", body, token } = {}) => {
    const response = await fetch(`${urlBase}${path}`, {
      method,
      headers: { Authorization: token ? `${CLIENT}, Token="${token}"` : CLIENT, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  };
}

export function startJellyfin({ name, tag = DEFAULT_TAG, port, dockerEnv = [], mounts = [] }) {
  spawnSync("docker", ["stop", name], { stdio: "ignore" });
  const binds = mounts.flatMap((m) => ["-v", `${m.host}:${m.container}${m.writable ? "" : ":ro"}`]);
  const run = spawnSync("docker", ["run", "-d", "--rm", "--name", name, "-p", `${port}:8096`, ...binds, ...dockerEnv, `jellyfin/jellyfin:${tag}`], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  return { urlBase: `http://127.0.0.1:${port}` };
}

/** Runs the macOS archive from `dir`, with its data and its loopback port to itself. Its logs and its ffmpeg's go to `logs`. */
export function startNativeJellyfin({ archive, dir, port, ffmpeg, logs = join(dir, "log") }) {
  for (const folder of [join(dir, "app"), join(dir, "config"), logs]) mkdirSync(folder, { recursive: true });
  const unpack = spawnSync("tar", ["-xJf", archive, "-C", join(dir, "app")], { encoding: "utf8" });
  if (unpack.status !== 0) throw new Error(`could not unpack Jellyfin: ${unpack.stderr}`);
  const network = `<InternalHttpPort>${port}</InternalHttpPort><PublicHttpPort>${port}</PublicHttpPort><AutoDiscovery>false</AutoDiscovery><EnableIPv6>false</EnableIPv6>`;
  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<NetworkConfiguration>${network}<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></NetworkConfiguration>\n`;
  writeFileSync(join(dir, "config", "network.xml"), xml);
  const folders = ["--datadir", join(dir, "data"), "--configdir", join(dir, "config"), "--cachedir", join(dir, "cache"), "--logdir", logs];
  const log = openSync(join(logs, "output.log"), "a");
  const child = spawn(join(dir, "app", "jellyfin", "jellyfin"), [...folders, "--nowebclient", "--ffmpeg", ffmpeg], { stdio: ["ignore", log, log] });
  return { urlBase: `http://127.0.0.1:${port}`, child };
}

// Adds a library with every metadata and image fetcher off, so item names stay the file names.
export async function addLibrary(call, token, { name, collectionType, path, types = [] }) {
  const typeOptions = types.map((Type) => ({ Type, MetadataFetchers: [], MetadataFetcherOrder: [], ImageFetchers: [], ImageFetcherOrder: [] }));
  const body = {
    LibraryOptions: {
      EnableRealtimeMonitor: false,
      SaveLocalMetadata: false,
      EnablePhotos: false,
      EnableChapterImageExtraction: false,
      EnableInternetProviders: false,
      MetadataSavers: [],
      TypeOptions: typeOptions,
      PathInfos: [{ Path: path }],
    },
  };
  const qs = new URLSearchParams({ name, refreshLibrary: "false" });
  if (collectionType) qs.set("collectionType", collectionType);
  await call(`/Library/VirtualFolders?${qs}`, { method: "POST", token, body });
}

export function stopJellyfin(name) {
  spawnSync("docker", ["stop", name], { stdio: "ignore" });
}

// Jellyfin answers a 503 startup page until it is up; the wizard endpoint answering JSON is the signal.
export async function waitUntilUp(urlBase, { attempts = 90 } = {}) {
  for (let i = 0; ; i++) {
    try {
      const response = await fetch(`${urlBase}/Startup/Configuration`, { headers: { Authorization: CLIENT } });
      if (response.ok && (response.headers.get("content-type") ?? "").includes("json")) return;
    } catch {}
    if (i > attempts) throw new Error("jellyfin did not come up");
    await sleep(2000);
  }
}

// The first-run wizard; its endpoints answer only until it completes.
export async function runWizard(call, { admin }) {
  await call("/Startup/Configuration", { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" } });
  await call("/Startup/User");
  await call("/Startup/User", { method: "POST", body: { Name: admin.name, Password: admin.pw } });
  await call("/Startup/Complete", { method: "POST" });
}

export async function createUsers(call, { admin, viewer }) {
  const auth = await call("/Users/AuthenticateByName", { method: "POST", body: { Username: admin.name, Pw: admin.pw } });
  const token = auth.AccessToken;
  const adminUserId = auth.User.Id;
  const made = await call("/Users/New", { method: "POST", token, body: { Name: viewer.name, Password: viewer.pw } });
  const policy = await call(`/Users/${made.Id}`, { token }).then((user) => user.Policy);
  await call(`/Users/${made.Id}/Policy`, { method: "POST", token, body: { ...policy, IsAdministrator: false, EnableLiveTvAccess: true } });
  const userToken = (await call("/Users/AuthenticateByName", { method: "POST", body: { Username: viewer.name, Pw: viewer.pw } })).AccessToken;
  return { token, adminUserId, userToken };
}

// Adds the tuner and waits for Jellyfin to list at least `expect` channels, nudging the guide refresh once.
export async function addTuner(call, token, tunerHost, { expect, adminUserId, attempts = 60 }) {
  await call("/LiveTv/TunerHosts", { method: "POST", token, body: tunerHost });
  for (let i = 0; ; i++) {
    const listed = (await call(`/LiveTv/Channels?UserId=${adminUserId}`, { token })).Items;
    if (listed.length >= expect) return listed;
    if (i === 5) {
      const tasks = await call("/ScheduledTasks", { token });
      const refresh = tasks.find((t) => t.Key === "RefreshGuide");
      if (refresh) await call(`/ScheduledTasks/Running/${refresh.Id}`, { method: "POST", token });
    }
    if (i > attempts) throw new Error("no channels after adding the tuner");
    await sleep(2000);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
