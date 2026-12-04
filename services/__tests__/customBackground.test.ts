/** The viewer's background picture: saved as one file on the device, decoded while its canvas is chosen, the file before it removed. */
jest.mock("expo-file-system", () => require("./fakeFileSystem"));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockLoadAsync = jest.fn();
jest.mock("expo-image", () => ({ Image: { loadAsync: (uri: string) => mockLoadAsync(uri) } }));

import { NativeModules, Platform } from "react-native";
import { getCustomBackground, loadCustomBackground, photosPickerAvailable, setBackgroundFromPhotos, setBackgroundFromUrl, subscribeCustomBackground } from "../customBackground";
import { getUiPreferences, updateUiPreferences } from "../uiPreferences";
import { fakeFs, File } from "./fakeFileSystem";

const FOLDER = "file:///doc/background";
const settle = () => new Promise((resolve) => setImmediate(resolve));
const stored = () => [...fakeFs.keys()].filter((key) => key.startsWith(`${FOLDER}/`));

describe("customBackground", () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    fakeFs.clear();
    mockLoadAsync.mockImplementation(async (uri: string) => ({ uri }));
    NativeModules.ImagePicker = { pick: jest.fn() };
    updateUiPreferences({ background: "artwork", customBackground: null });
    await settle();
  });

  it("saves a library picture as the one file in the background folder and chooses the picture canvas", async () => {
    await setBackgroundFromUrl("http://server/Items/m1/Images/Backdrop/0");
    await settle();

    expect(File.downloadFileAsync).toHaveBeenCalledWith("http://server/Items/m1/Images/Backdrop/0", expect.anything(), { idempotent: true });
    const preferences = getUiPreferences();
    expect(preferences.background).toBe("custom");
    expect(stored()).toEqual([`${FOLDER}/${preferences.customBackground}`]);
    expect(getCustomBackground()).toEqual({ uri: `${FOLDER}/${preferences.customBackground}` });
  });

  it("removes the picture before it once the new one is decoded", async () => {
    let now = 1000;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    await setBackgroundFromUrl("http://server/first");
    await settle();
    const first = getUiPreferences().customBackground;
    await setBackgroundFromUrl("http://server/second");
    await settle();
    clock.mockRestore();

    const second = getUiPreferences().customBackground;
    expect(second).not.toBe(first);
    expect(stored()).toEqual([`${FOLDER}/${second}`]);
  });

  it("changes nothing when the server has no session to fetch from, or sends nothing", async () => {
    await expect(setBackgroundFromUrl("")).rejects.toThrow();
    (File.downloadFileAsync as jest.Mock).mockImplementationOnce(async (_url: string, destination: File) => {
      destination.write("");
      return destination;
    });
    await expect(setBackgroundFromUrl("http://server/empty")).rejects.toThrow();

    expect(getUiPreferences().background).toBe("artwork");
    expect(stored()).toEqual([]);
  });

  it("moves the photo the viewer picked into the background folder", async () => {
    new File("file:///tmp/picked.jpg").write("jpeg");
    NativeModules.ImagePicker.pick.mockResolvedValue("file:///tmp/picked.jpg");

    await expect(setBackgroundFromPhotos()).resolves.toBe(true);
    await settle();

    expect(fakeFs.has("file:///tmp/picked.jpg")).toBe(false);
    expect(stored()).toEqual([`${FOLDER}/${getUiPreferences().customBackground}`]);
    expect(getUiPreferences().background).toBe("custom");
  });

  it("changes nothing when the viewer closes the photo picker without choosing", async () => {
    NativeModules.ImagePicker.pick.mockResolvedValue(null);

    await expect(setBackgroundFromPhotos()).resolves.toBe(false);

    expect(getUiPreferences().background).toBe("artwork");
    expect(stored()).toEqual([]);
  });

  it("lets the decoded picture go when another canvas is chosen and tells its subscribers", async () => {
    await setBackgroundFromUrl("http://server/first");
    await settle();
    const listener = jest.fn();
    const unsubscribe = subscribeCustomBackground(listener);

    updateUiPreferences({ background: "clear" });

    expect(getCustomBackground()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("decodes nothing when the stored picture's file is gone", async () => {
    mockLoadAsync.mockRejectedValue(new Error("no such file"));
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
