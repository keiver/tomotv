import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { reader } from "../appstore/asc.mjs";
import { replaceScreenshots, requestsNeeded } from "../appstore/placements.mjs";

function files(t, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-placements-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return names.map((name) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.alloc(10, name));
    return file;
  });
}

/** App Store Connect with two old placements; the second one's image is also placed on another surface. */
function fakeApi({ shownOrder, recover, shared = true, operations = [{ offset: 0, length: 10 }] } = {}) {
  const calls = [];
  let created = 0;
  let placedIds = null;
  const placement = (id, image) => ({ id, attributes: {}, relationships: image && { image: { data: { id: image } } } });
  const api = reader(async (method, url, body) => {
    calls.push(body === undefined ? [method, url] : [method, url, body]);
    if (recover && method === "PATCH") throw new Error("HTTP 409");
    if (method === "PATCH" || method === "DELETE") return null;
    if (method === "GET") {
      if (url.startsWith("/v1/appAssetLibraryImages/new-img-")) return { data: { id: url.split("/").pop(), attributes: recover } };
      if (url.includes("/appStoreVersionLocalizations/loc/placements")) {
        if (!placedIds) return { data: [placement("old-1", "img-1"), placement("old-2", "img-2")] };
        return { data: (shownOrder ?? placedIds).map((id) => placement(id)) };
      }
      if (url.startsWith("/v1/appAssetLibraryImages/img-1/placements")) return { data: [] };
      if (url.startsWith("/v1/appAssetLibraryImages/img-2/placements")) return { data: shared ? [placement("elsewhere")] : [] };
      throw new Error(`unexpected GET ${url}`);
    }
    if (url === "/v1/appAssetLibraryImages") {
      created++;
      return { data: { id: `new-img-${created}`, attributes: { uploadOperations: operations } } };
    }
    if (url === "/v1/appAssetLibraryPlacements") return { data: placement(`p-${body.data.relationships.image.data.id}`) };
    if (url === "/v1/appAssetLibraryPlacementOrderingRequests") {
      placedIds = body.data.relationships.orderedPlacements.data.map((p) => p.id);
      return { data: { id: "order" } };
    }
    throw new Error(`unexpected POST ${url}`);
  });
  return { ...api, calls, put: async (operation, slice) => calls.push(["PUT", slice.length]) };
}

test("replacing a group removes its old placements, then only the images nothing else uses", async (t) => {
  const api = fakeApi();
  await replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "IPHONE_DUO_PROFILE", files: files(t, ["01-library.png"]) });
  const deletes = api.calls.filter((c) => c[0] === "DELETE").map((c) => c[1]);
  assert.deepEqual(deletes, ["/v1/appAssetLibraryPlacements/old-1", "/v1/appAssetLibraryImages/img-1", "/v1/appAssetLibraryPlacements/old-2"]);
  const firstUpload = api.calls.findIndex((c) => c[1] === "/v1/appAssetLibraryImages" && c[0] === "POST");
  assert.ok(api.calls.findLastIndex((c) => c[0] === "DELETE") < firstUpload);
});

test("each file is uploaded to the library, committed without a checksum, placed and ordered as given", async (t) => {
  const api = fakeApi();
  await replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "IPHONE_DUO_PROFILE", files: files(t, ["01-library.png", "02-player.png"]) });
  const reserve = api.calls.find((c) => c[1] === "/v1/appAssetLibraryImages");
  assert.deepEqual(reserve[2].data.attributes, { category: "APP_SCREENSHOTS_AND_PREVIEWS", fileName: "01-library.png", fileSize: 10 });
  assert.equal(reserve[2].data.relationships.assetLibrary.data.id, "lib");
  assert.deepEqual(api.calls.find((c) => c[0] === "PATCH")[2].data.attributes, { uploaded: true });
  const placement = api.calls.find((c) => c[1] === "/v1/appAssetLibraryPlacements")[2].data;
  assert.deepEqual(placement.attributes, { placementType: "APP_SCREENSHOT", placementGroup: "IPHONE_DUO_PROFILE" });
  assert.equal(placement.relationships.appStoreVersionLocalization.data.id, "loc");
  const order = api.calls.find((c) => c[1] === "/v1/appAssetLibraryPlacementOrderingRequests")[2].data;
  assert.equal(order.attributes.placementGroup, "IPHONE_DUO_PROFILE");
  assert.deepEqual(
    order.relationships.orderedPlacements.data.map((p) => p.id),
    ["p-new-img-1", "p-new-img-2"],
  );
});

for (const state of ["UPLOAD_COMPLETE", "PREPARE_FOR_SUBMISSION"]) {
  test(`a full replacement with every commit recovered as ${state} uses the entire estimate`, async (t) => {
    const api = fakeApi({ recover: { state }, shared: false });
    await replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "MAC_PROFILE", files: files(t, ["01-library.png", "02-player.png"]) });
    assert.equal(api.calls.filter((c) => c[0] !== "PUT").length, requestsNeeded({ maxCount: 2, files: 2 }));
  });
}

for (const state of [undefined, "UNKNOWN", "AWAITING_UPLOAD", "FAILED"]) {
  test(`a failed commit with state ${state} never creates a placement`, async (t) => {
    const api = fakeApi({ recover: { state } });
    await assert.rejects(replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "MAC_PROFILE", files: files(t, ["01-library.png"]) }), /commit unconfirmed.*HTTP 409/);
    assert.equal(
      api.calls.some(([method, url]) => method === "POST" && url === "/v1/appAssetLibraryPlacements"),
      false,
    );
  });
}

for (const [name, operations, message] of [
  [
    "a zero-length part",
    [
      { offset: 0, length: 0 },
      { offset: 0, length: 10 },
    ],
    /do not cover/,
  ],
  [
    "a negative-length part",
    [
      { offset: 0, length: 10 },
      { offset: 10, length: -1 },
      { offset: 9, length: 1 },
    ],
    /do not cover/,
  ],
  ["no upload operations", [], /01-library.png: App Store Connect reserved the image without any upload operation/],
  ["upload operations missing", undefined, /without any upload operation/],
  ["upload operations that stop short of the file", [{ offset: 0, length: 6 }], /01-library.png: App Store Connect's upload operations cover 6 of 10 bytes/],
  [
    "upload operations that leave a gap",
    [
      { offset: 0, length: 4 },
      { offset: 6, length: 4 },
    ],
    /do not cover the file in order/,
  ],
  ["an upload operation without an offset", [{ length: 10 }], /do not cover the file in order/],
]) {
  test(`a reservation with ${name} stops before any byte is sent or the image is marked uploaded`, async (t) => {
    const api = fakeApi({ operations: operations ?? null });
    await assert.rejects(replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "MAC_PROFILE", files: files(t, ["01-library.png"]) }), message);
    assert.deepEqual(
      api.calls.filter((c) => c[0] === "PUT" || c[0] === "PATCH"),
      [],
    );
  });
}

test("a file Apple splits into parts is sent whole, each part at its own offset", async (t) => {
  const api = fakeApi({
    operations: [
      { offset: 0, length: 7 },
      { offset: 7, length: 3 },
    ],
  });
  await replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "MAC_PROFILE", files: files(t, ["01-library.png"]) });
  assert.deepEqual(
    api.calls.filter((c) => c[0] === "PUT"),
    [
      ["PUT", 7],
      ["PUT", 3],
    ],
  );
});

test("an order App Store Connect does not show back stops the upload", async (t) => {
  const api = fakeApi({ shownOrder: ["p-new-img-2", "p-new-img-1"] });
  await assert.rejects(
    replaceScreenshots(api, { libraryId: "lib", localizationId: "loc", group: "MAC_PROFILE", files: files(t, ["01-library.png", "02-player.png"]) }),
    /not the 2 uploaded, in order/,
  );
});
