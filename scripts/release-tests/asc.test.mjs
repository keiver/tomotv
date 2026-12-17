import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { client } from "../appstore/asc.mjs";

const REFUSED = JSON.stringify({
  errors: [{ status: "401", code: "NOT_AUTHORIZED", title: "Authentication credentials are missing or invalid.", detail: "Provide a properly configured and signed bearer token." }],
});

/** A client on a throwaway key whose clock moves only by its own waits; `answers` are the replies in order, an Error being a dropped connection, the last one repeating. */
function rig(t, answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-asc-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, "AuthKey_TEST.p8");
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));

  let now = 1_800_000_000_000;
  const start = now / 1000;
  const waits = [];
  const requests = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    waits.push(ms);
    now += ms;
    fn();
  });
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const payload = init.headers.Authorization?.split(".")[1];
    requests.push({ method: init.method, signedAt: payload && JSON.parse(Buffer.from(payload, "base64url")).iat });
    const answer = answers[Math.min(requests.length, answers.length) - 1];
    if (answer instanceof Error) throw answer;
    const [status, body, headers] = answer;
    return new Response(body, { status, headers });
  });
  return { api: client({ ASC_KEY_ID: "TEST", ASC_ISSUER_ID: "issuer", keyPath }), waits, requests, start };
}

test("a 401 is sent again after 5, 10 and 15 seconds, each time with a newly signed token", async (t) => {
  const { api, waits, requests, start } = rig(t, [
    [401, REFUSED],
    [401, REFUSED],
    [401, REFUSED],
    [200, '{"data":"ok"}'],
  ]);
  assert.deepEqual(await api.delete("/v1/appAssetLibraryPlacements/p"), { data: "ok" });
  assert.deepEqual(waits, [5000, 10000, 15000]);
  assert.deepEqual(
    requests.map((r) => r.signedAt),
    [start, start + 5, start + 15, start + 30],
  );
});

test("a 401 that outlasts the three retries fails with Apple's own message", async (t) => {
  const { api, waits, requests } = rig(t, [[401, REFUSED]]);
  await assert.rejects(api.get("/v1/apps"), /GET \/v1\/apps -> HTTP 401: Authentication credentials are missing or invalid\./);
  assert.equal(requests.length, 4);
  assert.deepEqual(waits, [5000, 10000, 15000]);
});

test("a POST refused with a 401 is sent again", async (t) => {
  const { api, requests } = rig(t, [
    [401, REFUSED],
    [201, '{"data":{"id":"new"}}'],
  ]);
  assert.deepEqual(await api.post("/v1/appAssetLibraryPlacements", { data: {} }), { data: { id: "new" } });
  assert.deepEqual(
    requests.map((r) => r.method),
    ["POST", "POST"],
  );
});

test("a POST answered with a 500 is not sent again", async (t) => {
  const { api, waits, requests } = rig(t, [[500, "{}"]]);
  await assert.rejects(api.post("/v1/appAssetLibraryPlacements", { data: {} }), /HTTP 500/);
  assert.equal(requests.length, 1);
  assert.deepEqual(waits, []);
});

test("a POST answered with a 429 is sent again", async (t) => {
  const { api, waits, requests } = rig(t, [
    [429, ""],
    [201, '{"data":{"id":"new"}}'],
  ]);
  assert.deepEqual(await api.post("/v1/appAssetLibraryPlacements", { data: {} }), { data: { id: "new" } });
  assert.equal(requests.length, 2);
  assert.deepEqual(waits, [5000]);
});

const PART = { url: "https://upload.example/part", method: "PUT", requestHeaders: [{ name: "Content-Type", value: "image/png" }] };

test("an upload part refused with a 401 is sent again", async (t) => {
  const { api, waits, requests } = rig(t, [
    [401, ""],
    [200, ""],
  ]);
  await api.put(PART, Buffer.alloc(4));
  assert.equal(requests.length, 2);
  assert.deepEqual(waits, [5000]);
});

test("an upload part refused with a 401 four times fails with its status after 5, 10 and 15 seconds", async (t) => {
  const { api, waits, requests } = rig(t, [[401, ""]]);
  await assert.rejects(api.put(PART, Buffer.alloc(4)), /upload part -> HTTP 401/);
  assert.equal(requests.length, 4);
  assert.deepEqual(waits, [5000, 10000, 15000]);
});

test("a job that can need more requests than the latest rate limit header leaves is refused, with both numbers, and one asked before any header only warns", async (t) => {
  const { api } = rig(t, [
    [200, "{}", { "X-Rate-Limit": "user-hour-lim:3600;user-hour-rem:2473;" }],
    [200, "{}", { "X-Rate-Limit": "user-hour-lim:3600;user-hour-rem:60;" }],
    [200, "{}"],
  ]);
  api.requireRequests(5000, "The upload");
  assert.deepEqual(console.error.mock.calls.at(-1).arguments, ["  The upload can need 5000 requests; App Store Connect did not say how many the key has left this hour, so that is not checked."]);
  await api.get("/v1/apps");
  api.requireRequests(2473, "The upload");
  assert.throws(() => api.requireRequests(2474, "The upload"), /The upload can need 2474 requests and the key has 2473 left this hour/);
  await api.get("/v1/apps");
  api.requireRequests(60, "The upload");
  assert.throws(() => api.requireRequests(61, "The upload"), /the key has 60 left/);
  await api.get("/v1/apps");
  assert.throws(() => api.requireRequests(60, "The upload"), /the key has 59 left/);
});

test("a quota drop during discovery of a group stops the next delete", async (t) => {
  const { api, requests } = rig(t, [
    [200, "{}", { "X-Rate-Limit": "user-hour-rem:10;" }],
    [200, "{}", { "X-Rate-Limit": "user-hour-rem:5;" }],
  ]);
  await api.get("/v1/apps");
  api.requireRequests(10, "The upload");
  await api.get("/v1/placements");
  await assert.rejects(api.delete("/v1/placements/p"), /can need 9 requests and the key has 5 left/);
  assert.equal(requests.length, 2);
});

test("usage counts discovery, estimated work and retries separately", async (t) => {
  const { api } = rig(t, [
    [200, "{}", { "X-Rate-Limit": "user-hour-lim:3600;user-hour-rem:900;" }],
    [429, ""],
    [200, "{}", { "X-Rate-Limit": "user-hour-lim:3600;user-hour-rem:897;" }],
    [200, "{}", { "X-Rate-Limit": "user-hour-lim:3600;user-hour-rem:896;" }],
  ]);
  await api.get("/v1/apps");
  api.requireRequests(2, "The upload");
  await api.get("/v1/apps");
  assert.equal(api.usage(), "  App Store Connect: 2 requests, 1 of 2 estimated after discovery, 1 retried, 897 left this hour.");
  await api.get("/v1/apps");
  await api.get("/v1/apps");
  assert.equal(api.usage(), "  App Store Connect: 4 requests, 3 of 2 estimated after discovery, 1 retried, 896 left this hour.");
});

test("a 429 is sent again after 5, 10 and 20 seconds on the token it already had", async (t) => {
  const { api, waits, requests, start } = rig(t, [
    [429, ""],
    [429, ""],
    [429, ""],
    [200, '{"data":"ok"}'],
  ]);
  assert.deepEqual(await api.get("/v1/apps"), { data: "ok" });
  assert.deepEqual(waits, [5000, 10000, 20000]);
  assert.deepEqual(
    requests.map((r) => r.signedAt),
    [start, start, start, start],
  );
});

const NOT_FOUND = JSON.stringify({ errors: [{ status: "404", code: "NOT_FOUND", title: "The specified resource does not exist", detail: "There is no resource with that id" }] });
const record = (id) => ({ type: "things", id, attributes: {} });

test("a list read passes a list of records through and refuses any other answer, naming the request", async (t) => {
  const answers = [{ data: [record("a")], links: { next: "page2" } }, { data: [] }, {}, { data: null }, { data: record("a") }, { data: [{ id: "a" }] }, { data: [null] }];
  const { api } = rig(
    t,
    answers.map((answer) => [200, JSON.stringify(answer)]),
  );
  assert.deepEqual(await api.list("/v1/things"), answers[0]);
  assert.deepEqual(await api.list("/v1/things"), answers[1]);
  for (let i = 2; i < answers.length; i++) {
    await assert.rejects(api.list("/v1/things?limit=1"), { message: "GET /v1/things?limit=1 -> App Store Connect answered without a list of records in data" });
  }
});

test("a list read answered with no body is refused", async (t) => {
  const { api } = rig(t, [[200, ""]]);
  await assert.rejects(api.list("/v1/things"), /GET \/v1\/things -> App Store Connect answered without a list of records in data/);
});

test("a record read passes one record through and refuses a list, a record without attributes or no data", async (t) => {
  const answers = [{ data: record("a") }, { data: [record("a")] }, { data: { id: "a" } }, { data: { id: "", attributes: {} } }, { data: null }];
  const { api } = rig(
    t,
    answers.map((answer) => [200, JSON.stringify(answer)]),
  );
  assert.deepEqual(await api.record("/v1/things/a"), answers[0]);
  for (let i = 1; i < answers.length; i++) {
    await assert.rejects(api.record("/v1/things/a"), { message: "GET /v1/things/a -> App Store Connect answered without a record in data" });
  }
});

test("a read of a record that may be absent returns the record or null, and refuses a record without an id or attributes", async (t) => {
  const answers = [{ data: record("a") }, { data: null }, { data: { attributes: {} } }, { data: { id: "a" } }, {}];
  const { api } = rig(
    t,
    answers.map((answer) => [200, JSON.stringify(answer)]),
  );
  assert.deepEqual(await api.recordOrNone("/v1/things/a/detail"), record("a"));
  assert.equal(await api.recordOrNone("/v1/things/a/detail"), null);
  for (let i = 2; i < answers.length; i++) {
    await assert.rejects(api.recordOrNone("/v1/things/a/detail"), { message: "GET /v1/things/a/detail -> App Store Connect answered without a record or null in data" });
  }
});

test("an id read returns the id of a record that carries no attributes and refuses an answer without one", async (t) => {
  const { api } = rig(t, [
    [200, JSON.stringify({ data: { type: "appAssetLibraries", id: "lib" } })],
    [200, JSON.stringify({ data: { type: "appAssetLibraries" } })],
    [200, JSON.stringify({ data: null })],
  ]);
  assert.equal(await api.id("/v1/apps/app/assetLibrary"), "lib");
  await assert.rejects(api.id("/v1/apps/app/assetLibrary"), { message: "GET /v1/apps/app/assetLibrary -> App Store Connect answered without a record id in data" });
  await assert.rejects(api.id("/v1/apps/app/assetLibrary"), /without a record id in data/);
});

test("a create returns the record Apple made and refuses a 201 without one", async (t) => {
  const { api, requests } = rig(t, [
    [201, JSON.stringify({ data: record("new") })],
    [201, ""],
    [201, JSON.stringify({ data: { id: "new" } })],
  ]);
  assert.deepEqual(await api.create("/v1/things", { data: {} }), { data: record("new") });
  await assert.rejects(api.create("/v1/things", { data: {} }), { message: "POST /v1/things -> App Store Connect answered without the record it created in data" });
  await assert.rejects(api.create("/v1/things", { data: {} }), /without the record it created in data/);
  assert.deepEqual(
    requests.map((r) => r.method),
    ["POST", "POST", "POST"],
  );
});

test("a 200 answer that is not JSON fails with the request named", async (t) => {
  const { api } = rig(t, [[200, "<html>gateway</html>"]]);
  await assert.rejects(api.get("/v1/apps"), { message: "GET /v1/apps -> HTTP 200: the answer is not JSON" });
});

test("a delete sent again after a dropped connection that then finds nothing counts as done", async (t) => {
  const { api, requests } = rig(t, [new TypeError("fetch failed"), [404, NOT_FOUND]]);
  assert.equal(await api.delete("/v1/appAssetLibraryPlacements/p"), null);
  assert.equal(requests.length, 2);
});

test("a delete that finds nothing on its first try fails", async (t) => {
  const { api } = rig(t, [[404, NOT_FOUND]]);
  await assert.rejects(api.delete("/v1/appAssetLibraryPlacements/p"), /DELETE \/v1\/appAssetLibraryPlacements\/p -> HTTP 404: The specified resource does not exist/);
});

test("a delete sent again after a 500 that then finds nothing counts as done", async (t) => {
  const { api } = rig(t, [
    [500, "{}"],
    [404, NOT_FOUND],
  ]);
  assert.equal(await api.delete("/v1/appAssetLibraryPlacements/p"), null);
});

test("a delete sent again after a 401 that then finds nothing fails", async (t) => {
  const { api } = rig(t, [
    [401, REFUSED],
    [404, NOT_FOUND],
  ]);
  await assert.rejects(api.delete("/v1/appAssetLibraryPlacements/p"), /HTTP 404/);
});

test("a read sent again after a dropped connection that then finds nothing fails", async (t) => {
  const { api } = rig(t, [new TypeError("fetch failed"), [404, NOT_FOUND]]);
  await assert.rejects(api.get("/v1/appAssetLibraryImages/i"), /GET \/v1\/appAssetLibraryImages\/i -> HTTP 404/);
});

test("an upload operation without a url or a method is refused before anything is sent", async (t) => {
  const { api, requests } = rig(t, [[200, ""]]);
  await assert.rejects(api.put({ method: "PUT" }, Buffer.alloc(4)), /upload part -> App Store Connect gave an upload operation without a url and a method/);
  await assert.rejects(api.put({ url: "https://upload.example/part" }, Buffer.alloc(4)), /without a url and a method/);
  await assert.rejects(api.put(undefined, Buffer.alloc(4)), /without a url and a method/);
  assert.equal(requests.length, 0);
});

test("a failed upload part reports the reason the upload host gave", async (t) => {
  const { api } = rig(t, [[403, "<Error><Code>SignatureDoesNotMatch</Code></Error>"]]);
  await assert.rejects(api.put(PART, Buffer.alloc(4)), { message: "upload part -> HTTP 403: <Error><Code>SignatureDoesNotMatch</Code></Error>" });
});

test("a connection that drops on every try fails with the request and the cause in one plain message", async (t) => {
  const drop = new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  const { api, requests } = rig(t, [drop]);
  await assert.rejects(api.get("/v1/apps?limit=1"), (e) => e.constructor === Error && e.message === "GET /v1/apps -> no answer: ECONNRESET");
  assert.equal(requests.length, 4);
  await assert.rejects(api.put(PART, Buffer.alloc(4)), { message: "PUT /part -> no answer: ECONNRESET" });
});
