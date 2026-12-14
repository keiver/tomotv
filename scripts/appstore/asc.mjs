/**
 * App Store Connect REST client: the same key pair `npm run archive` already
 * authenticates with, signed here rather than handed to altool.
 *
 * Credentials come from .env.archive (ASC_KEY_ID, ASC_ISSUER_ID and the
 * directory holding AuthKey_<id>.p8). Nothing is written to disk and the token
 * lives 20 minutes, which is the ceiling Apple accepts.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BASE = "https://api.appstoreconnect.apple.com";

export function ascEnv(root) {
  const file = path.join(root, ".env.archive");
  if (!fs.existsSync(file)) throw new Error(`Missing ${file} (ASC_KEY_ID, ASC_ISSUER_ID, API_PRIVATE_KEYS_DIR)`);
  const env = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  const missing = ["ASC_KEY_ID", "ASC_ISSUER_ID", "API_PRIVATE_KEYS_DIR"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`${file} is missing ${missing.join(", ")}`);
  const keyPath = path.join(env.API_PRIVATE_KEYS_DIR, `AuthKey_${env.ASC_KEY_ID}.p8`);
  if (!fs.existsSync(keyPath)) throw new Error(`No private key at ${keyPath}`);
  return { ...env, keyPath };
}

/** Apple rejects any token living past 20 minutes (probed: 20 -> 200, 21 -> 401). */
const TOKEN_LIFE_S = 20 * 60;

/** ES256, the only algorithm App Store Connect accepts. */
export function token(env) {
  const header = { alg: "ES256", kid: env.ASC_KEY_ID, typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: env.ASC_ISSUER_ID, iat: now, exp: now + TOKEN_LIFE_S, aud: "appstoreconnect-v1" };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const signing = `${b64(header)}.${b64(payload)}`;
  const der = crypto.sign("sha256", Buffer.from(signing), {
    key: fs.readFileSync(env.keyPath, "utf8"),
    dsaEncoding: "ieee-p1363",
  });
  return `${signing}.${der.toString("base64url")}`;
}

const RETRIES = 3;

/**
 * Retries a network drop, a 429 or a 5xx after 5, 10 and 20 seconds, and a 401 after 5, 10 and 15.
 * A POST is retried only after a 401 or a 429.
 */
async function fetchWithRetry(url, makeInit, onRefused) {
  let afterDrop = false;
  for (let attempt = 0; ; attempt++) {
    const init = makeInit();
    let res;
    let error;
    try {
      res = await fetch(url, init);
    } catch (e) {
      error = e;
    }
    const refused = res?.status === 401;
    const turnedAway = refused || res?.status === 429;
    const retryable = error || turnedAway || res.status >= 500;
    const reason = error ? (error.cause?.code ?? error.message) : `HTTP ${res.status}`;
    if (!retryable || (init.method === "POST" && !turnedAway) || attempt === RETRIES) {
      if (error) throw new Error(`${init.method} ${new URL(url).pathname} -> no answer: ${reason}`);
      return { res, afterDrop };
    }
    if (!turnedAway) afterDrop = true;
    if (refused) onRefused?.();
    const delay = refused ? 5000 * (attempt + 1) : 5000 * 2 ** attempt;
    console.error(`  ↻ ${init.method} ${new URL(url).pathname}: ${reason}, retry ${attempt + 1}/${RETRIES} in ${delay / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/** Reads that check the shape of the answer, plus the plain verbs. */
export function reader(call) {
  const hasId = (item) => typeof item?.id === "string" && item.id !== "";
  const isRecord = (item) => hasId(item) && typeof item.attributes === "object" && item.attributes !== null;
  async function checked(method, endpoint, body, ok, want) {
    const answer = await call(method, endpoint, body);
    if (!ok(answer?.data)) throw new Error(`${method} ${endpoint} -> App Store Connect answered without ${want} in data`);
    return answer;
  }
  return {
    list: (endpoint) => checked("GET", endpoint, undefined, (data) => Array.isArray(data) && data.every(isRecord), "a list of records"),
    record: (endpoint) => checked("GET", endpoint, undefined, isRecord, "a record"),
    recordOrNone: async (endpoint) => (await checked("GET", endpoint, undefined, (data) => data === null || isRecord(data), "a record or null")).data,
    /** The id of a record that has no attributes. */
    id: async (endpoint) => (await checked("GET", endpoint, undefined, hasId, "a record id")).data.id,
    create: (endpoint, body) => checked("POST", endpoint, body, isRecord, "the record it created"),
    get: (endpoint) => call("GET", endpoint),
    post: (endpoint, body) => call("POST", endpoint, body),
    patch: (endpoint, body) => call("PATCH", endpoint, body),
    delete: (endpoint) => call("DELETE", endpoint),
  };
}

export function client(env) {
  // Every attempt asks for the bearer, so a retry after a slow upload never carries a stale one.
  let jwt;
  let jwtExpires = 0;
  let requestsLeft;
  let calls = 0;
  let sent = 0;
  let plan;
  function checkQuota(needed, what) {
    if (requestsLeft < needed) {
      throw new Error(`${what} can need ${needed} requests and the key has ${requestsLeft} left this hour. App Store Connect counts the last 60 minutes; run it again later.`);
    }
  }
  function bearer() {
    if (Date.now() > jwtExpires - 3 * 60 * 1000) {
      jwt = token(env);
      jwtExpires = Date.now() + TOKEN_LIFE_S * 1000;
    }
    return jwt;
  }
  async function call(method, endpoint, body, extraHeaders) {
    const url = endpoint.startsWith("http") ? endpoint : `${BASE}${endpoint}`;
    if (plan) checkQuota(Math.max(1, plan.needed - (calls - plan.start)), plan.what);
    calls++;
    const { res, afterDrop } = await fetchWithRetry(
      url,
      () => {
        sent++;
        if (requestsLeft !== undefined) requestsLeft = Math.max(0, requestsLeft - 1);
        return {
          method,
          headers: {
            Authorization: `Bearer ${bearer()}`,
            ...(body && !(body instanceof Buffer) ? { "Content-Type": "application/json" } : {}),
            ...extraHeaders,
          },
          body: body instanceof Buffer ? body : body ? JSON.stringify(body) : undefined,
        };
      },
      () => {
        jwtExpires = 0;
      },
    );
    const left = res.headers.get("x-rate-limit")?.match(/user-hour-rem:(\d+)/);
    if (left) requestsLeft = Number(left[1]);
    // A repeated DELETE that finds nothing is done.
    if (method === "DELETE" && afterDrop && res.status === 404) return null;
    if (res.status === 204 || res.headers.get("content-length") === "0") {
      if (!res.ok) throw new Error(`${method} ${endpoint} -> HTTP ${res.status}`);
      return null;
    }
    const text = await res.text();
    if (!res.ok) {
      // Apple's errors carry the reason in detail; surfacing the status alone
      // turns a wrong display type into "HTTP 409" and a long afternoon.
      let detail = text;
      try {
        detail =
          JSON.parse(text)
            .errors?.map((e) => `${e.title}: ${e.detail}`)
            .join("; ") ?? text;
      } catch {
        /* not JSON */
      }
      throw new Error(`${method} ${endpoint} -> HTTP ${res.status}: ${detail}`);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${method} ${endpoint} -> HTTP ${res.status}: the answer is not JSON`);
    }
  }
  return {
    ...reader(call),
    requireRequests(needed, what) {
      if (requestsLeft === undefined && needed) console.error(`  ${what} can need ${needed} requests; App Store Connect did not say how many the key has left this hour, so that is not checked.`);
      checkQuota(needed, what);
      plan = { start: calls, needed, what };
    },
    usage() {
      const estimate = plan ? `, ${calls - plan.start} of ${plan.needed} estimated after discovery` : "";
      return `  App Store Connect: ${calls} requests${estimate}, ${sent - calls} retried, ${requestsLeft ?? "unknown"} left this hour.`;
    },
    /** One upload operation of a reserved asset, verbatim from Apple's plan. */
    async put(operation, slice) {
      if (typeof operation?.url !== "string" || typeof operation.method !== "string") throw new Error("upload part -> App Store Connect gave an upload operation without a url and a method");
      const headers = Object.fromEntries((operation.requestHeaders ?? []).map((h) => [h.name, h.value]));
      const { res } = await fetchWithRetry(operation.url, () => ({ method: operation.method, headers, body: slice }));
      if (!res.ok) throw new Error(`upload part -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    },
  };
}
