const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const withMacKeyCommands = require("../../plugins/withMacKeyCommands");
const { expo } = require("../../app.json");

function templateFile(name) {
  return execFileSync("tar", ["-xOf", path.join(path.dirname(require.resolve("expo/package.json")), "template.tgz"), `package/ios/HelloWorld/${name}`], { encoding: "utf8" });
}

async function appDelegateWithMacKeyCommands() {
  const config = withMacKeyCommands({ ...structuredClone(expo), _internal: { projectRoot: path.resolve(__dirname, "../..") } });
  const result = await config.mods.ios.appDelegate({ ...config, modResults: { language: "swift", contents: templateFile("AppDelegate.swift") }, modRequest: {} });
  return result.modResults.contents;
}

describe("UIKit scene support", () => {
  it("leaves the scene setup to the Expo template", () => {
    const plugin = expo.plugins.find((entry) => Array.isArray(entry) && entry[0] === "expo-build-properties");
    expect(plugin[1].ios).not.toHaveProperty("enableSceneSupport");
    expect(expo.ios.infoPlist).not.toHaveProperty("UIApplicationSceneManifest");

    const plist = templateFile("Info.plist");
    expect(plist).toContain("<key>UIApplicationSceneManifest</key>");
    expect(plist).toContain("<string>$(PRODUCT_MODULE_NAME).SceneDelegate</string>");
    expect(templateFile("SceneDelegate.swift")).toContain("class SceneDelegate: ExpoAppSceneDelegate {");
  });

  it("keeps template startup in the scene delegate and adds the Mac key commands", async () => {
    const contents = await appDelegateWithMacKeyCommands();

    expect(contents).toContain("class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {");
    expect(contents).toContain("reactNativeFactory = factory");
    expect(contents).not.toContain("window = UIWindow(frame:");
    expect(contents).not.toContain("factory.startReactNative(");
    expect(contents).toContain("return MacKeyCommandsViewController()");
  });

  it("swaps the Mac controller in for the root view controller class Expo creates", async () => {
    const expoFactory = fs.readFileSync(path.join(path.dirname(require.resolve("expo/package.json")), "ios/Expo/ExpoReactNativeFactoryDelegate.swift"), "utf8");
    const [, expoRootClass] = expoFactory.match(/\?\? (\w+)\(\)/);
    const controller = fs.readFileSync(path.resolve(__dirname, "../../native/ios/MacKeyCommands/MacKeyCommands.swift"), "utf8");

    expect(await appDelegateWithMacKeyCommands()).toContain(`type(of: base) == ${expoRootClass}.self`);
    expect(controller).toContain(`class MacKeyCommandsViewController: ${expoRootClass} {`);
  });
});
