import type ReactType from "react";
import type RendererType from "react-test-renderer";

describe("Mac tab bar host", () => {
  let React: typeof ReactType;
  let renderer: typeof RendererType;
  let Host: ReactType.ComponentType<ReactType.PropsWithChildren>;
  let tree: RendererType.ReactTestRenderer | undefined;
  let nativeComponent: jest.Mock;

  function load(platform: string) {
    jest.resetModules();
    jest.doMock("@/utils/hostEnvironment", () => ({ APP_PLATFORM: platform }));
    nativeComponent = jest.fn(() => "MacTabBar");
    jest.doMock("react-native", () => ({
      requireNativeComponent: nativeComponent,
      StyleSheet: { create: (styles: unknown) => styles },
    }));
    React = require("react");
    renderer = require("react-test-renderer");
    Host = require("../mac-tab-bar-host").MacTabBarHost;
  }

  afterEach(async () => {
    if (tree) await renderer.act(async () => tree?.unmount());
    tree = undefined;
  });

  it("renders the navigator in the first commit and keeps it mounted through updates", async () => {
    load("Mac Catalyst");
    const mounted = jest.fn();
    const unmounted = jest.fn();
    function Tabs({ selected }: { selected: string }) {
      React.useEffect(() => {
        mounted();
        return unmounted;
      }, []);
      return React.createElement("tabs", { selected });
    }
    await renderer.act(async () => {
      tree = renderer.create(React.createElement(Host, null, React.createElement(Tabs, { selected: "home" })));
    });
    expect(tree?.root.findByType(Tabs).props.selected).toBe("home");
    expect(mounted).toHaveBeenCalledTimes(1);
    await renderer.act(async () => {
      tree?.update(React.createElement(Host, null, React.createElement(Tabs, { selected: "settings" })));
    });
    expect(tree?.root.findByType(Tabs).props.selected).toBe("settings");
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
    expect(nativeComponent).toHaveBeenCalledWith("MacTabBar");
  });

  it.each(["iOS", "iPadOS", "tvOS", "iPad on Mac"])("leaves the navigator unwrapped on %s", async (platform) => {
    load(platform);
    await renderer.act(async () => {
      tree = renderer.create(React.createElement(Host, null, React.createElement("tabs")));
    });
    expect(tree?.toJSON()).toEqual({ type: "tabs", props: {}, children: null });
    expect(nativeComponent).not.toHaveBeenCalled();
  });
});
