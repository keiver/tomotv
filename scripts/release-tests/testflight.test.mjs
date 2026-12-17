import assert from "node:assert/strict";
import { test } from "node:test";
import { reader } from "../appstore/asc.mjs";
import { PROCESSING_ATTEMPTS } from "../appstore/platforms.mjs";
import { SUBMIT_REQUESTS, WHAT_TO_TEST_REQUESTS, setWhatToTest, submitForExternalTesting } from "../appstore/testflight.mjs";

const noDelay = { delay: async () => {} };

function fakeApi({ inReview = [], refuse = null, submission = null, inGroup = [] } = {}) {
  const gets = [];
  const posts = [];
  const api = reader(async (method, url, body) => {
    if (method === "POST") {
      if (refuse && url === "/v1/betaAppReviewSubmissions") throw new Error(refuse);
      posts.push([url, body]);
      return null;
    }
    gets.push(url);
    if (url.endsWith("/betaAppReviewSubmission")) return { data: submission };
    if (url.includes("betaReviewState")) return { data: inReview };
    if (url.includes("filter[betaGroups]")) return { data: inGroup };
    return { data: [{ id: "b51", attributes: { version: "51", processingState: "VALID" } }] };
  });
  return { ...api, gets, posts };
}

const SUBMITTED = { id: "s51", attributes: { betaReviewState: "WAITING_FOR_REVIEW" } };

test("a build already submitted but not in the external group is added to it, and not submitted again", async () => {
  const api = fakeApi({ submission: SUBMITTED, inReview: [{ id: "b51", attributes: { version: "51" } }] });
  const result = await submitForExternalTesting(api, "app", "IOS", "2.2.15", "51", "group", noDelay);
  assert.deepEqual(result, { submitted: true, reason: "IOS 2.2.15: build 51 already submitted for beta review, added to the external group" });
  assert.deepEqual(api.posts, [["/v1/betaGroups/group/relationships/builds", { data: [{ type: "builds", id: "b51" }] }]]);
  assert.equal(api.gets.at(-2), "/v1/builds/b51/betaAppReviewSubmission");
  const membership = api.gets.at(-1);
  assert.match(membership, /filter\[betaGroups\]=group/);
  assert.match(membership, /filter\[version\]=51/);
  assert.match(membership, /filter\[preReleaseVersion.version\]=2.2.15/);
  assert.match(membership, /filter\[preReleaseVersion.platform\]=IOS/);
});

test("a build already submitted and in the external group sends nothing", async () => {
  const api = fakeApi({ submission: SUBMITTED, inGroup: [{ id: "b51", attributes: { version: "51" } }] });
  const result = await submitForExternalTesting(api, "app", "TV_OS", "2.2.15", "51", "group", noDelay);
  assert.deepEqual(result, { submitted: true, reason: "TV_OS 2.2.15: build 51 already submitted for beta review and in the external group" });
  assert.deepEqual(api.posts, []);
});

test("a submission read answered with a record that has no attributes stops before anything is sent", async () => {
  const api = fakeApi({ submission: { id: "s51" } });
  await assert.rejects(submitForExternalTesting(api, "app", "IOS", "2.2.15", "51", "group", noDelay), /betaAppReviewSubmission -> App Store Connect answered without a record or null in data/);
  assert.deepEqual(api.posts, []);
});

test("a free review slot submits the build, then adds it to the external group", async () => {
  const api = fakeApi();
  const result = await submitForExternalTesting(api, "app", "IOS", "2.2.15", "51", "group", noDelay);
  assert.equal(result.submitted, true);
  assert.deepEqual(api.posts, [
    ["/v1/betaAppReviewSubmissions", { data: { type: "betaAppReviewSubmissions", relationships: { build: { data: { type: "builds", id: "b51" } } } } }],
    ["/v1/betaGroups/group/relationships/builds", { data: [{ type: "builds", id: "b51" }] }],
  ]);
});

test("a build of the same version in review means nothing is submitted", async () => {
  const api = fakeApi({ inReview: [{ id: "b50", attributes: { version: "50" } }] });
  const result = await submitForExternalTesting(api, "app", "TV_OS", "2.2.15", "51", "group", noDelay);
  assert.deepEqual(result, { submitted: false, reason: "TV_OS 2.2.15: build 50 in review, 51 not submitted" });
  assert.deepEqual(api.posts, []);
});

test("the review slot is looked up for the build's own version and platform", async () => {
  const api = fakeApi();
  await submitForExternalTesting(api, "app", "MAC_OS", "2.2.15", "51", "group", noDelay);
  const query = api.gets.find((url) => url.includes("betaReviewState"));
  assert.match(query, /filter\[betaAppReviewSubmission.betaReviewState\]=WAITING_FOR_REVIEW,IN_REVIEW/);
  assert.match(query, /filter\[expired\]=false/);
  assert.match(query, /filter\[preReleaseVersion.version\]=2.2.15/);
  assert.match(query, /filter\[preReleaseVersion.platform\]=MAC_OS/);
});

test("a submission Apple refuses is reported and the build is not added to the group", async () => {
  const api = fakeApi({ refuse: "POST /v1/betaAppReviewSubmissions -> HTTP 409: too many builds" });
  const result = await submitForExternalTesting(api, "app", "IOS", "2.2.15", "51", "group", noDelay);
  assert.equal(result.submitted, false);
  assert.match(result.reason, /IOS 2.2.15: build 51 not submitted, .*HTTP 409: too many builds/);
  assert.deepEqual(api.posts, []);
});

test("a build still processing after every attempt is not submitted", async () => {
  const api = reader(async (method) => {
    assert.equal(method, "GET");
    return { data: [{ id: "b51", attributes: { version: "51", processingState: "PROCESSING" } }] };
  });
  const result = await submitForExternalTesting(api, "app", "IOS", "2.2.15", "51", "group", { attempts: 2, ...noDelay });
  assert.deepEqual(result, { submitted: false, reason: "IOS 2.2.15: build 51 is still processing or missing, not submitted" });
});

function localizationApi(localizations) {
  const calls = [];
  const api = reader(async (method, url, body) => {
    calls.push(method === "GET" ? [method, url] : [method, url, body]);
    if (method !== "GET") return null;
    if (url.includes("betaBuildLocalizations")) return { data: localizations };
    return { data: [{ id: "b51", attributes: { version: "51", processingState: "VALID" } }] };
  });
  return { ...api, calls };
}

test("What to Test is created in English from the What's New when the build has none", async () => {
  const api = localizationApi([]);
  const result = await setWhatToTest(api, "app", "TV_OS", "2.2.15", "51", "- Live channels start faster", noDelay);
  assert.equal(result.set, true);
  assert.deepEqual(api.calls.at(-1), [
    "POST",
    "/v1/betaBuildLocalizations",
    {
      data: {
        type: "betaBuildLocalizations",
        attributes: { locale: "en-US", whatsNew: "- Live channels start faster" },
        relationships: { build: { data: { type: "builds", id: "b51" } } },
      },
    },
  ]);
});

test("an English What to Test the build already has is replaced, and other languages are left alone", async () => {
  const api = localizationApi([
    { id: "de", attributes: { locale: "de-DE" } },
    { id: "en", attributes: { locale: "en-US" } },
  ]);
  await setWhatToTest(api, "app", "IOS", "2.2.15", "51", "- New", noDelay);
  assert.deepEqual(api.calls.at(-1), ["PATCH", "/v1/betaBuildLocalizations/en", { data: { type: "betaBuildLocalizations", id: "en", attributes: { whatsNew: "- New" } } }]);
});

/** A build that turns valid on the last processing read of each wait, counting every request. */
function slowBuildApi() {
  const count = { calls: 0, polls: 0 };
  const api = reader(async (method, url) => {
    count.calls++;
    if (method !== "GET") return null;
    if (url.endsWith("/betaAppReviewSubmission")) return { data: null };
    if (url.includes("betaReviewState") || url.includes("betaBuildLocalizations")) return { data: [] };
    return { data: [{ id: "b51", attributes: { version: "51", processingState: ++count.polls % PROCESSING_ATTEMPTS === 0 ? "VALID" : "PROCESSING" } }] };
  });
  return { ...api, count };
}

test("What to Test on a build that turns valid on the last processing read uses its whole count", async () => {
  const api = slowBuildApi();
  assert.equal((await setWhatToTest(api, "app", "IOS", "2.2.15", "51", "- New", noDelay)).set, true);
  assert.equal(api.count.calls, WHAT_TO_TEST_REQUESTS);
});

test("a submission of a build that turns valid on the last processing read uses its whole count", async () => {
  const api = slowBuildApi();
  assert.equal((await submitForExternalTesting(api, "app", "IOS", "2.2.15", "51", "group", noDelay)).submitted, true);
  assert.equal(api.count.calls, SUBMIT_REQUESTS);
});

test("a version with no English What's New sets nothing", async () => {
  const api = localizationApi([]);
  const result = await setWhatToTest(api, "app", "IOS", "2.2.15", "51", null, noDelay);
  assert.deepEqual(result, { set: false, reason: "IOS 2.2.15: no English What's New, What to Test left as it is" });
  assert.deepEqual(api.calls, []);
});
