/** The failed-load block: which action claims TV focus and for how long, where Up from it goes, and what Switch Server does. */
import { LoadError } from "@/components/load-error";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

const mockDismissTo = jest.fn();
const mockSignOut = jest.fn(async () => {});
let mockScreenFocused = true;
jest.mock("expo-router", () => ({ useRouter: () => ({ dismissTo: mockDismissTo }), useIsFocused: () => mockScreenFocused }));
jest.mock("@/hooks/useCardPalette", () => ({ useCardPalette: () => ({ accent: "#FFC312", onAccent: "#000" }) }));
jest.mock("@/services/jellyfinApi", () => ({ signOut: () => mockSignOut() }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/components/loading-row", () => ({ LoadingRow: () => null }));
jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

type ButtonProps = { title: string; ref?: unknown; nextFocusUp?: number; hasTVPreferredFocus?: boolean; onFocus: () => void; onPress: () => void };
let mockButtons: ButtonProps[] = [];
jest.mock("@/components/FocusableButton", () => ({
  FocusableButton: (props: ButtonProps) => {
    mockButtons.push(props);
    return null;
  },
}));

const RETRY = "common.retry";
const SWITCH = "common.switchServer";
const button = (title: string) => [...mockButtons].reverse().find((props) => props.title === title)!;
const block = (props: Partial<React.ComponentProps<typeof LoadError>> = {}) => <LoadError message="offline" recovering={false} onRetry={jest.fn()} {...props} />;

async function render(props?: Partial<React.ComponentProps<typeof LoadError>>): Promise<TestRenderer.ReactTestRenderer> {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(block(props));
  });
  return tree;
}

beforeEach(() => {
  mockButtons = [];
  mockScreenFocused = true;
  jest.clearAllMocks();
});

it("has Retry claim focus until an action has had it", async () => {
  const tree = await render();
  expect(button(RETRY).hasTVPreferredFocus).toBe(true);
  expect(button(SWITCH).hasTVPreferredFocus).toBe(false);

  await act(async () => button(SWITCH).onFocus());
  expect(button(RETRY).hasTVPreferredFocus).toBe(false);
  act(() => tree.unmount());
});

it("claims nothing from a covered screen", async () => {
  mockScreenFocused = false;
  const tree = await render();
  expect(button(RETRY).hasTVPreferredFocus).toBe(false);
  act(() => tree.unmount());
});

it("shows no action while the server is looked for, and claims focus again after", async () => {
  const tree = await render();
  await act(async () => button(RETRY).onFocus());

  mockButtons = [];
  await act(async () => tree.update(block({ recovering: true })));
  expect(mockButtons).toHaveLength(0);

  await act(async () => tree.update(block()));
  expect(button(RETRY).hasTVPreferredFocus).toBe(true);
  act(() => tree.unmount());
});

it("gives the node and the Up link to Retry, or to Switch Server when there is no Retry", async () => {
  const actionRef = jest.fn();
  let tree = await render({ actionRef, nextFocusUp: 11 });
  expect(button(RETRY)).toMatchObject({ ref: actionRef, nextFocusUp: 11 });
  expect(button(SWITCH).ref).toBeUndefined();
  expect(button(SWITCH).nextFocusUp).toBeUndefined();
  act(() => tree.unmount());

  mockButtons = [];
  tree = await render({ actionRef, nextFocusUp: 11, onRetry: undefined });
  expect(mockButtons.every((props) => props.title === SWITCH)).toBe(true);
  expect(button(SWITCH)).toMatchObject({ ref: actionRef, nextFocusUp: 11, hasTVPreferredFocus: true });
  act(() => tree.unmount());
});

it("signs out, then returns to the root, on Switch Server", async () => {
  const tree = await render();
  await act(async () => button(SWITCH).onPress());
  expect(mockSignOut).toHaveBeenCalledTimes(1);
  expect(mockDismissTo).toHaveBeenCalledWith("/");
  act(() => tree.unmount());
});
