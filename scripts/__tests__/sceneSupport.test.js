const { execFileSync } = require("node:child_process");
const path = require("node:path");
const withMacKeyCommands = require("../../plugins/withMacKeyCommands");
const { expo } = require("../../app.json");

function templateFile(name) {
  return execFileSync("tar", ["-xOf", path.join(path.dirname(require.resolve("expo/package.json")), "template.tgz"), `package/ios/HelloWorld/${name}`], { encoding: "utf8" });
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
    const config = withMacKeyCommands({ ...structuredClone(expo), _internal: { projectRoot: path.resolve(__dirname, "../..") } });
    const result = await config.mods.ios.appDelegate({ ...config, modResults: { language: "swift", contents: templateFile("AppDelegate.swift") }, modRequest: {} });
    const contents = result.modResults.contents;

    expect(contents).toContain("class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {");
    expect(contents).toContain("reactNativeFactory = factory");
    expect(contents).not.toContain("window = UIWindow(frame:");
    expect(contents).not.toContain("factory.startReactNative(");
    expect(contents).toContain("return MacKeyCommandsViewController()");
  });
});
