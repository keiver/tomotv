/** Signing out on the servers screen: a spinner from the confirm press until the sign-out finishes, on the phone band and the TV row. */
import ServersScreen from "@/app/connect/servers";
import { SectionActionBand } from "@/components/settings/SectionActionBand";
import { ListRow } from "@/components/settings/ListRow";
import React from "react";
import { ActivityIndicator, Alert, Platform } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

const mockSignOut = jest.fn();
const mockDismissTo = jest.fn();
jest.mock("expo-router", () => ({
  router: { dismissAll: jest.fn(), dismissTo: (path: string) => mockDismissTo(path) },
  useFocusEffect: (effect: () => void) => jest.requireActual("react").useEffect(effect, [effect]),
}));
jest.mock("@/services/jellyfinApi", () => ({
  getStoredUserName: jest.fn(async () => "sam"),
  isAuthenticated: () => true,
  isDemoMode: jest.fn(async () => false),
  signOut: () => mockSignOut(),
}));
jest.mock("@/components/settings/ConnectStepScreen", () => ({ ConnectStepScreen: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/components/settings/ServerConnectFlow", () => ({ ServerConnectFlow: ({ footer }: { footer?: React.ReactNode }) => footer ?? null }));
jest.mock("@/components/settings/SectionFooter", () => ({ SectionFooter: ({ children }: { children: React.ReactNode }) => children }));
jest.mock("@/components/settings/AboutSection", () => ({ AboutSection: () => null }));
jest.mock("@/components/settings/UiSection", () => ({ UiSection: () => null }));

describe.each([
  { device: "phone", isTV: false },
  { device: "TV", isTV: true },
])("signing out on the $device", ({ isTV }) => {
  let tree: TestRenderer.ReactTestRenderer;
  let alert: jest.SpyInstance;
  const spinners = () => tree.root.findAllByType(ActivityIndicator).length;
  const pressSignOut = () => act(() => (isTV ? tree.root.findByType(ListRow) : tree.root.findByType(SectionActionBand)).findByProps({ accessibilityRole: "button" }).props.onPress?.());

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Platform, "isTV", "get").mockReturnValue(isTV);
    alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    await act(async () => {
      tree = TestRenderer.create(<ServersScreen />);
    });
    pressSignOut();
  });

  afterEach(() => {
    act(() => tree.unmount());
    jest.restoreAllMocks();
  });

  const confirm = () =>
    act(async () => {
      void alert.mock.calls[0][2][1].onPress();
    });

  it("shows a spinner and ignores presses until the sign-out finishes, then navigates", async () => {
    let finish!: () => void;
    mockSignOut.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    expect(spinners()).toBe(0);
    await confirm();
    expect(spinners()).toBe(1);
    expect(mockDismissTo).not.toHaveBeenCalled();
    pressSignOut();
    expect(alert).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    expect(mockDismissTo).toHaveBeenCalledWith("/who-is-watching");
  });

  it("drops the spinner and shows the error when the sign-out fails", async () => {
    mockSignOut.mockRejectedValue(new Error("failed"));
    await confirm();
    expect(spinners()).toBe(0);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(mockDismissTo).not.toHaveBeenCalled();
  });
});
