import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { hashFile, loadManifest } from "./cache.mjs";
import { readJsonFile } from "./cli.mjs";
import { DEVICES, shotModes, wrongOrientation } from "./compose.mjs";
import { SCREENSHOT_DEVICES } from "./platforms.mjs";

/** A capture's file name: the shot id, then the screen it shows on a device with several. */
export const captureName = (id, mode = null) => `${id}${mode ? `.${mode}` : ""}.png`;

/** Where one locale's capture lives. English keeps the flat path; other languages sit under their own folder. */
export const captureFile = (root, deviceKey, id, mode = null, locale = "en") => path.join(root, "applestore", "captures", ...(locale === "en" ? [] : [locale]), deviceKey, captureName(id, mode));

/** The shot's layout on a device with several screens: its own, the device's in the config, the device's default. */
export const layoutOf = (config, deviceKey, shot) =>
  DEVICES[deviceKey]?.layouts ? (shot.platforms?.[deviceKey]?.layout ?? config.devices?.[deviceKey]?.layout ?? DEVICES[deviceKey].layout) : undefined;

/**
 * Each screen a shot draws, from the locale's own capture or else the English one. `path` is null
 * when neither exists; `english` marks a language that fell back.
 */
export function shotCaptures(root, config, deviceKey, shot, locale = "en") {
  return shotModes(deviceKey, { ...shot, layout: layoutOf(config, deviceKey, shot) }).map((mode) => {
    const own = captureFile(root, deviceKey, shot.id, mode, locale);
    if (fs.existsSync(own)) return { mode, path: own, english: false };
    const english = captureFile(root, deviceKey, shot.id, mode);
    return { mode, path: fs.existsSync(english) ? english : null, english: true };
  });
}

/** The key a capture is recorded under in the placeholder manifest and in messages. */
export const captureKey = (deviceKey, id, mode = null) => `${deviceKey}/${id}${mode ? `.${mode}` : ""}`;

export function readPlaceholders(file) {
  if (!fs.existsSync(file)) return {};
  const manifest = readJsonFile(file);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error(`${file}: expected a map of capture names to SHA-256 hashes`);
  for (const [key, hash] of Object.entries(manifest)) {
    if (!key || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`${file}: invalid placeholder entry for "${key}"`);
  }
  return manifest;
}

/** Read-only release gate. Never manufacture a capture or upload a placeholder. */
export async function validateCaptures(root, config, devices = Object.keys(config.devices), locales = Object.keys(config.locales)) {
  const base = path.join(root, "applestore", "captures");
  const manifestPath = path.join(base, ".placeholders.json");
  const placeholders = readPlaceholders(manifestPath);
  const problems = new Set();
  for (const locale of locales) {
    for (const device of devices) {
      for (const shot of config.shots.filter((shot) => shot.devices.includes(device))) {
        for (const { mode, path: file } of shotCaptures(root, config, device, shot, locale)) {
          const key = captureKey(device, shot.id, mode);
          if (!file) {
            problems.add(`${key}: missing capture at ${path.relative(root, captureFile(root, device, shot.id, mode))} (localized captures are optional)`);
            continue;
          }
          if (placeholders[key] === createHash("sha256").update(fs.readFileSync(file)).digest("hex")) {
            problems.add(`${key}: CAPTURE PENDING; replace ${path.relative(root, file)} with a real screenshot`);
            continue;
          }
          if (device === "mac") {
            const meta = await sharp(file).metadata();
            if (!meta.width || !meta.height || meta.width <= meta.height) {
              problems.add(`${path.relative(root, file)}: Mac captures must be landscape`);
            }
          }
          if (mode) {
            const why = await wrongOrientation(file, device, mode);
            if (why) problems.add(`${path.relative(root, file)}: ${why}`);
          }
        }
      }
    }
  }
  if (problems.size) throw new Error([...problems].join("\n"));
}

/** Only configured, unchanged renders from the current captures may be uploaded. */
export async function generatedShots(root, config, locale, device) {
  const dir = path.join(root, "applestore", "generated", locale);
  const manifest = loadManifest(dir);
  const files = [];
  for (const shot of config.shots.filter((shot) => shot.devices.includes(device))) {
    const key = `${device}/${shot.id}`;
    const file = path.join(dir, `${key}.png`);
    const entry = manifest[key];
    const current = shotCaptures(root, config, device, shot, locale).map((c) => (c.path ? { path: path.relative(root, c.path), sha: hashFile(c.path) } : null));
    const drawnFrom = JSON.stringify(entry?.captures ?? null);
    if (!fs.existsSync(file) || !entry || entry.sha !== hashFile(file) || current.includes(null) || drawnFrom !== JSON.stringify(current)) {
      throw new Error(`${locale}/${key}: missing or stale render. Run npm run shots -- --render first.`);
    }
    const meta = await sharp(file).metadata();
    if (`${meta.width}x${meta.height}` !== SCREENSHOT_DEVICES[device].size || meta.hasAlpha) throw new Error(`${file}: invalid App Store size or transparency`);
    files.push(file);
  }
  return files;
}
