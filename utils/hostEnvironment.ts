import Constants from "expo-constants";
import { NativeModules, Platform } from "react-native";

/** The machine the app is on, as the diagnostics story names it. */
export type DeviceName = "iPhone" | "iPad" | "Mac" | "Apple TV";

type Environment = { isMac?: boolean; isiOSAppOnMac?: boolean; isSimulator?: boolean; model?: string; marketingName?: string | null; cores?: number; memoryBytes?: number };

/**
 * native/ios/DeviceEnvironment. React Native cannot tell a Mac: an
 * iOS build run by macOS reads as "pad" and Platform.isMacCatalyst is a compile-time flag.
 * A missing module reads as no Mac and no hardware, which is every test and Android.
 */
function readEnvironment(): Environment {
  if (Platform.OS !== "ios") return {};
  const module = NativeModules.DeviceEnvironment as (Environment & { getConstants?: () => Environment }) | undefined;
  if (!module) return {};
  if (typeof module.isMac === "boolean") return module;
  try {
    return module.getConstants?.() ?? {};
  } catch {
    return {};
  }
}

const ENVIRONMENT = readEnvironment();

export const IS_MAC = ENVIRONMENT.isMac === true;

/** A binary compiled for a simulator, whatever its build configuration. */
export const IS_SIMULATOR = ENVIRONMENT.isSimulator === true;

/** The playback suite's deep links (probe, dev-session, dev-prefs) answer in a dev build or a simulator build. */
export const SUITE_LINKS_ENABLED = __DEV__ || IS_SIMULATOR;

export const THIS_DEVICE: DeviceName = Platform.isTV ? "Apple TV" : IS_MAC ? "Mac" : Platform.OS === "ios" && Platform.isPad ? "iPad" : "iPhone";

/** The platform this binary targets. On a Mac, Catalyst and the iPad binary are different builds. */
export function platformLabel(isTV: boolean, isMac: boolean, isiOSAppOnMac: boolean, isPad: boolean): string {
  if (isTV) return "tvOS";
  if (isMac) return isiOSAppOnMac ? "iPad on Mac" : "Mac Catalyst";
  return isPad ? "iPadOS" : "iOS";
}

export const APP_PLATFORM = platformLabel(Platform.isTV, IS_MAC, ENVIRONMENT.isiOSAppOnMac === true, Platform.OS === "ios" && Platform.isPad);

/** Apple's model identifier ("AppleTV6,2"), null where the native module is absent. */
export const DEVICE_MODEL: string | null = typeof ENVIRONMENT.model === "string" && ENVIRONMENT.model ? ENVIRONMENT.model : null;
/** The model as Apple sells it ("iPhone 17 Pro"); null for a Mac or a model the module does not know. */
export const DEVICE_MARKETING_NAME: string | null = typeof ENVIRONMENT.marketingName === "string" && ENVIRONMENT.marketingName ? ENVIRONMENT.marketingName : null;
export const DEVICE_CORES: number | null = typeof ENVIRONMENT.cores === "number" ? ENVIRONMENT.cores : null;
export const DEVICE_MEMORY_BYTES: number | null = typeof ENVIRONMENT.memoryBytes === "number" ? ENVIRONMENT.memoryBytes : null;

/**
 * Four characters separating two of the same machine. Expo's sessionId is per launch, which is
 * also a SyncPlay group's lifetime (the server drops a group once empty), so no name it goes
 * into outlives the run that made it, and it matches the tag on this device's log lines.
 */
export const DEVICE_SHORT_ID = Constants.sessionId?.slice(0, 4) ?? "----";

/** The device as a person picks it out of a list of them: its own name, then the short id. A Mac reports its name as "iPad". */
export const DEVICE_LABEL = `${IS_MAC ? THIS_DEVICE : (Constants.deviceName ?? THIS_DEVICE)} ${DEVICE_SHORT_ID}`;
