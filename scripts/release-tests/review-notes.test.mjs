import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { reader } from "../appstore/asc.mjs";
import { readReviewNotes } from "../appstore/listing.mjs";
import { REVIEW_NOTES_REQUESTS, fillReviewNotes, syncReviewNotes } from "../appstore/review.mjs";

const TEMPLATE = "Username:\n{demoAccountName}\nPassword:\n{demoAccountPassword}\n\nHi team.";
const FILLED = "Username:\nreviewer\nPassword:\nsecret\n\nHi team.";

function fakeApi(detail) {
  const calls = [];
  const api = reader(async (method, url, body) => {
    calls.push(method === "GET" ? [method, url] : [method, url, body]);
    if (method !== "GET") return null;
    if (detail instanceof Error) throw detail;
    return { data: detail };
  });
  return { ...api, calls };
}

const detail = (notes, extra = {}) => ({ id: "rd1", attributes: { demoAccountName: "reviewer", demoAccountPassword: "secret", contactEmail: "a@b.c", notes, ...extra } });

function listingRoot(t, listing) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-listing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "applestore"));
  fs.writeFileSync(path.join(root, "applestore", "listing.json"), JSON.stringify(listing));
  return root;
}

test("the review notes are the listing's lines joined with newlines", (t) => {
  assert.equal(readReviewNotes(listingRoot(t, { reviewNotes: ["Hi team.", "", "Thank you."], locales: {} })), "Hi team.\n\nThank you.");
});

test("a listing with no review notes, or an empty list, reads as null", (t) => {
  assert.equal(readReviewNotes(listingRoot(t, { locales: {} })), null);
  assert.equal(readReviewNotes(listingRoot(t, { reviewNotes: [], locales: {} })), null);
});

test("the sign-in placeholders are filled from the review detail's fields", () => {
  assert.equal(fillReviewNotes(TEMPLATE, { demoAccountName: "reviewer", demoAccountPassword: "secret" }), FILLED);
});

test("an empty sign-in field on the store stops the fill and names the field", () => {
  assert.throws(() => fillReviewNotes(TEMPLATE, { demoAccountName: "reviewer", demoAccountPassword: "" }), /demoAccountPassword is empty/);
});

test("notes that differ from the store are sent as the notes field alone", async () => {
  const api = fakeApi(detail("old text"));
  const result = await syncReviewNotes(api, "IOS", "v1", TEMPLATE);
  assert.deepEqual(result, { changed: true, reason: `IOS review notes ${FILLED.length}` });
  assert.deepEqual(api.calls, [
    ["GET", "/v1/appStoreVersions/v1/appStoreReviewDetail"],
    ["PATCH", "/v1/appStoreReviewDetails/rd1", { data: { type: "appStoreReviewDetails", id: "rd1", attributes: { notes: FILLED } } }],
  ]);
  assert.equal(api.calls.length, REVIEW_NOTES_REQUESTS);
});

test("notes that already match the store send nothing", async () => {
  const api = fakeApi(detail(FILLED));
  assert.deepEqual(await syncReviewNotes(api, "TV_OS", "v1", TEMPLATE), { changed: false, reason: "TV_OS review notes unchanged" });
  assert.deepEqual(api.calls, [["GET", "/v1/appStoreVersions/v1/appStoreReviewDetail"]]);
});

test("a dry run reports the change and sends nothing", async () => {
  const api = fakeApi(detail("old text"));
  const result = await syncReviewNotes(api, "MAC_OS", "v1", TEMPLATE, { dry: true });
  assert.equal(result.changed, true);
  assert.deepEqual(api.calls, [["GET", "/v1/appStoreVersions/v1/appStoreReviewDetail"]]);
});

test("a version with no review detail stops with the platform named", async () => {
  await assert.rejects(syncReviewNotes(fakeApi(null), "MAC_OS", "v1", TEMPLATE), /MAC_OS: this version has no App Review details/);
  await assert.rejects(syncReviewNotes(fakeApi(new Error("GET /x -> HTTP 404: not found")), "MAC_OS", "v1", TEMPLATE), /MAC_OS: this version has no App Review details/);
});

test("an empty sign-in field on the store stops the platform and sends nothing", async () => {
  const api = fakeApi(detail("old text", { demoAccountName: null }));
  await assert.rejects(syncReviewNotes(api, "IOS", "v1", TEMPLATE), /IOS: the App Review sign-in field demoAccountName is empty/);
  assert.equal(api.calls.length, 1);
});

test("another request failure is passed on as it is", async () => {
  await assert.rejects(syncReviewNotes(fakeApi(new Error("GET /x -> HTTP 500: boom")), "IOS", "v1", TEMPLATE), /HTTP 500: boom/);
});
