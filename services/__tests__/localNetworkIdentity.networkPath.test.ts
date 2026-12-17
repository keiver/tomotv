import { DeviceEventEmitter, NativeModules, Platform } from "react-native";

jest.mock("@/utils/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));
// The emitter's events land on DeviceEventEmitter, so a test can play the native side.
jest.mock("react-native/Libraries/EventEmitter/NativeEventEmitter", () => ({
  __esModule: true,
  default: class {
    addListener(name: string, listener: (event: unknown) => void) {
      return require("react-native").DeviceEventEmitter.addListener(name, listener);
    }
  },
}));

function load(module: object | undefined) {
  let mod!: typeof import("@/services/localNetworkIdentity");
  jest.isolateModules(() => {
    NativeModules.NetworkInfo = module;
    mod = require("@/services/localNetworkIdentity");
  });
  return mod;
}

describe("subscribeNetworkPath", () => {
  const os = Platform.OS;
  beforeEach(() => {
    Platform.OS = "ios";
  });
  afterAll(() => {
    Platform.OS = os;
  });

  it("hands each native path report to the listener until unsubscribed", () => {
    const listener = jest.fn();
    const unsubscribe = load({}).subscribeNetworkPath(listener);
    DeviceEventEmitter.emit("onNetworkPath", { available: false });
    DeviceEventEmitter.emit("onNetworkPath", { available: true });
    DeviceEventEmitter.emit("onNetworkPath", { available: true });
    expect(listener.mock.calls).toEqual([[false], [true], [true]]);
    unsubscribe();
    DeviceEventEmitter.emit("onNetworkPath", { available: false });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("gives a listener that joins later the path already reported", () => {
    const mod = load({});
    const first = jest.fn();
    const unsubscribeFirst = mod.subscribeNetworkPath(first);
    DeviceEventEmitter.emit("onNetworkPath", { available: false });

    const second = jest.fn();
    const unsubscribeSecond = mod.subscribeNetworkPath(second);

    expect(second.mock.calls).toEqual([[false]]);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  it("forgets the path once nobody listens, as the native monitor does", () => {
    const mod = load({});
    mod.subscribeNetworkPath(jest.fn())();
    DeviceEventEmitter.emit("onNetworkPath", { available: false });

    const later = jest.fn();
    const unsubscribe = mod.subscribeNetworkPath(later);

    expect(later).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("never calls the listener without the native module", () => {
    const listener = jest.fn();
    load(undefined).subscribeNetworkPath(listener)();
    DeviceEventEmitter.emit("onNetworkPath", { available: false });
    expect(listener).not.toHaveBeenCalled();
  });
});
