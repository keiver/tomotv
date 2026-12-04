/** The viewer's own background picture: a JPEG kept on this device, a blurred copy of it, and the decoded one the canvas draws. */
import { getItemImageUrl, waitForConfig } from "@/services/jellyfinApi";
import { type BackgroundBlur, type BackgroundSource, getUiPreferences, subscribeUiPreferences, updateUiPreferences } from "@/services/uiPreferences";
import { logger } from "@/utils/logger";
import { Directory, File, Paths } from "expo-file-system";
import { Image, type ImageRef } from "expo-image";
import { Dimensions, NativeModules, PixelRatio, Platform } from "react-native";

const DIRECTORY = "background";
const MAX_EDGE = 3840;
const BLURRED_EDGE = 960;
/** Per blur strength, the Gaussian sigma as a share of the picture's longer edge. */
const BLUR_SHARE: Record<BackgroundBlur, number> = { 0: 0, 1: 0.006, 2: 0.015, 3: 0.04 };

let decoded: { key: string; picture: ImageRef } | null = null;
let decoding: string | null = null;
let restoring: Promise<void> | null = null;
const listeners = new Set<() => void>();

function directory(): Directory {
  const folder = new Directory(Platform.isTV ? Paths.cache : Paths.document, DIRECTORY);
  if (!folder.exists) folder.create({ intermediates: true });
  return folder;
}

/** The screen's longer edge in pixels: the largest a picture is ever drawn. */
export function backgroundPixelSize(): number {
  const { width, height } = Dimensions.get("screen");
  return Math.min(MAX_EDGE, Math.ceil(PixelRatio.getPixelSizeForLayoutSize(Math.max(width, height))));
}

/** `source` rewritten as a JPEG at `destination`, its longer edge at most `maxPixel`. */
function write(source: File, destination: File, maxPixel: number, blur: number): Promise<void> {
  return NativeModules.ImageWriter.write(source.uri, destination.uri, maxPixel, blur);
}

// A picture a view was given is never released: React reads the props it replaces.
function show(next: typeof decoded): void {
  decoded = next;
  for (const listener of listeners) listener();
}

function removeOthers(keep: string[]): void {
  try {
    for (const entry of directory().list()) {
      if (entry instanceof File && !keep.includes(entry.name)) entry.delete();
    }
  } catch (error) {
    logger.warn("Old background pictures were not removed", error, { service: "CustomBackground" });
  }
}

/** `raw`, any image file, rewritten as `picture` at this screen's size; `raw` is deleted. */
async function resize(raw: File, picture: File): Promise<void> {
  try {
    await write(raw, picture, backgroundPixelSize(), 0);
  } finally {
    if (raw.exists) raw.delete();
  }
}

async function download(source: BackgroundSource): Promise<File> {
  const url = getItemImageUrl(source.itemId, source.type, source.index, source.tag, backgroundPixelSize());
  if (!url) throw new Error("No server session to fetch the picture from");
  const raw = await File.downloadFileAsync(url, new File(Paths.cache, `background-${Date.now()}`), { idempotent: true });
  if (!raw.size) {
    if (raw.exists) raw.delete();
    throw new Error("The server sent an empty picture");
  }
  return raw;
}

/** A library picture whose file is gone is fetched and resized again: one try for each run of the app, failed or not. */
function restore(name: string): Promise<void> {
  const source = getUiPreferences().customBackgroundSource;
  const picture = new File(directory(), name);
  if (!source || picture.exists) return Promise.resolve();
  restoring ??= waitForConfig().then(async () => resize(await download(source), picture));
  return restoring;
}

/** The file drawn at a blur strength: the picture itself when sharp, else its blurred copy, written the first time it is drawn. */
async function fileFor(name: string, blur: BackgroundBlur): Promise<File> {
  await restore(name);
  const picture = new File(directory(), name);
  if (blur === 0) return picture;
  const blurred = new File(directory(), name.replace(/\.jpg$/, `-${blur}.jpg`));
  if (!blurred.exists) await write(picture, blurred, BLURRED_EDGE, BLUR_SHARE[blur]);
  return blurred;
}

/** Decodes the picture at the chosen blur while its canvas is the chosen one, and lets it go otherwise. A stored name whose file is gone decodes to nothing. */
export function loadCustomBackground(): void {
  const preferences = getUiPreferences();
  const name = preferences.background === "custom" ? preferences.customBackground : null;
  const blur = preferences.customBackgroundBlur;
  const key = name ? `${name}:${blur}` : null;
  if (key === (decoded?.key ?? null) || (key !== null && key === decoding)) return;
  if (!name || !key) {
    show(null);
    return;
  }
  decoding = key;
  const wanted = () => {
    const now = getUiPreferences();
    return now.background === "custom" && now.customBackground === name && now.customBackgroundBlur === blur;
  };
  fileFor(name, blur)
    .then(async (file) => {
      const picture = await Image.loadAsync(file.uri);
      if (!wanted()) {
        picture.release();
        return;
      }
      show({ key, picture });
      removeOthers([name, file.name]);
    })
    .catch((error) => {
      logger.warn("Background picture did not load", error, { service: "CustomBackground" });
      if (wanted()) show(null);
    })
    .finally(() => {
      if (decoding === key) decoding = null;
    });
}

subscribeUiPreferences(loadCustomBackground);

export function getCustomBackground(): ImageRef | null {
  return decoded?.picture ?? null;
}

export function subscribeCustomBackground(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `raw`, any image file, becomes the picture; `source` is where the server holds it, null when it does not. */
async function keep(raw: File, source: BackgroundSource | null): Promise<void> {
  const picture = new File(directory(), `${Date.now()}.jpg`);
  await resize(raw, picture);
  updateUiPreferences({ background: "custom", customBackground: picture.name, customBackgroundSource: source });
}

export async function setBackgroundFromLibrary({ itemId, type, index, tag }: BackgroundSource): Promise<void> {
  const source = { itemId, type, index, tag };
  await keep(await download(source), source);
}

export function photosPickerAvailable(): boolean {
  return !Platform.isTV && !!NativeModules.ImagePicker;
}

/** False when the viewer closed the picker without choosing. */
export async function setBackgroundFromPhotos(): Promise<boolean> {
  const uri: string | null = await NativeModules.ImagePicker.pick();
  if (!uri) return false;
  await keep(new File(uri), null);
  return true;
}
