import assert from "node:assert/strict";
import { test } from "node:test";
import { reader } from "../appstore/asc.mjs";
import {
  ATTACH_BUILD_REQUESTS,
  PROCESSING_ATTEMPTS,
  acceptsSize,
  appRecord,
  attachBuild,
  createDraftVersion,
  editableAppInfo,
  isFirstVersion,
  listingPlatforms,
  listingSlot,
  placementGroup,
  platformVersions,
  selectedPlatforms,
  uploadedDevices,
} from "../appstore/platforms.mjs";

const version = (versionString, state, id = versionString) => ({ id, attributes: { versionString, appStoreState: state, appVersionState: state } });
test("a draft at app.json's version is open", () => {
  const draft = version("2.2.13", "PREPARE_FOR_SUBMISSION");
  assert.deepEqual(listingSlot([draft, version("2.2.12", "READY_FOR_DISTRIBUTION")], "IOS", "2.2.13"), { slot: "open", version: draft });
});
test("a platform with every version released is free", () => {
  assert.deepEqual(listingSlot([version("2.2.12", "READY_FOR_DISTRIBUTION"), version("2.2.11", "REPLACED_WITH_NEW_VERSION")], "IOS", "2.2.13"), { slot: "free" });
  assert.deepEqual(listingSlot([], "MAC_OS", "2.2.13"), { slot: "free" });
});
test("an older version waiting for review locks the platform", () => {
  const waiting = version("2.2.12", "WAITING_FOR_REVIEW");
  const found = listingSlot([waiting, version("2.2.11", "READY_FOR_DISTRIBUTION")], "MAC_OS", "2.2.13");
  assert.deepEqual(found, { slot: "locked", version: waiting, reason: "2.2.12 WAITING_FOR_REVIEW" });
});
test("app.json's own version in review or rejected locks the platform", () => {
  for (const state of ["IN_REVIEW", "DEVELOPER_REJECTED", "REJECTED", "PENDING_DEVELOPER_RELEASE"]) {
    assert.equal(listingSlot([version("2.2.13", state)], "TV_OS", "2.2.13").slot, "locked");
  }
});
test("app.json's version already released stops before the build", () => {
  assert.throws(() => listingSlot([version("2.2.13", "READY_FOR_DISTRIBUTION")], "IOS", "2.2.13"), /IOS 2.2.13 is already released/);
});
test("the app info takes a name change only while it is a draft", () => {
  const info = (state) => ({ id: state, attributes: { state } });
  assert.equal(editableAppInfo([info("READY_FOR_DISTRIBUTION"), info("WAITING_FOR_REVIEW")]), null);
  assert.equal(editableAppInfo([info("READY_FOR_DISTRIBUTION"), info("PREPARE_FOR_SUBMISSION")]).id, "PREPARE_FOR_SUBMISSION");
});
const histories = {
  IOS: [version("2.2.12", "READY_FOR_DISTRIBUTION")],
  MAC_OS: [version("2.2.12", "WAITING_FOR_REVIEW"), version("2.2.11", "READY_FOR_DISTRIBUTION")],
  TV_OS: [version("2.2.13", "PREPARE_FOR_SUBMISSION", "tv-draft")],
};
const historyApi = reader(async (method, url) => ({ data: histories[url.match(/filter\[platform\]=(\w+)/)[1]] }));
test("listing steps skip a platform in review and keep the others", async () => {
  const open = await listingPlatforms(historyApi, "app", "2.2.13", null);
  assert.deepEqual(
    open.map((p) => [p.platform, p.slot]),
    [
      ["IOS", "free"],
      ["TV_OS", "open"],
    ],
  );
});
test("naming a platform in review stops the listing step", async () => {
  await assert.rejects(listingPlatforms(historyApi, "app", "2.2.13", "MAC_OS"), /MAC_OS 2.2.12 WAITING_FOR_REVIEW/);
  assert.equal((await listingPlatforms(historyApi, "app", "2.2.13", "IOS"))[0].slot, "free");
});
test("opening a draft posts the platform, the version and the app, and returns the new version", async () => {
  const posts = [];
  const api = reader(async (method, url, body) => {
    assert.equal(method, "POST");
    posts.push([url, body]);
    return { data: version("2.2.16", "PREPARE_FOR_SUBMISSION", "new-draft") };
  });
  assert.equal((await createDraftVersion(api, "app", "TV_OS", "2.2.16")).id, "new-draft");
  assert.deepEqual(posts, [
    ["/v1/appStoreVersions", { data: { type: "appStoreVersions", attributes: { platform: "TV_OS", versionString: "2.2.16" }, relationships: { app: { data: { type: "apps", id: "app" } } } } }],
  ]);
});
test("platform selection includes Mac and rejects misspellings", () => {
  assert.deepEqual(selectedPlatforms(), ["IOS", "MAC_OS", "TV_OS"]);
  assert.deepEqual(selectedPlatforms("MAC_OS,IOS,MAC_OS"), ["MAC_OS", "IOS"]);
  assert.throws(() => selectedPlatforms("macOS"), /Unknown platform/);
});
test("first Mac version omits What's New until an earlier version was released", () => {
  const current = version("2.2.11", "PREPARE_FOR_SUBMISSION");
  assert.equal(isFirstVersion([current], "2.2.11"), true);
  assert.equal(isFirstVersion([current, version("2.2.10", "DEVELOPER_REJECTED")], "2.2.11"), true);
  assert.equal(isFirstVersion([current, version("2.2.10", "READY_FOR_SALE")], "2.2.11"), false);
  assert.equal(isFirstVersion([current, version("2.2.10", "REMOVED_FROM_SALE")], "2.2.11"), false);
});
test("wrong editable version stops instead of changing another release", () => {
  assert.throws(() => listingSlot([version("2.2.10", "PREPARE_FOR_SUBMISSION")], "MAC_OS", "2.2.11"), /draft is 2.2.10/);
});
test("release history follows pagination", async () => {
  const calls = [];
  const api = reader(async (method, url) => {
    calls.push(url);
    return calls.length === 1 ? { data: [version("2.2.12", "READY_FOR_DISTRIBUTION")], links: { next: "page2" } } : { data: [version("2.2.11", "REPLACED_WITH_NEW_VERSION")] };
  });
  assert.deepEqual(
    (await platformVersions(api, "app", "MAC_OS")).map((v) => v.id),
    ["2.2.12", "2.2.11"],
  );
  assert.equal(calls[1], "page2");
});
const DRAFT = version("2.2.11", "PREPARE_FOR_SUBMISSION", "draft");
const BUILD = { id: "build", attributes: { processingState: "VALID" } };
test("build selection waits for the exact version, number and Mac platform", async () => {
  let polls = 0;
  const patches = [];
  const api = reader(async (method, url, body) => {
    if (method === "PATCH") return void patches.push([url, body]);
    if (url.endsWith("/build")) return { data: BUILD };
    assert.match(url, /filter\[version\]=500/);
    assert.match(url, /filter\[preReleaseVersion.version\]=2.2.11/);
    assert.match(url, /filter\[preReleaseVersion.platform\]=MAC_OS/);
    return { data: ++polls === 1 ? [] : [BUILD] };
  });
  await attachBuild(api, "app", "MAC_OS", "2.2.11", "500", DRAFT, { delay: async () => {} });
  assert.equal(polls, 2);
  assert.deepEqual(patches, [["/v1/appStoreVersions/draft/relationships/build", { data: { type: "builds", id: "build" } }]]);
});

test("a build that turns valid on the last processing read uses the whole selection count", async () => {
  let calls = 0;
  let polls = 0;
  const api = reader(async (method, url) => {
    calls++;
    if (method === "PATCH") return null;
    if (url.endsWith("/build")) return { data: BUILD };
    return { data: [{ id: "build", attributes: { processingState: ++polls === PROCESSING_ATTEMPTS ? "VALID" : "PROCESSING" } }] };
  });
  await attachBuild(api, "app", "IOS", "2.2.11", "500", DRAFT, { delay: async () => {} });
  assert.equal(calls, ATTACH_BUILD_REQUESTS);
});

const spec = (specId, w, h) => ({ specId, dimensions: { minWidth: w, maxWidth: w, minHeight: h, maxHeight: h } });
const refData = {
  data: [
    {
      attributes: {
        placementProfileGroups: [
          { placementProfileGroupId: "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", platform: "IPHONE_APP_STORE", displayClassId: "IPHONE_DYNAMIC_ISLAND_LARGE_DISPLAY" },
          { placementProfileGroupId: "IMESSAGE_IPHONE_DUO_PROFILE", platform: "IMESSAGE_APP_STORE", displayClassId: "IPHONE_DUO" },
          { placementProfileGroupId: "IPHONE_DUO_PROFILE", platform: "IPHONE_APP_STORE", displayClassId: "IPHONE_DUO" },
          { placementProfileGroupId: "MAC_PROFILE", platform: "MAC_APP_STORE", displayClassId: "DEFAULT" },
        ],
        placementTypes: [
          {
            placementTypeId: "APP_SCREENSHOT",
            specMappings: [
              { placementGroupId: "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", specs: ["phone"] },
              { placementGroupId: "IPHONE_DUO_PROFILE", specs: ["outer", "inner"] },
            ],
          },
        ],
        imageSpecs: [spec("phone", 1320, 2868), spec("outer", 1398, 2034), spec("inner", 2007, 2853)],
        features: [
          {
            featureId: "APP_STORE_VERSIONS",
            placementPolicies: [{ placementType: "APP_SCREENSHOT", groupLimits: [{ groupIds: ["IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", "IPHONE_DUO_PROFILE"], maxCount: 10 }] }],
          },
        ],
      },
    },
  ],
};
test("each device's placement group, sizes and limit come from the reference data", () => {
  assert.deepEqual(placementGroup(refData, "iphone"), { group: "IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE", sizes: ["1320x2868"], maxCount: 10 });
  assert.deepEqual(placementGroup(refData, "duo"), { group: "IPHONE_DUO_PROFILE", sizes: ["1398x2034", "2007x2853"], maxCount: 10 });
});
test("a group takes its sizes in either orientation, and no other size", () => {
  assert.equal(acceptsSize(["1398x2034", "2007x2853"], "2853x2007"), true);
  assert.equal(acceptsSize(["1398x2034", "2007x2853"], "2007x2853"), true);
  assert.equal(acceptsSize(["1398x2034", "2007x2853"], "2064x2752"), false);
});
test("a device with no placement group or no screenshot slot stops the upload", () => {
  assert.throws(() => placementGroup(refData, "tv"), /no TV_APP_STORE placement group/);
  assert.throws(() => placementGroup(refData, "mac"), /MAC_PROFILE takes no screenshots/);
});
test("devices marked upload false and devices of other platforms are not uploaded", () => {
  const config = { devices: { iphone: {}, mac: {}, ipad: { upload: false }, duo: { upload: true } } };
  assert.deepEqual(uploadedDevices(config), ["iphone", "mac", "duo"]);
  assert.deepEqual(uploadedDevices(config, ["MAC_OS"]), ["mac"]);
});
test("reference data that is missing or has lost a section stops with a named reason", () => {
  for (const empty of [null, {}, { data: [] }, { data: [{}] }]) {
    assert.throws(() => placementGroup(empty, "iphone"), /App Store Connect sent no asset library reference data/);
  }
  const attributes = refData.data[0].attributes;
  const without = (key) => ({ data: [{ attributes: { ...attributes, [key]: undefined } }] });
  assert.throws(() => placementGroup(without("placementProfileGroups"), "iphone"), /no IPHONE_APP_STORE placement group/);
  assert.throws(() => placementGroup(without("placementTypes"), "iphone"), /takes no screenshots/);
  assert.throws(() => placementGroup(without("features"), "iphone"), /no screenshot limit for IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE/);
  assert.deepEqual(placementGroup(without("imageSpecs"), "iphone").sizes, []);
});
test("the app is looked up by bundle id, and an account without it stops with the bundle id named", async () => {
  const urls = [];
  const api = (data) =>
    reader(async (method, url) => {
      urls.push(url);
      return { data };
    });
  assert.deepEqual(await appRecord(api([{ id: "app", attributes: {} }]), "dev.example.app"), { id: "app", attributes: {} });
  assert.equal(urls[0], "/v1/apps?filter[bundleId]=dev.example.app");
  await assert.rejects(appRecord(api([]), "dev.example.app"), { message: "No app with bundle id dev.example.app on this account" });
});
test("a selection App Store Connect reads back as nothing stops the run", async () => {
  for (const readBack of [null, { ...BUILD, id: "another" }]) {
    const api = reader(async (method, url) => {
      if (method === "PATCH") return null;
      return { data: url.endsWith("/build") ? readBack : [BUILD] };
    });
    await assert.rejects(attachBuild(api, "app", "IOS", "2.2.11", "500", DRAFT, { delay: async () => {} }), /IOS: App Store Connect did not keep build 500 on 2.2.11/);
  }
});
