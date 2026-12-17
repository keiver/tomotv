/** The viewer's background picture: resized into one file when chosen, a blurred copy written when a blur is chosen, only the one in use decoded. */
jest.mock("expo-file-system", () => require("./fakeFileSystem"));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockLoadAsync = jest.fn();
jest.mock("expo-image", () => ({ Image: { loadAsync: (uri: string) => mockLoadAsync(uri) } }));
let mockSession = true;
jest.mock("@/services/jellyfinApi", () => ({
  getItemImageUrl: (itemId: string, type: string, index: number, tag: string, maxWidth: number) => (mockSession ? `http://server/${itemId}/${type}/${index}/${tag}/${maxWidth}` : ""),
  waitForConfig: async () => {},
}));

import { NativeModules, Platform } from "react-native";
import {
  backgroundPixelSize,
  getCustomBackground,
  loadCustomBackground,
  photosPickerAvailable,
  setBackgroundFromLibrary,
  setBackgroundFromPhotos,
  subscribeCustomBackground,
} from "../customBackground";
import { getUiPreferences, updateUiPreferences } from "../uiPreferences";
import { fakeFs, File } from "./fakeFileSystem";

const FOLDER = "file:///doc/background";
const PICTURE = { itemId: "m1", type: "Backdrop" as const, index: 0, tag: "b1", name: "Film" };
const SOURCE = { itemId: "m1", type: "Backdrop", index: 0, tag: "b1" };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const stored = () => [...fakeFs.keys()].filter((key) => key.startsWith(`${FOLDER}/`)).sort();
const waiting = () => [...fakeFs.keys()].filter((key) => key.startsWith("file:///cache/") || key.startsWith("file:///tmp/"));
const picture = () => `${FOLDER}/${getUiPreferences().customBackground}`;
const blurred = (level: number) => picture().replace(".jpg", `-${level}.jpg`);
type Decoded = { uri: string; release: jest.Mock };
const shown = () => getCustomBackground() as unknown as Decoded | null;

describe("customBackground", () => {
  let write: jest.Mock;

  beforeEach(async () => {
    updateUiPreferences({ background: "artwork", customBackground: null, customBackgroundSource: null, customBackgroundBlur: 0 });
    await settle();
    jest.clearAllMocks();
    mockSession = true;
    fakeFs.clear();
    mockLoadAsync.mockImplementation(async (uri: string) => {
      if (!fakeFs.has(uri)) throw new Error("no such file");
      return { uri, release: jest.fn() };
    });
    write = jest.fn(async (source: string, destination: string) => {
      if (!fakeFs.has(source)) throw new Error("no such file");
      new File(destination).write("jpeg");
    });
    NativeModules.ImageWriter = { write };
    NativeModules.ImagePicker = { pick: jest.fn() };
  });

  it("resizes a library picture into the one file in the background folder, chooses the picture canvas and stores where the server holds it", async () => {
    await setBackgroundFromLibrary(PICTURE);
    await settle();

    const raw = (File.downloadFileAsync as jest.Mock).mock.calls[0][1] as File;
    expect((File.downloadFileAsync as jest.Mock).mock.calls[0][0]).toBe(`http://server/m1/Backdrop/0/b1/${backgroundPixelSize()}`);
    expect(getUiPreferences().customBackgroundSource).toEqual(SOURCE);
    expect(raw.uri.startsWith("file:///cache/")).toBe(true);
    expect(write).toHaveBeenCalledWith(raw.uri, picture(), backgroundPixelSize(), 0);
    expect(getUiPreferences().background).toBe("custom");
    expect(stored()).toEqual([picture()]);
    expect(waiting()).toEqual([]);
    expect(shown()?.uri).toBe(picture());
  });

  it("removes the picture before it once the new one is decoded, and never releases the decoded copy a view was given", async () => {
    let now = 1000;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    await setBackgroundFromLibrary(PICTURE);
    await settle();
    const first = shown();
    const firstFile = picture();
    await setBackgroundFromLibrary({ ...PICTURE, tag: "b2" });
    await settle();
    clock.mockRestore();

    expect(picture()).not.toBe(firstFile);
    expect(stored()).toEqual([picture()]);
    expect(first?.release).not.toHaveBeenCalled();
  });

  it("changes nothing when the server has no session to fetch from, or sends nothing", async () => {
    mockSession = false;
    await expect(setBackgroundFromLibrary(PICTURE)).rejects.toThrow();
    mockSession = true;
    (File.downloadFileAsync as jest.Mock).mockImplementationOnce(async (_url: string, destination: File) => {
      destination.write("");
      return destination;
    });
    await expect(setBackgroundFromLibrary(PICTURE)).rejects.toThrow();

    expect(write).not.toHaveBeenCalled();
    expect(getUiPreferences().background).toBe("artwork");
    expect(stored()).toEqual([]);
  });

  it("changes nothing and keeps no download when the picture cannot be resized", async () => {
    write.mockRejectedValueOnce(new Error("The image could not be decoded"));

    await expect(setBackgroundFromLibrary(PICTURE)).rejects.toThrow("The image could not be decoded");

    expect(getUiPreferences().background).toBe("artwork");
    expect(stored()).toEqual([]);
    expect(waiting()).toEqual([]);
  });

  it("resizes the photo the viewer picked into the background folder and removes the picker's copy", async () => {
    new File("file:///tmp/picked.heic").write("heic");
    NativeModules.ImagePicker.pick.mockResolvedValue("file:///tmp/picked.heic");

    await expect(setBackgroundFromPhotos()).resolves.toBe(true);
    await settle();

    expect(write).toHaveBeenCalledWith("file:///tmp/picked.heic", picture(), backgroundPixelSize(), 0);
    expect(getUiPreferences().customBackgroundSource).toBeNull();
    expect(waiting()).toEqual([]);
    expect(stored()).toEqual([picture()]);
    expect(getUiPreferences().background).toBe("custom");
  });

  it("changes nothing when the viewer closes the photo picker without choosing", async () => {
    NativeModules.ImagePicker.pick.mockResolvedValue(null);

    await expect(setBackgroundFromPhotos()).resolves.toBe(false);

    expect(write).not.toHaveBeenCalled();
    expect(getUiPreferences().background).toBe("artwork");
    expect(stored()).toEqual([]);
  });

  it("writes a small blurred copy when a blur is chosen and draws it, without releasing the sharp picture a view was given", async () => {
    await setBackgroundFromLibrary(PICTURE);
    await settle();
    const sharp = shown();
    write.mockClear();

    updateUiPreferences({ customBackgroundBlur: 2 });
    await settle();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(picture(), blurred(2), 960, 0.015);
    expect(shown()?.uri).toBe(blurred(2));
    expect(sharp?.release).not.toHaveBeenCalled();
    expect(stored()).toEqual([blurred(2), picture()].sort());
  });

  it("keeps only the copy for the blur in use, and none once the picture is sharp again", async () => {
    await setBackgroundFromLibrary(PICTURE);
    updateUiPreferences({ customBackgroundBlur: 1 });
    await settle();
    updateUiPreferences({ customBackgroundBlur: 3 });
    await settle();

    expect(write).toHaveBeenLastCalledWith(picture(), blurred(3), 960, 0.04);
    expect(stored()).toEqual([blurred(3), picture()].sort());

    updateUiPreferences({ customBackgroundBlur: 0 });
    await settle();

    expect(shown()?.uri).toBe(picture());
    expect(stored()).toEqual([picture()]);
  });

  it("does not write the blurred copy again when it is already on the device", async () => {
    await setBackgroundFromLibrary(PICTURE);
    updateUiPreferences({ customBackgroundBlur: 2 });
    await settle();
    updateUiPreferences({ background: "clear" });
    write.mockClear();

    updateUiPreferences({ background: "custom" });
    await settle();

    expect(write).not.toHaveBeenCalled();
    expect(shown()?.uri).toBe(blurred(2));
  });

  it("blurs a newly chosen picture at the blur already set", async () => {
    updateUiPreferences({ customBackgroundBlur: 1 });

    await setBackgroundFromLibrary(PICTURE);
    await settle();

    expect(write).toHaveBeenLastCalledWith(picture(), blurred(1), 960, 0.006);
    expect(shown()?.uri).toBe(blurred(1));
  });

  it("draws no picture once another canvas is chosen, tells its subscribers, and never releases the one a view was given", async () => {
    await setBackgroundFromLibrary(PICTURE);
    await settle();
    const decoded = shown();
    const listener = jest.fn();
    const unsubscribe = subscribeCustomBackground(listener);

    updateUiPreferences({ background: "clear" });

    expect(getCustomBackground()).toBeNull();
    expect(decoded?.release).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("lets go of a picture that finishes decoding after another canvas was chosen", async () => {
    await setBackgroundFromLibrary(PICTURE);
    await settle();
    updateUiPreferences({ background: "clear" });
    const late: Decoded = { uri: picture(), release: jest.fn() };
    let finish!: (decoded: Decoded) => void;
    mockLoadAsync.mockReturnValueOnce(new Promise<Decoded>((resolve) => (finish = resolve)));
    updateUiPreferences({ background: "custom" });
    await settle();

    updateUiPreferences({ background: "clear" });
    finish(late);
    await settle();

    expect(getCustomBackground()).toBeNull();
    expect(late.release).toHaveBeenCalledTimes(1);
  });

  it("decodes nothing when the stored picture's file is gone", async () => {
    updateUiPreferences({ background: "custom", customBackground: "1.jpg" });
    loadCustomBackground();
    await settle();

    expect(getCustomBackground()).toBeNull();
  });

  it("offers the photo picker only off Apple TV, where the native module exists", () => {
    expect(photosPickerAvailable()).toBe(true);
    delete NativeModules.ImagePicker;
    expect(photosPickerAvailable()).toBe(false);
    NativeModules.ImagePicker = { pick: jest.fn() };
    const isTV = Platform.isTV;
    Object.defineProperty(Platform, "isTV", { configurable: true, value: true });
    expect(photosPickerAvailable()).toBe(false);
    Object.defineProperty(Platform, "isTV", { configurable: true, value: isTV });
  });
});
