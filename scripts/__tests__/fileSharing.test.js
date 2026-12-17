const withFileSharing = require("../../plugins/withFileSharing");
const { expo } = require("../../app.json");

describe("file sharing", () => {
  const originalMac = process.env.EXPO_MACCATALYST;
  const originalTV = process.env.EXPO_TV;
  afterEach(() => {
    if (originalMac === undefined) delete process.env.EXPO_MACCATALYST;
    else process.env.EXPO_MACCATALYST = originalMac;
    if (originalTV === undefined) delete process.env.EXPO_TV;
    else process.env.EXPO_TV = originalTV;
  });

  it("shows the app's Documents in Finder and Files on iPhone and iPad", async () => {
    process.env.EXPO_MACCATALYST = "0";
    process.env.EXPO_TV = "0";
    const config = withFileSharing(structuredClone(expo));
    const plist = await config.mods.ios.infoPlist({ ...config, modResults: {}, modRequest: {} });
    expect(plist.modResults).toMatchObject({ UIFileSharingEnabled: true, LSSupportsOpeningDocumentsInPlace: true });
  });

  it.each([
    ["tvOS", { EXPO_TV: "1", EXPO_MACCATALYST: "0" }],
    ["Mac", { EXPO_TV: "0", EXPO_MACCATALYST: "1" }],
  ])("leaves the %s build alone", (_name, env) => {
    Object.assign(process.env, env);
    const input = structuredClone(expo);
    expect(withFileSharing(input)).toBe(input);
  });

  it("is listed in app.json", () => {
    expect(expo.plugins).toContain("./plugins/withFileSharing");
  });
});
