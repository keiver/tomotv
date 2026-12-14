/** Simulator control for the status bar template. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function simctl(args, options = {}) {
  return exec("xcrun", ["simctl", ...args], { timeout: 60000, maxBuffer: 8 * 1024 * 1024, ...options });
}

/**
 * The device whose name matches exactly. Names come from DEVICES[key].simulator, which
 * distinguishes "Apple TV 4K (3rd generation)" from the "(at 1080p)" variant.
 */
export async function resolveDevice(simulatorName) {
  const { stdout } = await simctl(["list", "devices", "-j"]);
  let listed;
  try {
    listed = JSON.parse(stdout)?.devices;
  } catch {
    listed = null;
  }
  if (!listed || typeof listed !== "object") throw new Error("xcrun simctl list devices -j gave no device list");
  const all = Object.values(listed).flat();
  const device = all.find((d) => d.name === simulatorName && d.isAvailable !== false);
  if (!device) {
    const near = all.filter((d) => d.name.includes(simulatorName.split(" ")[0])).map((d) => d.name);
    throw new Error(`No simulator named "${simulatorName}".${near.length ? ` Close matches: ${[...new Set(near)].join(", ")}` : ""}`);
  }
  return device;
}

/** `-` is not stdout: simctl writes a file with that literal name. Always pass a path. */
export async function screenshot(udid, file) {
  await simctl(["io", udid, "screenshot", "--type=png", "--mask=ignored", file]);
  return file;
}

export async function clearStatusBar(udid) {
  await simctl(["status_bar", udid, "clear"]).catch(() => {});
}
