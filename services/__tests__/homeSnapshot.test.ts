/** The last Home kept on the device: written for one account and layout, read back only for them. */
import { HOME_SNAPSHOT_FILENAME, HOME_SNAPSHOT_ROW_CARDS, homeRowSeed, readHomeSnapshot, resetHomeSnapshot, saveHomeRow, saveHomeSetup, saveHomeViews } from "../homeSnapshot";

jest.mock("expo-file-system", () => {
  const store = new Map<string, string>();
  return {
    __store: store,
    Paths: { document: "documents", cache: "caches" },
    File: class {
      private readonly key: string;
      constructor(dir: string, name: string) {
        this.key = `${dir}/${name}`;
      }
      get exists() {
        return store.has(this.key);
      }
      textSync() {
        return store.get(this.key) ?? "";
      }
      delete() {
        store.delete(this.key);
      }
      create() {
        store.set(this.key, "");
      }
      writeSync(text: string) {
        store.set(this.key, text);
      }
    },
  };
});
let mockAccount = { server: "http://server:8096", userId: "user-1" };
jest.mock("@/services/jellyfinApi", () => ({ getCachedConfig: () => mockAccount }));
jest.mock("@/utils/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));
const mockFiles = (jest.requireMock("expo-file-system") as { __store: Map<string, string> }).__store;

const FILE = `caches/${HOME_SNAPSHOT_FILENAME}`;
const SETUP = { sections: ["resume" as const, "nextup" as const], latestExcludes: ["lib-2"] };
const VIEWS = [{ Id: "lib-1", Name: "Films" }] as never[];

/** A later launch: what was written is all that is left. */
function relaunch() {
  jest.advanceTimersByTime(2000);
  resetHomeSnapshot();
}

describe("the Home kept on the device", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockFiles.clear();
    resetHomeSnapshot();
    mockAccount = { server: "http://server:8096", userId: "user-1" };
  });
  afterEach(() => {
    resetHomeSnapshot();
    jest.useRealTimers();
  });

  it("reads back the sections, the libraries and each row on a later launch", () => {
    saveHomeSetup("jellyfin", SETUP);
    saveHomeViews("jellyfin", VIEWS);
    saveHomeRow("jellyfin", "nextUp", [{ Id: "ep-1" }]);
    saveHomeRow("jellyfin", "resumeBook", []);
    relaunch();

    expect(readHomeSnapshot("jellyfin")).toMatchObject({ setup: SETUP, views: VIEWS });
    expect(homeRowSeed("jellyfin", "nextUp")).toEqual([{ Id: "ep-1" }]);
    expect(homeRowSeed("jellyfin", "resumeBook")).toEqual([]);
    expect(homeRowSeed("jellyfin", "latest:lib-1")).toBeUndefined();
  });

  it("writes once, two seconds after the last change", () => {
    saveHomeViews("jellyfin", VIEWS);
    jest.advanceTimersByTime(1500);
    saveHomeRow("jellyfin", "nextUp", [{ Id: "ep-1" }]);
    jest.advanceTimersByTime(1500);
    expect(mockFiles.has(FILE)).toBe(false);
    jest.advanceTimersByTime(500);
    expect(JSON.parse(mockFiles.get(FILE)!).rows).toEqual({ nextUp: [{ Id: "ep-1" }] });
  });

  it("reads nothing for another account or the other layout", () => {
    saveHomeViews("jellyfin", VIEWS);
    relaunch();
    expect(readHomeSnapshot("tomo")).toBeNull();

    mockAccount = { server: "http://server:8096", userId: "user-2" };
    expect(readHomeSnapshot("jellyfin")).toBeNull();
    expect(homeRowSeed("jellyfin", "nextUp")).toBeUndefined();

    mockAccount = { server: "http://other:8096", userId: "user-1" };
    expect(readHomeSnapshot("jellyfin")).toBeNull();
  });

  it("starts over when another account saves, and saves nothing while signed out", () => {
    saveHomeRow("jellyfin", "nextUp", [{ Id: "ep-1" }]);
    mockAccount = { server: "http://server:8096", userId: "user-2" };
    saveHomeViews("jellyfin", VIEWS);
    expect(homeRowSeed("jellyfin", "nextUp")).toBeUndefined();

    mockFiles.clear();
    resetHomeSnapshot();
    mockAccount = { server: "", userId: "" };
    saveHomeViews("jellyfin", VIEWS);
    jest.advanceTimersByTime(2000);
    expect(mockFiles.has(FILE)).toBe(false);
  });

  it("keeps a row's first cards only, without their media sources", () => {
    const cards = Array.from({ length: HOME_SNAPSHOT_ROW_CARDS + 5 }, (_, index) => ({ Id: `item-${index}`, MediaSources: [{ Id: "source" }] }));
    saveHomeRow("jellyfin", "latest:lib-1", cards);
    saveHomeRow("jellyfin", "continue", [{ video: { Id: "film", MediaSources: [{ Id: "source" }] }, progressPercent: 0.4 }]);

    expect(homeRowSeed("jellyfin", "latest:lib-1")).toHaveLength(HOME_SNAPSHOT_ROW_CARDS);
    expect(homeRowSeed("jellyfin", "latest:lib-1")?.[0]).toEqual({ Id: "item-0" });
    expect(homeRowSeed("jellyfin", "continue")).toEqual([{ video: { Id: "film" }, progressPercent: 0.4 }]);
  });

  it("holds On Now and Active Recordings for this run and never writes them", () => {
    saveHomeRow("jellyfin", "onNow", [{ Id: "channel" }]);
    saveHomeRow("jellyfin", "activeRecordings", [{ Id: "recording" }]);
    saveHomeRow("jellyfin", "nextUp", [{ Id: "ep-1" }]);
    expect(homeRowSeed("jellyfin", "onNow")).toEqual([{ Id: "channel" }]);

    relaunch();
    expect(homeRowSeed("jellyfin", "onNow")).toBeUndefined();
    expect(homeRowSeed("jellyfin", "activeRecordings")).toBeUndefined();
    expect(homeRowSeed("jellyfin", "nextUp")).toEqual([{ Id: "ep-1" }]);
  });

  it("reads nothing from a file it cannot parse or does not know", () => {
    mockFiles.set(FILE, "{not json");
    expect(readHomeSnapshot("jellyfin")).toBeNull();

    resetHomeSnapshot();
    mockFiles.set(FILE, JSON.stringify({ version: 9, account: "http://server:8096|user-1", layout: "jellyfin", views: [], rows: {} }));
    expect(readHomeSnapshot("jellyfin")).toBeNull();
  });
});
