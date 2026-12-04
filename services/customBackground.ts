/** The viewer's own background picture: one JPEG kept on this device, and its decoded copy for the canvas. */
import { getUiPreferences, subscribeUiPreferences, updateUiPreferences } from "@/services/uiPreferences";
import { logger } from "@/utils/logger";
import { Directory, File, Paths } from "expo-file-system";
import { Image, type ImageRef } from "expo-image";
import { Dimensions, NativeModules, PixelRatio, Platform } from "react-native";

const DIRECTORY = "background";
const MAX_EDGE = 3840;

let decoded: { name: string; picture: ImageRef } | null = null;
let decoding: string | null = null;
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

function show(next: typeof decoded): void {
  decoded = next;
  for (const listener of listeners) listener();
}

function removeOthers(name: string): void {
  try {
    for (const entry of directory().list()) {
      if (entry instanceof File && entry.name !== name) entry.delete();
    }
  } catch (error) {
    logger.warn("Old background pictures were not removed", error, { service: "CustomBackground" });
  }
}

/** Decodes the picture while its canvas is the chosen one, and lets it go otherwise. A stored name whose file is gone decodes to nothing. */
export function loadCustomBackground(): void {
  const preferences = getUiPreferences();
  const name = preferences.background === "custom" ? preferences.customBackground : null;
  if (name === (decoded?.name ?? null) || (name !== null && name === decoding)) return;
  if (!name) {
    show(null);
    return;
  }
  decoding = name;
  const wanted = () => getUiPreferences().background === "custom" && getUiPreferences().customBackground === name;
  Image.loadAsync(new File(directory(), name).uri)
    .then((picture) => {
      if (!wanted()) return;
      show({ name, picture });
      removeOthers(name);
    })
    .catch((error) => {
      logger.warn("Background picture did not load", error, { service: "CustomBackground" });
      if (wanted()) show(null);
    })
    .finally(() => {
      if (decoding === name) decoding = null;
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

function newFile(): File {
  return new File(directory(), `${Date.now()}.jpg`);
}

/** `url` answers a JPEG no larger than backgroundPixelSize. */
export async function setBackgroundFromUrl(url: string): Promise<void> {
  if (!url) throw new Error("No server session to fetch the picture from");
  const file = await File.downloadFileAsync(url, newFile(), { idempotent: true });
  if (!file.size) {
    if (file.exists) file.delete();
    throw new Error("The server sent an empty picture");
  }
  updateUiPreferences({ background: "custom", customBackground: file.name });
}

export function photosPickerAvailable(): boolean {
  return !Platform.isTV && !!NativeModules.ImagePicker;
}

/** False when the viewer closed the picker without choosing. */
export async function setBackgroundFromPhotos(): Promise<boolean> {
  const uri: string | null = await NativeModules.ImagePicker.pick(backgroundPixelSize());
  if (!uri) return false;
  const file = newFile();
  await new File(uri).move(file);
  updateUiPreferences({ background: "custom", customBackground: file.name });
  return true;
}
