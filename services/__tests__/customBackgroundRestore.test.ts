/** A library picture whose file is gone is fetched again once for each run of the app; each test here is one run. */
jest.mock("expo-file-system", () => require("./fakeFileSystem"));
jest.mock("@/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("expo-image", () => ({
  Image: {
    loadAsync: async (uri: string) => {
      if (!require("./fakeFileSystem").fakeFs.has(uri)) throw new Error("no such file");
      return { uri, release: jest.fn() };
    },
  },
}));
jest.mock("@/services/jellyfinApi", () => ({
  getItemImageUrl: (itemId: string, type: string, index: number, tag: string) => `http://server/${itemId}/${type}/${index}/${tag}`,
  waitForConfig: async () => {},
}));

const FOLDER = "file:///doc/background";
const SOURCE = { itemId: "m1", type: "Backdrop" as const, index: 0, tag: "b1" };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function run() {
  jest.resetModules();
  const files = require("./fakeFileSystem") as typeof import("./fakeFileSystem");
  const write = jest.fn(async (source: string, destination: string) => {
    if (!files.fakeFs.has(source)) throw new Error("no such file");
    new files.File(destination).write("jpeg");
  });
  require("react-native").NativeModules.ImageWriter = { write };
  const preferences = require("../uiPreferences") as typeof import("../uiPreferences");
  const background = require("../customBackground") as typeof import("../customBackground");
  const download = files.File.downloadFileAsync as jest.Mock;
  const shown = () => (background.getCustomBackground() as unknown as { uri: string } | null)?.uri ?? null;
  return { files, write, preferences, background, download, shown };
}

describe("customBackground, a picture file the system removed", () => {
  it("fetches a library picture again under the same name and draws it", async () => {
    const { files, preferences, download, shown } = run();

    preferences.updateUiPreferences({ background: "custom", customBackground: "1.jpg", customBackgroundSource: SOURCE });
    await settle();

    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0]).toBe("http://server/m1/Backdrop/0/b1");
    expect(shown()).toBe(`${FOLDER}/1.jpg`);
    expect([...files.fakeFs.keys()].filter((key) => key.startsWith("file:///cache/"))).toEqual([]);
  });

  it("writes the blurred copy from the picture it fetched again", async () => {
    const { write, preferences, shown } = run();

    preferences.updateUiPreferences({ background: "custom", customBackground: "1.jpg", customBackgroundSource: SOURCE, customBackgroundBlur: 2 });
    await settle();

    expect(write).toHaveBeenLastCalledWith(`${FOLDER}/1.jpg`, `${FOLDER}/1-2.jpg`, 960, 0.015);
    expect(shown()).toBe(`${FOLDER}/1-2.jpg`);
  });

  it("does not fetch a second time in the same run when the file is removed again", async () => {
    const { files, preferences, download, shown } = run();
    preferences.updateUiPreferences({ background: "custom", customBackground: "1.jpg", customBackgroundSource: SOURCE });
    await settle();
    files.fakeFs.delete(`${FOLDER}/1.jpg`);

    preferences.updateUiPreferences({ customBackgroundBlur: 1 });
    await settle();
    preferences.updateUiPreferences({ customBackgroundBlur: 0 });
    await settle();

    expect(download).toHaveBeenCalledTimes(1);
    expect(shown()).toBeNull();
    expect(preferences.getUiPreferences().background).toBe("custom");
  });

  it("does not try again in the same run after the fetch failed, and keeps the choice", async () => {
    const { preferences, download, shown } = run();
    download.mockRejectedValueOnce(new Error("offline"));
    preferences.updateUiPreferences({ background: "custom", customBackground: "1.jpg", customBackgroundSource: SOURCE });
    await settle();

    preferences.updateUiPreferences({ customBackgroundBlur: 1 });
    await settle();

    expect(download).toHaveBeenCalledTimes(1);
    expect(shown()).toBeNull();
    expect(preferences.getUiPreferences().customBackground).toBe("1.jpg");
  });

  it("fetches once when the blur changes while the picture is being fetched, and draws the blur chosen last", async () => {
    const { preferences, download, shown } = run();
    let finish!: () => void;
    download.mockImplementationOnce(async (_url: string, destination: { write: (content: string) => void }) => {
      await new Promise<void>((resolve) => (finish = resolve));
      destination.write("poster-bytes");
      return destination;
    });
    preferences.updateUiPreferences({ background: "custom", customBackground: "1.jpg", customBackgroundSource: SOURCE });
    await settle();

    preferences.updateUiPreferences({ customBackgroundBlur: 3 });
    await settle();
    finish();
    await settle();

    expect(download).toHaveBeenCalledTimes(1);
    expect(shown()).toBe(`${FOLDER}/1-3.jpg`);
  });

  it("fetches nothing for a picture that came from Photos", async () => {
    const { preferences, download, shown } = run();

    preferences.updateUiPreferences({ background: "custom", customBackground: "1.jpg", customBackgroundSource: null });
    await settle();

    expect(download).not.toHaveBeenCalled();
    expect(shown()).toBeNull();
  });
});
