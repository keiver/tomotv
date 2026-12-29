import fs from "node:fs";
import path from "node:path";
import React from "react";
import { Text } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

jest.unmock("expo-router");
jest.unmock("react-native-safe-area-context");

const mockSession = { signedIn: false, changed: () => {} };
jest.mock("@/services/jellyfinApi", () => ({
  waitForConfig: () => Promise.resolve(),
  isAuthenticated: () => mockSession.signedIn,
  subscribeAuthChange: (listener: () => void) => {
    mockSession.changed = listener;
    return () => {};
  },
}));
jest.mock("@/services/liveTvPreferences", () => ({ getLiveTvPreferences: jest.fn() }));
jest.mock("@/services/downloads/manager", () => ({
  downloadManager: { subscribe: () => () => {}, getState: () => ({ hydrated: true, entries: [] }), hydrate: () => Promise.resolve() },
}));
jest.mock("@/services/downloads/offlineProgress", () => ({ flushOfflinePositions: jest.fn() }));
jest.mock("@/services/jellyfin/liveTv", () => ({ closeLeftoverOpens: jest.fn() }));
jest.mock("@/services/jellyfin/playback", () => ({ resetPlaybackReportBackoff: jest.fn() }));
jest.mock("@/services/jellyfin/bitrateTest", () => ({ nudgeBitrateMemory: jest.fn(), warmBitrateMemory: jest.fn() }));
jest.mock("@/services/multiAudioLoader", () => ({ registerMultiAudioPlugin: jest.fn() }));
jest.mock("@/services/screenshotSizeLock", () => ({ applyScreenshotSizeLockAtLaunch: jest.fn() }));
jest.mock("@/services/localRemux", () => ({ videoDecodeSupport: jest.fn() }));
jest.mock("@/services/recordingHold", () => ({ watchRecordingHolds: () => () => {} }));
jest.mock("@/services/topShelfChannelEdits", () => ({ startShelfChannelEdits: () => () => {} }));
jest.mock("@/hooks/useAppStateRefresh", () => ({ useAppStateRefresh: jest.fn() }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#ffcc00" }) }));
jest.mock("@/hooks/useLocale", () => ({ useLocale: jest.fn() }));
jest.mock("@/components/ambient-background", () => ({ preloadAmbientBackgrounds: jest.fn() }));

const mockPassThrough = ({ children }: { children: React.ReactNode }) => children;
jest.mock("@/contexts/LoadingContext", () => ({ LoadingProvider: mockPassThrough }));
jest.mock("@/contexts/LibraryContext", () => ({ LibraryProvider: mockPassThrough }));
jest.mock("@/contexts/LibraryFiltersContext", () => ({ LibraryFiltersProvider: mockPassThrough }));
jest.mock("@/contexts/PlayerSessionContext", () => ({ PlayerSessionProvider: mockPassThrough }));
jest.mock("@/contexts/PlayQueueContext", () => ({ PlayQueueProvider: mockPassThrough }));
jest.mock("@/components/locale-boundary", () => ({ LocaleBoundary: mockPassThrough }));
jest.mock("@/components/error-boundary", () => ({ ErrorBoundary: mockPassThrough }));
jest.mock("@/components/player-host", () => ({ PlayerHost: () => null }));
jest.mock("@/components/audio-mini-player", () => ({ AudioMiniPlayer: () => null }));
jest.mock("@/components/mac-key-commands", () => ({ MacKeyCommands: () => null }));
jest.mock("@/components/diagnostics-inbox", () => ({ DiagnosticsInbox: () => null }));
jest.mock("@/components/sync-play-driver", () => ({ SyncPlayDriver: () => null }));

const APP = path.resolve(__dirname, "..");

/** Every root route the app has, by its real name, each drawn as its own name. */
function rootRoutes(): Record<string, React.ComponentType> {
  const routes: Record<string, React.ComponentType> = {};
  const add = (name: string) => {
    routes[name] = () => <Text>{name}</Text>;
  };
  for (const entry of fs.readdirSync(APP, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name.startsWith("_") || entry.name.startsWith("+")) continue;
    if (entry.isFile() && entry.name.endsWith(".tsx")) add(entry.name.replace(/\.tsx$/, ""));
    else if (entry.isDirectory() && entry.name === "(tabs)") add("(tabs)/index");
    else if (entry.isDirectory()) {
      for (const file of fs.readdirSync(path.join(APP, entry.name))) {
        if (file.endsWith(".tsx") && !file.startsWith("_")) add(`${entry.name}/${file.replace(/\.tsx$/, "")}`);
      }
    }
  }
  return routes;
}

process.env.EXPO_ROUTER_IMPORT_MODE = "sync";
require("expo-router/build/testing-library/mocks");
const { ExpoRoot } = require("expo-router/build/ExpoRoot");
const { inMemoryContext } = require("expo-router/build/testing-library/context-stubs");
const { Slot, router } = require("expo-router");
const rootLayout = require("../_layout");

async function launch(): Promise<TestRenderer.ReactTestRenderer> {
  const routes = { ...rootRoutes(), _layout: rootLayout, "(tabs)/_layout": () => <Slot /> };
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<ExpoRoot context={inMemoryContext(routes)} location="/" />);
  });
  await act(async () => {});
  return tree;
}

const drawn = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => node.props.children);

describe("the root stack", () => {
  let tree: TestRenderer.ReactTestRenderer;

  beforeEach(() => {
    mockSession.signedIn = false;
  });

  afterEach(async () => {
    await act(async () => tree.unmount());
  });

  it("opens on Who's watching for a signed-out device with nothing downloaded", async () => {
    tree = await launch();
    expect(drawn(tree)).toEqual(["who-is-watching"]);
  });

  it("opens on the tabs for a signed-in device", async () => {
    mockSession.signedIn = true;
    tree = await launch();
    expect(drawn(tree)).toEqual(["(tabs)/index"]);
  });

  it("goes from Who's watching to the tabs on a sign-in", async () => {
    tree = await launch();
    mockSession.signedIn = true;
    await act(async () => mockSession.changed());
    await act(async () => {});
    expect(drawn(tree)).toEqual(["(tabs)/index"]);
  });

  it("leaves a folder pushed over the tabs for Who's watching on a sign-out", async () => {
    mockSession.signedIn = true;
    tree = await launch();
    await act(async () => router.push("/library-1"));
    expect(drawn(tree)).toContain("[folderId]");
    mockSession.signedIn = false;
    await act(async () => mockSession.changed());
    await act(async () => {});
    expect(drawn(tree)).toEqual(["who-is-watching"]);
  });
});
