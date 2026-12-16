import { existsSync } from "node:fs";
// Unit tests for worker/src/index.js with a stubbed fetch and a stubbed Analytics Engine binding.
// All data here is synthetic. Run: node tests/worker_test.mjs   (Node 18+; no dependencies)
import { sqliteD1 } from "./helpers/sqlite_d1.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../worker/src/index.js";
import { normUrl, receiptIdFor } from "../worker/src/skips.js";
import { RECEIPTS_META } from "../worker/src/receipts-data.js";
import { VERSION, pickPayment, termsSha256, applyPayment, paymentObject, _resetCache, isoWeek, ipPrefix, saltPeriod, QuotaCounter, takeFree, quotaKey, PAYMENT_POLICY } from "../worker/src/lib.js";
import { paidCheckBlock } from "../worker/src/paidcheck.js";
import { LANDING_EXAMPLES } from "../worker/src/landing.js";
import { verifierCore } from "../worker/src/verify-core.js";

// Offline receipt verifier for the receipt-signature checks below: the in-repo verifier core
// (worker/src/verify-core.js, imported by relative path so it resolves in any checkout). Its verifyReceipt returns
// { status: "valid" | "invalid" | ... }; this adapter maps that to the { valid: boolean } shape these checks read.
// opts.publicKey is the key set to check against: a JWK ({kid, x}), a JWKS-like { keys: [...] } or an array of keys.
async function receiptVerifier() {
  return {
    async verifyReceipt(receipt, opts = {}) {
      const pk = opts && opts.publicKey;
      if (pk == null) return { valid: false, status: "no-key" };
      const keys = Array.isArray(pk) ? pk : Array.isArray(pk.keys) ? pk.keys : [pk];
      const res = await verifierCore([]).verifyReceipt(receipt, { keys });
      return { valid: res.status === "valid", status: res.status, kid: res.kid };
    },
  };
}

const BASE = "https://data.fixture/vc/";
const H = 3600000;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const svc = (id, price, tasks, extra = {}) => ({
  id, name: id.toUpperCase(), endpoint: `https://${id}.fixture/api`, category: "web search", description: "synthetic",
  tasks, advertised_price: { amount_usd: price }, sample_request: { method: "GET" },
  latest: { checked_at: iso(now - H), reachable: true, x402_challenge: true, quoted_price_usd: price, price_matches_listing: true },
  page_url: `${BASE}services/${id}.html`, ...extra,
});
const rc = (ageH, quality, payTo = "0x00000000000000000000000000000000000000aa") => ({
  time: iso(now - ageH * H), tx: "0x" + "ab".repeat(32), basescan_url: "https://basescan.org/tx/0x" + "ab".repeat(32),
  charged_usd: "0.01", delivered: quality !== "fail", http_status: 200, quality, quality_reason: "synthetic", pay_to: payTo,
  raw_log_url: BASE + "results/raw/x.json",
});
const CATALOG = {
  generated_at: iso(now), methodology_url: BASE + "methodology.html", contest_url: "https://issues.fixture/new",
  services: [
    svc("alpha", "0.01", ["web-search"]),
    svc("beta", "0.005", ["web-search"]),
    svc("gamma", "0.002", ["web-search"]),
    svc("delta", "0.05", ["web-search"]),
    svc("broken", "0.01", ["web-search"]),
    svc("weather1", "0.001", ["weather"], { category: "weather", description: "current weather for a city" }),
  ],
};
const MCP_PY = join(dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.py");
const CAT_FILE = join(mkdtempSync(join(tmpdir(), "vc-mcp-")), "catalog.json");
const RECEIPTS = {
  stale_after_hours: 36,
  services: {
    alpha: { quality_test: { input: "q", pass_if: "p", facts_only: false }, receipts: [rc(2, "pass"), rc(26, "pass"), rc(50, "fail"), rc(74, "pass"), rc(98, "pass"), rc(122, "fail")] },
    beta: { quality_test: { input: "q", pass_if: "p", facts_only: false }, receipts: [rc(1, "pass"), rc(25, "fail"), rc(49, null)] },
    gamma: { quality_test: { input: "q", pass_if: "p", facts_only: false }, receipts: [rc(40, "pass")] },
    delta: { receipts: [rc(1, "pass")] },
    broken: { quality_test: { input: "q", pass_if: "p", facts_only: true, facts_only_reason: "HTTP 500 after payment" }, receipts: [rc(3, null)] },
    weather1: { receipts: [] },
  },
};

writeFileSync(CAT_FILE, JSON.stringify(CATALOG));
let serveReceipts = true;
let fetches = 0;
const FAC = "https://facilitator.fixture";
const facCalls = [];
let facMode = "ok"; // ok | invalid | settle-fail
let facPayer = "0x" + "11".repeat(20);
const TX = "0x" + "cd".repeat(32);
let spotTargetMode = "402"; // 402 | timeout | huge | echo-init
let spotHits = 0, spotFlipN = 0; // 0.57.0: target fetches; per-mode hit counter for the confirm-probe modes
let lastSpotFetchInit = null;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith(FAC)) {
    const body = JSON.parse(init.body || "{}");
    facCalls.push([u.slice(FAC.length), body]);
    if (u.endsWith("/verify"))
      return Response.json(facMode === "invalid" ? { isValid: false, invalidReason: "insufficient_funds" } : { isValid: true, payer: "0x" + "11".repeat(20) });
    if (u.endsWith("/settle"))
      return Response.json(facMode === "settle-fail" ? { success: false, errorReason: "transaction_failed" } : { success: true, transaction: TX, network: "eip155:8453", payer: facPayer });
  }
  // DoH for SSRF resolve (spot-check)
  if (u.startsWith("https://cloudflare-dns.com/dns-query")) {
    const name = new URL(u).searchParams.get("name") || "";
    const type = new URL(u).searchParams.get("type") || "A";
    if (/^(localhost|metadata\.google\.internal)$/i.test(name)) {
      return Response.json({ Answer: [{ type: type === "A" ? 1 : 28, data: name === "localhost" ? "127.0.0.1" : "169.254.169.254" }] });
    }
    // Realistic CNAME + A chain (must ignore type 5)
    if (type === "A") return Response.json({ Answer: [{ type: 5, data: "cdn.example.fixture." }, { type: 1, data: "93.184.216.34" }] });
    return Response.json({ Answer: [{ type: 5, data: "cdn.example.fixture." }] });
  }
  // Spot-check probe targets (never expect payment headers)
  if (u.startsWith("https://sol.target.fixture/")) {
    // 0.23.0 Solana fixtures (x402 v2 SVM shape: CAIP-2 network, mint as asset, extra.feePayer)
    const k = new URL(u).pathname.split("/")[1];
    const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", DEV = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
    const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", DEVMINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
    const PT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", FP = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4";
    const one = (o) => ({ scheme: "exact", network: SOL, amount: "10000", asset: MINT, payTo: PT, maxTimeoutSeconds: 60, extra: { feePayer: FP }, ...o });
    const acc = {
      good: [one({})],
      v1: null,
      wrongmint: [one({ asset: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" })],
      lowermint: [one({ asset: MINT.toLowerCase() })],
      devnet: [one({ network: DEV, asset: DEVMINT })],
      upto: [one({ scheme: "upto", amount: "50000" })],
    }[k];
    if (k === "v1") return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: "exact", network: "solana", maxAmountRequired: "10000", asset: MINT, payTo: PT, resource: u, maxTimeoutSeconds: 60, extra: { feePayer: FP } }] }), { status: 402, headers: { "content-type": "application/json" } });
    const body = { x402Version: 2, error: "Payment required", resource: { url: u }, accepts: acc || [one({})] };
    return new Response(JSON.stringify(body), { status: 402, headers: { "content-type": "application/json", "payment-required": btoa(JSON.stringify(body)) } });
  }
  if (u.startsWith("https://spot.target.fixture/") || u.startsWith("https://x402.example.fixture/") || u.startsWith("https://api.realx402.dev/") || u.startsWith("https://other.realx402.dev/") || u.startsWith("https://example.com/") || u.startsWith("https://httpbin.org/")) {
    lastSpotFetchInit = init || {};
    spotHits++;
    if (spotTargetMode === "s503") return new Response("upstream down", { status: 503 }); // 0.57.0
    const flip = ["flipwallet", "confirm503"].includes(spotTargetMode) && ++spotFlipN % 2 === 0; // 0.57.0: every 2nd hit differs
    if (flip && spotTargetMode === "confirm503") return new Response("upstream down", { status: 503 });
    if (spotTargetMode === "timeout") {
      const err = new Error("timeout"); err.name = "AbortError"; throw err;
    }
    if (spotTargetMode === "postonly" && String(init.method || "GET").toUpperCase() !== "POST") return new Response('{"error":"method not allowed"}', { status: 405, headers: { "content-type": "application/json" } });
    if (spotTargetMode === "ok200") return new Response('{"data":1}', { status: 200, headers: { "content-type": "application/json" } });
    if (spotTargetMode === "trial") return new Response('{"data":1}', { status: 200, headers: { "content-type": "application/json", "x-free-trial": "true", "x-free-trial-remaining": "3" } });
    if (spotTargetMode === "trialflag") return new Response('{"data":1}', { status: 200, headers: { "x-free-trial": "true", "x-free-trial-remaining": "n/a" } });
    if (spotTargetMode === "notfound") return new Response("nope", { status: 404 });
    if (spotTargetMode === "huge") {
      return new Response("x".repeat(200000), { status: 200, headers: { "content-type": "text/plain" } });
    }
    const challenge = {
      x402Version: 2,
      error: "Payment required",
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", maxTimeoutSeconds: 300 }],
    };
    if (flip && spotTargetMode === "flipwallet") challenge.accepts[0].payTo = "0x" + "cc".repeat(20); // 0.57.0
    if (spotTargetMode === "upto") challenge.accepts[0].scheme = "upto"; // 0.23.1 Base regression fixture
    if (spotTargetMode === "expired") challenge.accepts[0].extra = { validBefore: Math.floor(Date.now() / 1000) - 600 }; // 0.42.0
    if (spotTargetMode === "expiring") challenge.accepts[0].extra = { validBefore: Math.floor(Date.now() / 1000) + 120 }; // 0.42.0
    if (spotTargetMode === "future") challenge.accepts[0].extra = { validBefore: Math.floor(Date.now() / 1000) + 3600 }; // 0.42.0
    const b64c = Buffer.from(JSON.stringify(challenge)).toString("base64");
    return new Response(JSON.stringify({ error: "payment_required", accepts: challenge.accepts, price: "$0.001" }), {
      status: 402,
      headers: { "content-type": "application/json", "payment-required": b64c },
    });
  }
  fetches++;
  if (u === BASE + "catalog.json") return new Response(JSON.stringify(CATALOG), { status: 200 });
  if (u === BASE + "receipts.json") return serveReceipts ? new Response(JSON.stringify(RECEIPTS), { status: 200 }) : new Response("nope", { status: 404 });
  return new Response("not found", { status: 404 });
};

// In-memory Durable Object namespace that runs the real QuotaCounter class.
function fakeQuotaNamespace({ broken = false } = {}) {
  const objects = new Map();
  const names = [];
  return {
    names,
    idFromName(name) {
      names.push(name);
      return name;
    },
    get(id) {
      if (broken) return { fetch: async () => { throw new Error("DO down"); } };
      if (!objects.has(id)) {
        const store = new Map();
        const state = { storage: { get: async (k) => store.get(k), put: async (k, v) => void store.set(k, structuredClone(v)) } };
        objects.set(id, new QuotaCounter(state, {}));
      }
      const obj = objects.get(id);
      return { fetch: (u) => obj.fetch(new Request(u)) };
    },
  };
}

function mkEnv(opts = {}) {
  const points = [];
  return {
    points,
    env: {
      DATA_BASE_URL: BASE, CLIENT_SALT: "test-salt", SELF_CLIENTS: "withgrokbot,withgrokbot-selftest,sam-selftest",
      MULTIPROBE_GAP_MS: "0", // 0.57.0: the confirm probe still runs (MULTIPROBE_COUNT default 2), just without the 250 ms pause (suite speed; same-second timestamps)
      LOOKUPS: { writeDataPoint: (p) => { if (opts.throwing) throw new Error("AE down"); points.push(p); } },
      ...(opts.quota ? { QUOTA: opts.quota, FACILITATOR_URL: FAC, FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
                         PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674" } : {}),
    },
  };
}
async function call(path, { ua = "agent-x/1.0", ip = "203.0.113.7", envo, headers = {} } = {}) {
  const e = envo || mkEnv();
  const req = new Request("https://lookup.fixture" + path, { headers: { "user-agent": ua, "cf-connecting-ip": ip, ...headers } });
  const res = await worker.fetch(req, e.env, { waitUntil() {} });
  return { status: res.status, body: res.status === 204 ? null : await res.json(), points: e.points, headers: res.headers };
}

const T = [];
const test = (name, fn) => T.push([name, fn]);

test("lookup filters by task and max_price, sorts by pass rate then price, separates facts-only", async () => {
  const r = await call("/v1/lookup?task=web-search&max_price=0.01&n=5");
  assert.equal(r.status, 200);
  // alpha last 5: pass,pass,fail,pass,pass = 0.8; beta last 5 graded: pass,fail = 0.5; gamma 1/1 = 1.0; delta over price
  assert.deepEqual(r.body.results.map((x) => [x.id, x.pass_rate]), [["gamma", 1], ["alpha", 0.8], ["beta", 0.5]]);
  assert.deepEqual(r.body.facts_only.map((x) => x.id), ["broken"]);
  assert.equal(r.body.facts_only[0].pass_rate, undefined, "facts-only services carry no pass rate");
  assert.match(r.body.facts_only[0].facts_only_reason, /HTTP 500/);
  const a = r.body.results[1];
  assert.equal(a.receipts.length, 5);
  for (const k of ["time", "tx", "basescan_url", "charged_usd", "delivered", "quality"]) assert.ok(k in a.receipts[0], k);
  assert.equal(a.stale, false);
  assert.equal(r.body.results[0].stale, true, "gamma's newest receipt is 40 h old");
  assert.ok(a.last_check_at && a.endpoint && a.price_usd === "0.01");
});

test("n limits receipts per service and pass rate uses only those; ties sort by price", async () => {
  const r = await call("/v1/lookup?task=web-search&max_price=0.01&n=1");
  assert.deepEqual(r.body.results.map((x) => [x.id, x.pass_rate, x.receipts.length]), [["gamma", 1, 1], ["beta", 1, 1], ["alpha", 1, 1]]);
});

test("endpoint lookup by id or URL, and unknown task falls back to text match", async () => {
  let r = await call("/v1/lookup?endpoint=alpha");
  assert.deepEqual(r.body.results.map((x) => x.id), ["alpha"]);
  r = await call("/v1/lookup?endpoint=" + encodeURIComponent("https://beta.fixture/api"));
  assert.deepEqual(r.body.results.map((x) => x.id), ["beta"]);
  r = await call("/v1/lookup?task=web-search&max_price=1&limit=20");
  assert.ok(!r.body.results.some((x) => x.id === "weather1"), "known task names match exactly");
  r = await call("/v1/lookup?task=weather&max_price=1");
  assert.deepEqual(r.body.results.map((x) => x.id), ["weather1"], "description text does not widen a known task");
  r = await call("/v1/lookup?task=city%20weather&max_price=1");
  assert.deepEqual(r.body.results.map((x) => x.id), ["weather1"]);
  assert.equal(r.body.results[0].pass_rate, null);
  assert.equal(r.body.results[0].stale, true, "no receipts means stale");
});

test("qualifying lookup is counted once with a hashed client id and no raw IP", async () => {
  const r = await call("/v1/lookup?task=web-search&max_price=0.02", { ip: "198.51.100.23" });
  assert.equal(r.points.length, 1);
  const p = r.points[0];
  assert.equal(p.doubles[0], 1, "qualifying");
  assert.equal(p.blobs[5], "");
  assert.match(p.blobs[0], /^h:[0-9a-f]{20}$/);
  assert.equal(p.indexes[0], p.blobs[0]);
  assert.ok(!JSON.stringify(p).includes("198.51.100"), "raw IP must never be stored");
  assert.ok(p.blobs[7].includes("0x00000000000000000000000000000000000000aa"), "returned vendor pay_to recorded");
});

test("ref is recorded for attribution and never changes the client id", async () => {
  const a = (await call("/v1/lookup?task=web-search&max_price=0.01", { ip: "198.51.100.23" })).points[0];
  const b = (await call("/v1/lookup?task=web-search&max_price=0.01&ref=via-README", { ip: "198.51.100.23" })).points[0];
  assert.equal(b.blobs[0], a.blobs[0], "same client id with or without ref");
  assert.equal(b.blobs[10], "via-readme");
  assert.equal(b.doubles[0], 1, "still qualifying");
  const bad = (await call("/v1/lookup?task=web-search&max_price=0.01&ref=a%20b", { ip: "198.51.100.23" })).points[0];
  assert.equal(bad.blobs[10], "", "invalid ref ignored, not an error");
});

test("client id: same /24 + UA -> same id; other /24, other UA, or client param -> different", async () => {
  const id = async (o, q = "") => (await call("/v1/lookup?task=web-search&max_price=0.01" + q, o)).points[0].blobs[0];
  const a = await id({ ip: "198.51.100.23" });
  assert.equal(await id({ ip: "198.51.100.99" }), a);
  assert.notEqual(await id({ ip: "198.51.101.23" }), a);
  assert.notEqual(await id({ ip: "198.51.100.23", ua: "other/2" }), a);
  assert.equal(await id({}, "&client=My-Agent"), "c:my-agent");
  assert.equal(ipPrefix("2001:db8:abcd:12::1"), "2001:db8:abcd::/48");
  assert.equal(ipPrefix("2001:db8::1"), "2001:db8:0::/48");
  assert.equal(isoWeek(new Date(Date.UTC(2026, 8, 30))), "2026-W40");
  const ep = { WEEK_EPOCH: "2026-10-05" };
  assert.equal(saltPeriod(new Date(Date.UTC(2026, 9, 5, 0, 0, 1)), ep), "w0", "test day 1");
  assert.equal(saltPeriod(new Date(Date.UTC(2026, 9, 11, 23, 59)), ep), "w0", "test day 7");
  assert.equal(saltPeriod(new Date(Date.UTC(2026, 9, 12, 0, 1)), ep), "w1", "test day 8");
  assert.equal(saltPeriod(new Date(Date.UTC(2026, 9, 18, 23, 59)), ep), "w1", "test day 14");
});

test("not qualifying: self, crawler, uptime bot, missing price, no candidates, bad params", async () => {
  const q = async (path, o) => (await call(path, o)).points[0];
  let p = await q("/v1/lookup?task=web-search&max_price=0.01&client=withgrokbot-selftest");
  assert.deepEqual([p.doubles[0], p.blobs[5]], [0, "self"]);
  p = await q("/v1/lookup?task=web-search&max_price=0.01", { ua: "Mozilla/5.0 (compatible; Googlebot/2.1)" });
  assert.deepEqual([p.doubles[0], p.blobs[5]], [0, "crawler"]);
  p = await q("/v1/lookup?task=web-search&max_price=0.01", { ua: "UptimeRobot/2.0" });
  assert.deepEqual([p.doubles[0], p.blobs[5]], [0, "uptime"]);
  p = await q("/v1/lookup?task=web-search");
  assert.deepEqual([p.doubles[0], p.blobs[5]], [0, "missing-task-or-price"]);
  p = await q("/v1/lookup?task=web-search&max_price=0.0001");
  assert.deepEqual([p.doubles[0], p.blobs[5]], [0, "no-candidates"]);
  const r = await call("/v1/lookup?task=web-search&max_price=abc&payer=0x12");
  assert.equal(r.status, 400);
  assert.match(r.body.error, /max_price/);
  assert.match(r.body.error, /payer/);
  assert.deepEqual([r.points[0].doubles[0], r.points[0].blobs[5]], [0, "bad-params"]);
  const r2 = await call("/v1/lookup");
  assert.equal(r2.status, 200, "0.49.1: bare /v1/lookup is a 200 with usage examples");
  assert.ok(r2.body.examples.some((e) => e.includes("task=web-search")));
  assert.ok(Array.isArray(r2.body.examples) && r2.body.examples.length > 0);
  p = await q("/v1/lookup?task=web-search&max_price=0.02", { ua: "curl/8.5.0" });
  assert.equal(p.doubles[0], 1, "an agent with a generic UA still counts");
});

test("payer is stored lower-case for the later on-chain check", async () => {
  const p = (await call("/v1/lookup?task=web-search&max_price=0.01&payer=0xABCDEFabcdef0123456789012345678901234567")).points[0];
  assert.equal(p.blobs[6], "0xabcdefabcdef0123456789012345678901234567");
});

test("tasks, openapi, health, help, 404 and CORS; counting failure never breaks an answer", async () => {
  let r = await call("/v1/tasks");
  assert.deepEqual(r.body.tasks["web-search"].length, 5);
  assert.equal(r.points.length, 0, "only lookups are counted");
  r = await call("/openapi.json");
  assert.equal(r.body.openapi, "3.1.0");
  assert.ok(r.body.paths["/v1/lookup"]);
  r = await call("/health");
  assert.equal(r.body.ok, true);
  r = await call("/");
  assert.match(r.body.usage, /\/v1\/lookup\?task=/);
  r = await call("/nope");
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  r = await call("/v1/lookup?task=web-search&max_price=0.01", { envo: mkEnv({ throwing: true }) });
  assert.equal(r.status, 200);
  assert.equal(r.body.results.length, 3);
});

test("data is cached between requests; missing receipts.json still answers", async () => {
  _resetCache();
  fetches = 0;
  await call("/v1/lookup?task=web-search&max_price=0.01");
  await call("/v1/lookup?task=web-search&max_price=0.01");
  assert.equal(fetches, 2, "catalog + receipts fetched once, then served from cache");
  _resetCache();
  serveReceipts = false;
  const r = await call("/v1/lookup?task=web-search&max_price=0.01");
  serveReceipts = true;
  _resetCache();
  assert.equal(r.status, 200);
  assert.ok(r.body.results.every((x) => x.pass_rate === null && x.stale === true));
});

// ------------------------------------------------------------------ quota and x402
const PAY_TO = "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
const meteredEnv = (o = {}) => mkEnv({ quota: fakeQuotaNamespace(o) });
const LQ = "/v1/lookup?task=web-search&max_price=0.01";
const v2Payment = (over = {}) => b64({
  x402Version: 2,
  resource: { url: "https://lookup.fixture" + LQ },
  accepted: { scheme: "exact", network: "eip155:8453", amount: "20000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over },
  payload: { signature: "0x" + "ee".repeat(65), authorization: { from: "0x" + "11".repeat(20), to: PAY_TO, value: over.amount || "20000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "22".repeat(32) } },
});

test("quota: 5 free lookups per client per UTC day, then 402; other clients and other days are separate", async () => {
  const e = meteredEnv();
  for (let i = 1; i <= 5; i++) {
    const r = await call(LQ + "&client=agent-a", { envo: e });
    assert.equal(r.status, 200, "call " + i);
    assert.equal(r.body.access.tier, "free");
    assert.equal(r.body.access.free_used_today, i);
    assert.equal(r.body.access.free_remaining_today, 5 - i);
  }
  const r6 = await call(LQ + "&client=agent-a", { envo: e });
  assert.equal(r6.status, 402);
  assert.equal((await call(LQ + "&client=agent-b", { envo: e })).status, 200, "a different client has its own quota");
  // bad parameters never use the quota
  assert.equal((await call("/v1/lookup?task=web-search&max_price=abc&client=agent-c", { envo: e })).status, 400);
  for (let i = 0; i < 5; i++) assert.equal((await call(LQ + "&client=agent-c", { envo: e })).status, 200);
  // the counter resets on the next UTC day
  const ns = fakeQuotaNamespace();
  const env2 = { QUOTA: ns };
  const d1 = new Date(Date.UTC(2026, 9, 3, 23, 59)), d2 = new Date(Date.UTC(2026, 9, 4, 0, 1));
  for (let i = 0; i < 5; i++) assert.equal((await takeFree(env2, "c:x", 5, d1)).free, true);
  assert.equal((await takeFree(env2, "c:x", 5, d1)).free, false);
  assert.deepEqual(await takeFree(env2, "c:x", 5, d2), { free: true, used: 1, limit: 5 });
  // points: free calls are qualifying and record access=free; the 402 is not qualifying
  const freeP = e.points.find((p) => p.blobs[0] === "c:agent-a" && p.blobs[12] === "free");
  assert.equal(freeP.doubles[0], 1);
  const p402 = e.points.filter((p) => p.blobs[0] === "c:agent-a").pop();
  assert.deepEqual([p402.blobs[12], p402.blobs[5], p402.doubles[0], p402.doubles[2]], ["payment-required", "payment-required", 0, 402]);
});

test("quota without a client value: keyed by a salted hash of the IP (not the User-Agent); raw IP never stored", async () => {
  const ns = fakeQuotaNamespace();
  const e = mkEnv({ quota: ns });
  for (let i = 0; i < 5; i++) assert.equal((await call(LQ, { envo: e, ip: "198.51.100.23", ua: "ua-" + i })).status, 200);
  assert.equal((await call(LQ, { envo: e, ip: "198.51.100.23", ua: "another-ua" })).status, 402, "changing the UA does not reset the quota");
  assert.equal((await call(LQ, { envo: e, ip: "198.51.100.24" })).status, 200, "another IP has its own quota");
  assert.ok(ns.names.every((n) => /^ip:[0-9a-f]{24}$/.test(n)), ns.names.join(","));
  assert.ok(!JSON.stringify(ns.names).includes("198.51.100"));
  const req = new Request("https://x.fixture/", { headers: { "cf-connecting-ip": "203.0.113.9" } });
  assert.equal(await quotaKey(req, { client: "bob" }, {}), "c:bob");
});

test("402 shape: x402 v2 PAYMENT-REQUIRED header and body, $0.02 USDC on Base to our wallet, payment policy stated", async () => {
  const e = meteredEnv();
  for (let i = 0; i < 5; i++) await call(LQ + "&client=shape", { envo: e });
  const r = await call(LQ + "&client=shape", { envo: e });
  assert.equal(r.status, 402);
  const hdr = unb64(r.headers.get("payment-required"));
  assert.deepEqual(hdr, r.body, "header and body carry the same requirement");
  assert.equal(hdr.x402Version, 2);
  assert.match(hdr.error, /Free lookups used up/);
  assert.equal(hdr.resource.url, "https://lookup.fixture" + LQ + "&client=shape");
  assert.equal(hdr.resource.mimeType, "application/json");
  assert.deepEqual(hdr.accepts, [{ scheme: "exact", network: "eip155:8453", amount: "20000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }]);
  assert.equal(hdr.price_usd, "0.02");
  assert.equal(hdr.free_per_day, 5);
  assert.equal(hdr.free_used_today, 5);
  assert.equal(hdr.payment_policy, PAYMENT_POLICY);
  assert.match(PAYMENT_POLICY, /never changes results, sort order, listings/);
  assert.ok(!("results" in r.body), "a 402 carries no results");
  assert.ok(r.body.try_free_lookup.url.includes("ref=via-402-hint"));
  assert.match(r.body.also_available.url, /\/v1\/products\/overnight-cos-pack$/);
  assert.match(r.body.also_available_spot_check.url, /\/v1\/products\/endpoint-spot-check/);
  assert.equal(r.body.also_available_spot_check.price_usdc, "0.02");
  assert.match(r.headers.get("access-control-expose-headers"), /PAYMENT-REQUIRED/);
  // OpenAPI and the help page document the 402 and the policy
  const oa = (await call("/openapi.json", { envo: e })).body;
  assert.match(oa.paths["/v1/lookup"].get.responses["402"].description, /0\.02 USDC on Base/);
  assert.match(oa.info.description, /never changes results, sort order/);
  const help = (await call("/", { envo: e })).body;
  assert.equal(help.pricing.free_per_day, 5);
  assert.equal(help.payment_policy, PAYMENT_POLICY);
  const pre = await worker.fetch(new Request("https://lookup.fixture/v1/lookup", { method: "OPTIONS" }), e.env, {});
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-headers"), /PAYMENT-SIGNATURE/);
});

test("self clients are exempt by client value only; a self User-Agent alone is metered", async () => {
  const e = meteredEnv();
  for (const cl of ["withgrokbot", "withgrokbot-selftest", "sam-selftest"])
    for (let i = 0; i < 7; i++) {
      const r = await call(LQ + "&client=" + cl, { envo: e });
      assert.equal(r.status, 200);
      assert.equal(r.body.access.tier, "exempt");
    }
  assert.ok(e.points.every((p) => p.blobs[12] === "exempt" && p.blobs[5] === "self"));
  for (let i = 0; i < 5; i++) await call(LQ, { envo: e, ua: "WithGrokBot-test/1" });
  assert.equal((await call(LQ, { envo: e, ua: "WithGrokBot-test/1" })).status, 402);
});

test("paid lookup: verify + settle through the facilitator, identical results, PAYMENT-RESPONSE, logged with amount, tx and ref", async () => {
  const e = meteredEnv();
  facCalls.length = 0;
  facMode = "ok";
  const free = await call(LQ + "&client=payer1&ref=via-readme", { envo: e });
  for (let i = 0; i < 4; i++) await call(LQ + "&client=payer1&ref=via-readme", { envo: e });
  assert.equal(facCalls.length, 0);
  const r = await call(LQ + "&client=payer1&ref=via-readme", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.results, free.body.results, "payment never changes results or sort order");
  assert.deepEqual(r.body.facts_only, free.body.facts_only, "payment never changes listings");
  assert.equal(r.body.matched, free.body.matched);
  assert.deepEqual(r.body.access, { tier: "paid", charged_usd: "0.02", asset: "USDC on Base", tx: TX, basescan_url: "https://basescan.org/tx/" + TX, payer: "0x" + "11".repeat(20), facilitator: "facilitator.fixture" }); // 0.51.0: facilitator recorded per receipt
  assert.equal(r.body.payment_policy, PAYMENT_POLICY);
  assert.deepEqual(unb64(r.headers.get("payment-response")), { success: true, transaction: TX, network: "eip155:8453", payer: "0x" + "11".repeat(20) });
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]);
  const req = facCalls[0][1];
  assert.equal(req.x402Version, 2);
  assert.deepEqual(req.paymentRequirements, { scheme: "exact", network: "eip155:8453", amount: "20000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } });
  const p = e.points.pop();
  assert.deepEqual([p.blobs[12], p.blobs[13], p.blobs[14], p.blobs[10], p.doubles[4], p.doubles[2]], ["paid", TX, "0x" + "11".repeat(20), "via-readme", 0.02, 200]);
  assert.equal(p.doubles[0], 1, "an outside paid lookup is qualifying");
  // X-PAYMENT carrying a v2 payload is accepted too
  const r2 = await call(LQ + "&client=payer1", { envo: e, headers: { "x-payment": v2Payment() } });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.access.tier, "paid");
});

test("payment rejected: wrong amount or payTo (facilitator not called), invalid, settle failure, garbage header", async () => {
  const e = meteredEnv();
  for (let i = 0; i < 5; i++) await call(LQ + "&client=rej", { envo: e });
  facCalls.length = 0;
  facMode = "ok";
  let r = await call(LQ + "&client=rej", { envo: e, headers: { "payment-signature": v2Payment({ amount: "10000" }) } });
  assert.equal(r.status, 402);
  assert.match(r.body.error, /amount does not match/);
  r = await call(LQ + "&client=rej", { envo: e, headers: { "payment-signature": v2Payment({ payTo: "0x" + "33".repeat(20) }) } });
  assert.match(r.body.error, /payTo does not match/);
  r = await call(LQ + "&client=rej", { envo: e, headers: { "payment-signature": v2Payment({ network: "eip155:84532" }) } });
  assert.match(r.body.error, /scheme or network/);
  assert.equal(facCalls.length, 0);
  r = await call(LQ + "&client=rej", { envo: e, headers: { "payment-signature": "not base64 json" } });
  assert.equal(r.status, 402);
  facMode = "invalid";
  r = await call(LQ + "&client=rej", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(r.status, 402);
  assert.match(r.body.error, /insufficient_funds/);
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify"], "no settle after a failed verify");
  facMode = "settle-fail";
  r = await call(LQ + "&client=rej", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(r.status, 402);
  assert.match(r.body.error, /settlement failed: transaction_failed/);
  assert.ok(r.headers.get("payment-required"));
  facMode = "ok";
  const p = e.points.pop();
  assert.deepEqual([p.blobs[12], p.doubles[0], p.doubles[4]], ["payment-failed", 0, 0]);
  // 0.19.0: a failed signed payment records the signer, the product and why it failed (almost-paid analysis)
  assert.deepEqual([p.blobs[14], p.blobs[15]], ["0x" + "11".repeat(20), "lookup"]);
  assert.match(p.blobs[16], /settlement failed: transaction_failed/);
  const garbage = e.points.find((x) => x.blobs[12] === "payment-failed" && /not valid base64/.test(x.blobs[16]));
  assert.deepEqual([garbage.blobs[14], garbage.blobs[15]], ["", "lookup"], "undecodable header: no payer");
});

test("free calls left: a payment header is ignored (nothing settled); counter outage fails open", async () => {
  const e = meteredEnv();
  facCalls.length = 0;
  const r = await call(LQ + "&client=early", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(r.status, 200);
  assert.equal(r.body.access.tier, "free");
  assert.equal(facCalls.length, 0);
  const broken = mkEnv({ quota: fakeQuotaNamespace({ broken: true }) });
  for (let i = 0; i < 7; i++) assert.equal((await call(LQ + "&client=x", { envo: broken })).status, 200);
});

// ---------------------------------------------------------------- 0.4.0: always-paid path with Bazaar metadata
const PQ = "/v1/lookup/paid?task=web-search&max_price=0.01";
async function send(path, { method = "GET", body, headers = {}, envo, ua = "agent-x/1.0", ip = "203.0.113.7" } = {}) {
  const e = envo || meteredEnv();
  const req = new Request("https://lookup.fixture" + path, { method, body, headers: { "user-agent": ua, "cf-connecting-ip": ip, ...headers } });
  const res = await worker.fetch(req, e.env, { waitUntil() {} });
  const txt = await res.text();
  return { status: res.status, body: txt ? JSON.parse(txt) : null, headers: res.headers, points: e.points };
}

test("paid path: every unpaid call (no params, GET or POST, first call of the day) gets a 402 with Bazaar discovery metadata", async () => {
  const e = meteredEnv();
  for (const [path, method] of [["/v1/lookup/paid", "GET"], ["/v1/lookup/paid", "POST"], [PQ, "GET"], ["/v1/lookup/paid/", "GET"]]) {
    const r = await send(path, { method, envo: e });
    assert.equal(r.status, 402, path + " " + method);
    assert.deepEqual(unb64(r.headers.get("payment-required")), r.body);
  }
  const b = (await send(PQ, { envo: e })).body;
  assert.equal(b.x402Version, 2);
  assert.equal(b.resource.url, "https://lookup.fixture/v1/lookup/paid", "resource is the path without the query");
  assert.equal(b.resource.serviceName, "402xAgent Check"); // 0.58.9 (was "Verified Catalog Lookup")
  assert.ok(b.resource.serviceName.length <= 32 && b.resource.tags.length <= 5);
  assert.deepEqual(b.accepts, [{ scheme: "exact", network: "eip155:8453", amount: "20000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }]);
  const bz = b.extensions.bazaar;
  assert.deepEqual(bz.info.input, { type: "http", method: "GET", queryParams: { task: "web-search", max_price: "0.01", n: "5" } });
  assert.equal(bz.info.output.type, "json");
  assert.equal(bz.schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(bz.schema.required, ["input"]);
  assert.equal(bz.schema.properties.input.properties.type.const, "http");
  assert.deepEqual(bz.schema.properties.input.required, ["type", "method"]);
  // info validates against its schema (input keys allowed, queryParams keys declared, no external refs)
  const ip = bz.schema.properties.input;
  assert.ok(Object.keys(bz.info.input).every((k) => k in ip.properties));
  assert.ok(Object.keys(bz.info.input.queryParams).every((k) => k in ip.properties.queryParams.properties));
  assert.ok(!JSON.stringify(bz.schema).includes('"$ref"'));
  assert.equal(b.payment_policy, PAYMENT_POLICY);
  assert.ok(b.try_free_lookup.url.includes("ref=via-402-hint"), "402 try_free_lookup must carry via-402-hint");
  assert.equal(b.try_free_lookup.ref, "via-402-hint");
  assert.match(b.also_available.url, /\/v1\/products\/overnight-cos-pack$/);
  assert.equal(b.also_available.product, "overnight-cos-pack");
  assert.equal(b.also_available.price_usdc, 9);
  assert.ok(!("results" in b));
  assert.ok(e.points.every((p) => p.blobs[12] === "payment-required" && p.doubles[2] === 402 && p.doubles[0] === 0));
  // discovery documents
  const wk = (await send("/.well-known/x402", { envo: e })).body;
  assert.deepEqual(wk.resources, ["https://api.402xagent.com/v1/lookup/paid", "https://api.402xagent.com/v1/products/overnight-cos-pack", "https://api.402xagent.com/v1/products/endpoint-spot-check", "https://api.402xagent.com/v1/products/payment-status", "https://api.402xagent.com/v1/products/page-to-markdown"]); // 0.63.0: + page-to-markdown
  assert.equal(wk.version, 1);
  // 0.18.0: service-wide payment block + per-resource accepts so indexes learn the network without a settled payment
  assert.deepEqual(wk.payment.x402.networks, ["eip155:8453"]);
  assert.equal(wk.payment.x402.payTo, PAY_TO);
  assert.equal(wk.payment.x402.asset, USDC);
  assert.deepEqual(wk.resourceCatalog.map((r) => r.url), wk.resources);
  for (const r of wk.resourceCatalog) assert.deepEqual([r.accepts[0].network, r.accepts[0].asset, r.accepts[0].payTo], ["eip155:8453", USDC, PAY_TO]);
  assert.equal(wk.resourceCatalog[0].accepts[0].amount, "20000");
  const oa = (await send("/openapi.json", { envo: e })).body;
  const op = oa.paths["/v1/lookup/paid"].get;
  assert.deepEqual(op["x-payment-info"].protocols, [{ x402: { scheme: "exact", network: "eip155:8453", asset: USDC, payTo: PAY_TO } }]);
  assert.deepEqual(oa.paths["/v1/lookup"].get.security, [], "free-first routes are explicitly public");
  assert.deepEqual(op["x-payment-info"].price, { mode: "fixed", currency: "USD", amount: "0.02" });
  assert.ok(op.responses["402"]);
  assert.ok(oa.paths["/mcp"].post);
  const lk = oa.paths["/v1/lookup"].get["x-payment-info"];
  assert.ok(lk, "/v1/lookup declares x-payment-info (free first, then paid)");
  assert.deepEqual([lk.price.amount, lk.price.free_allowance.calls], ["0.02", 5]);
  assert.deepEqual(lk.protocols, [{ x402: { scheme: "exact", network: "eip155:8453", asset: USDC, payTo: PAY_TO } }]);
});

test("paid path: paid call returns the identical lookup result; bad params with a payment get a 400 and nothing is settled", async () => {
  const e = meteredEnv();
  facCalls.length = 0;
  facMode = "ok";
  const free = await send(LQ + "&client=pp", { envo: e });
  assert.equal(free.status, 200);
  const r = await send(PQ + "&client=pp&ref=via-x402scan", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.results, free.body.results, "payment never changes results");
  assert.deepEqual(r.body.facts_only, free.body.facts_only);
  assert.equal(r.body.matched, free.body.matched);
  assert.deepEqual(r.body.query, free.body.query);
  assert.equal(r.body.access.tier, "paid");
  assert.equal(r.body.access.tx, TX);
  assert.equal(unb64(r.headers.get("payment-response")).transaction, TX);
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]);
  assert.equal(facCalls[0][1].paymentRequirements.amount, "20000");
  const p = e.points.pop();
  assert.deepEqual([p.blobs[12], p.blobs[13], p.blobs[10], p.doubles[4], p.doubles[2], p.doubles[0]], ["paid", TX, "via-x402scan", 0.02, 200, 1]);
  // the free quota is untouched by the paid path (1 used above)
  const f2 = await send(LQ + "&client=pp", { envo: e });
  assert.equal(f2.body.access.free_used_today, 2);
  facCalls.length = 0;
  let bad = await send("/v1/lookup/paid", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /task or endpoint is required.*nothing was charged/);
  assert.ok(bad.body.try_free_lookup.url.includes("ref=via-402-hint"));
  assert.match(bad.body.also_available.url, /\/v1\/products\/overnight-cos-pack$/);
  bad = await send("/v1/lookup/paid?task=web-search&max_price=abc", { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(bad.status, 400);
  assert.equal(facCalls.length, 0, "no verify or settle for bad parameters");
  const wrong = await send(PQ, { envo: e, headers: { "payment-signature": v2Payment({ amount: "10000" }) } });
  assert.equal(wrong.status, 402);
  assert.match(wrong.body.error, /amount does not match/);
  assert.ok(wrong.body.extensions.bazaar);
  facMode = "invalid";
  const inv = await send(PQ, { envo: e, headers: { "x-payment": v2Payment() } });
  assert.equal(inv.status, 402);
  assert.match(inv.body.error, /insufficient_funds/);
  facMode = "ok";
});

// ---------------------------------------------------------------- 0.4.0: remote MCP at /mcp
const rpc = (m, o = {}) => send("/mcp", { method: "POST", body: JSON.stringify(m), headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, ...o });

test("MCP /mcp: initialize, tools/list (catalog tools + products), ping, notifications, errors", async () => {
  const e = meteredEnv();
  let r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, { envo: e });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/json/);
  assert.deepEqual(r.body, { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "402xagent", title: "402xAgent + verified x402 catalog", version: VERSION } } });
  assert.equal(r.headers.get("mcp-session-id"), null, "stateless: no session");
  r = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { envo: e });
  assert.equal(r.status, 202);
  assert.equal(r.body, null);
  r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { envo: e });
  const py = spawnSync("python3", [MCP_PY, "--catalog", CAT_FILE], { input: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n", env: { ...process.env, VC_LOOKUP_URL: "off" }, encoding: "utf8" });
  const pyTools = JSON.parse(py.stdout).result.tools;
  const workerTools = r.body.result.tools;
  assert.deepEqual(workerTools.slice(0, 3), pyTools, "first 3 tools match mcp/server.py");
  assert.deepEqual(workerTools.map((t) => t.name), ["search_catalog", "get_service", "lookup", "get_overnight_cos_pack", "get_receipt", "endpoint_spot_check", "payment_status", "x402_hygiene", "discover", "page_to_markdown"]); // 0.63.0
  assert.deepEqual((await rpc({ jsonrpc: "2.0", id: 3, method: "ping" }, { envo: e })).body, { jsonrpc: "2.0", id: 3, result: {} });
  assert.equal((await rpc({ jsonrpc: "2.0", id: 4, method: "nope" }, { envo: e })).body.error.code, -32601);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } }, { envo: e })).body.error.message, "unknown tool 'nope'");
  r = await send("/mcp", { method: "POST", body: "{not json", envo: e });
  assert.equal(r.body.error.code, -32700);
  assert.equal((await send("/mcp", { envo: e })).status, 405, "GET: no SSE stream on a stateless server");
  const batch = await rpc([{ jsonrpc: "2.0", id: 6, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }], { envo: e });
  assert.deepEqual(batch.body, [{ jsonrpc: "2.0", id: 6, result: {} }]);
  const pre = await worker.fetch(new Request("https://lookup.fixture/mcp", { method: "OPTIONS" }), e.env, {});
  assert.match(pre.headers.get("access-control-allow-methods"), /POST/);
});

test("MCP /mcp tools/call: search_catalog and get_service give results identical to mcp/server.py", async () => {
  const e = meteredEnv();
  const cases = [
    ["search_catalog", {}],
    ["search_catalog", { query: "synthetic", max_price_usd: 0.005, limit: 2 }],
    ["search_catalog", { category: "weather", reachable_only: true }],
    ["search_catalog", { max_price_usd: "abc" }],
    ["get_service", { id: "beta" }],
    ["get_service", { id: "missing" }],
  ];
  const msgs = cases.map(([name, args], i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } }));
  const py = spawnSync("python3", [MCP_PY, "--catalog", CAT_FILE], { input: msgs.map((m) => JSON.stringify(m)).join("\n") + "\n", env: { ...process.env, VC_LOOKUP_URL: "off" }, encoding: "utf8" });
  const pyOut = py.stdout.trim().split("\n").map((l) => JSON.parse(l));
  for (let i = 0; i < msgs.length; i++) {
    const r = await rpc(msgs[i], { envo: e });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, pyOut[i], "identical to mcp/server.py for " + JSON.stringify(cases[i]));
  }
  assert.equal(pyOut[1].result.structuredContent.count, 2);
  assert.equal(pyOut[3].result.isError, true);
  assert.equal(pyOut[5].result.isError, true);
});

test("MCP /mcp lookup: same /v1/lookup result, client=vc-mcp with its 5 free calls, then the 402 is reported (never paid)", async () => {
  const e = meteredEnv();
  facCalls.length = 0;
  const direct = await send(LQ + "&n=3&client=withgrokbot", { envo: e });
  const call1 = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { task: "web-search", max_price_usd: 0.01, n: 3 } } };
  for (let i = 1; i <= 5; i++) {
    const r = await rpc(call1, { envo: e });
    const sc = r.body.result.structuredContent;
    assert.deepEqual(sc.results, direct.body.results, "identical results");
    assert.deepEqual(sc.facts_only, direct.body.facts_only);
    assert.deepEqual(sc.access, { tier: "free", free_per_day: 5, free_used_today: i, free_remaining_today: 5 - i, then: "$0.02 USDC on Base per lookup via x402 (HTTP 402)" });
    assert.deepEqual(JSON.parse(r.body.result.content[0].text), sc);
  }
  const p = e.points[e.points.length - 1];
  assert.equal(p.blobs[0], "c:vc-mcp");
  const r6 = await rpc(call1, { envo: e });
  assert.equal(r6.body.result.isError, true);
  assert.match(r6.body.result.content[0].text, /^lookup returned HTTP 402: Free lookups used up for today.*payment never changes results\.$/);
  assert.equal(facCalls.length, 0);
  const none = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup", arguments: {} } }, { envo: e });
  assert.equal(none.body.result.content[0].text, "give a task (e.g. web-search) or an endpoint (service id or URL)");
  // the remote MCP lookup and the stdio server share one quota key: client=vc-mcp
  assert.ok(e.env.QUOTA.names.filter((n) => n === "c:vc-mcp").length >= 6);
});


// ---------------------------------------------------------------- 0.5.0: Overnight CoS Setup Pack ($9, always paid)
const PACK = "/v1/products/overnight-cos-pack";
const packPayment = (over = {}) => b64({
  x402Version: 2,
  resource: { url: "https://lookup.fixture" + PACK },
  accepted: { scheme: "exact", network: "eip155:8453", amount: "9000000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over },
  payload: { signature: "0x" + "ee".repeat(65), authorization: { from: "0x" + "11".repeat(20), to: PAY_TO, value: over.amount || "9000000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "22".repeat(32) } },
});
function packEnv(extra = {}) {
  const e = meteredEnv();
  e.env.PACK_PRICE_ATOMIC = "9000000";
  e.env.PACK_BLOBS = {
    get: async (key, type) => {
      if (key !== "overnight-cos-pack/guide.pdf") return null;
      const bytes = new TextEncoder().encode("%PDF-1.4 fake-guide");
      return type === "arrayBuffer" ? bytes.buffer : bytes;
    },
  };
  Object.assign(e.env, extra);
  return e;
}

test("overnight-cos-pack: unpaid GET/POST return 402 with amount 9000000, payTo, bazaar extension", async () => {
  const e = packEnv();
  for (const [path, method] of [[PACK, "GET"], [PACK, "POST"], [PACK + "/", "GET"]]) {
    const r = await send(path, { method, envo: e });
    assert.equal(r.status, 402, path + " " + method);
    assert.deepEqual(unb64(r.headers.get("payment-required")), r.body);
  }
  const b = (await send(PACK, { envo: e })).body;
  assert.equal(b.x402Version, 2);
  assert.equal(b.resource.url, "https://lookup.fixture" + PACK);
  assert.equal(b.resource.serviceName, "Overnight CoS Setup Pack");
  assert.ok(b.resource.serviceName.length <= 32);
  assert.equal(b.resource.tags.length, 5);
  assert.deepEqual(b.accepts, [{ scheme: "exact", network: "eip155:8453", amount: "9000000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }]);
  assert.equal(b.price_usd, "9");
  assert.equal(b.product, "overnight-cos-pack");
  assert.ok(b.extensions.bazaar);
  assert.equal(b.extensions.bazaar.info.input.type, "http");
  assert.equal(b.extensions.bazaar.info.output.type, "json");
  assert.ok(b.extensions.bazaar.info.output.example.files.guide);
  // SELF_CLIENTS do not get the pack free
  const self = await send(PACK + "?client=withgrokbot", { envo: e });
  assert.equal(self.status, 402);
  // discovery docs
  const wk = (await send("/.well-known/x402", { envo: e })).body;
  assert.ok(wk.resources.includes("https://api.402xagent.com" + PACK), "discovery lists the canonical API host");
  const oa = (await send("/openapi.json", { envo: e })).body;
  assert.equal(oa.info.version, VERSION);
  const op = oa.paths[PACK].get;
  assert.deepEqual(op["x-payment-info"].price, { mode: "fixed", currency: "USD", amount: "9" });
  assert.equal(op["x-payment-info"].protocols[0].x402.payTo, PAY_TO);
  assert.ok(oa.paths[PACK].post);
  const health = (await send("/health", { envo: e })).body;
  assert.equal(health.version, VERSION);
});

test("overnight-cos-pack: HEAD + garbage X-PAYMENT is 402, never settled (0.80.1; x402lint P5)", async () => {
  const e = packEnv();
  facCalls.length = 0;
  facMode = "ok";
  const junk = await send(PACK, { method: "HEAD", envo: e, headers: { "x-payment": "not-a-payment!" } });
  assert.equal(junk.status, 402);
  assert.match(junk.body.error, /not valid base64 or base64url/);
  const word = await send(PACK, { method: "HEAD", envo: e, headers: { "x-payment": "garbage" } });
  assert.equal(word.status, 402);
  assert.match(word.body.error, /decoded from base64 but is not JSON/);
  assert.equal(facCalls.length, 0, "garbage must not reach the facilitator");
  await new Promise((r) => setTimeout(r, 20)); // packFailPoint is fire-and-forget after the 402
  const failed = e.points.filter((x) => x.blobs[12] === "payment-failed");
  assert.equal(failed.length, 2);
  assert.ok(failed.every((x) => x.blobs[14] === "" && x.blobs[15] === "pack"));
  assert.match(failed.map((x) => x.blobs[16]).join("\n"), /not valid base64 or base64url/);
  assert.match(failed.map((x) => x.blobs[16]).join("\n"), /decoded from base64 but is not JSON/);
});

test("overnight-cos-pack: paid path with mocked facilitator returns prompts+template+guide; wrong amount rejected", async () => {
  const e = packEnv();
  facCalls.length = 0;
  facMode = "ok";
  const wrong = await send(PACK, { envo: e, headers: { "payment-signature": packPayment({ amount: "20000" }) } });
  assert.equal(wrong.status, 402);
  assert.match(wrong.body.error, /amount does not match/);
  assert.equal(facCalls.length, 0);
  const r = await send(PACK, { envo: e, headers: { "payment-signature": packPayment() } });
  assert.equal(r.status, 200);
  assert.equal(r.body.product, "overnight-cos-pack");
  assert.equal(r.body.title, "Overnight Chief of Staff: Multi-Bot Setup Pack");
  assert.equal(r.body.price_usdc, 9);
  assert.ok(r.body.files.prompts["00_overnight_cos_combiner.txt"].length > 100);
  assert.ok(r.body.files.prompts["01_inbox_bot.txt"]);
  assert.ok(r.body.files.templates["morning_briefing_template.html"].includes("html"));
  assert.equal(r.body.files.guide.filename, "Overnight_Chief_of_Staff_Setup_Guide.pdf");
  assert.equal(r.body.files.guide.encoding, "base64");
  assert.ok(r.body.files.guide.data.length > 10);
  assert.equal(r.body.access.tier, "paid");
  assert.equal(r.body.access.charged_usd, "9");
  assert.equal(r.body.access.tx, TX);
  assert.equal(unb64(r.headers.get("payment-response")).transaction, TX);
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]);
  assert.equal(facCalls[0][1].paymentRequirements.amount, "9000000");
  // dry structure check without settling: PACK_PREVIEW stub
  const preview = packEnv({ PACK_PREVIEW: "1" });
  const stub = await send(PACK, { envo: preview });
  assert.equal(stub.status, 200);
  assert.equal(stub.body.access.tier, "preview");
  assert.ok(stub.body.files.prompts["00_overnight_cos_combiner.txt"]);
});

test("MCP get_overnight_cos_pack: unpaid returns payment instructions; paid header forwards to product handler", async () => {
  const e = packEnv();
  facCalls.length = 0;
  facMode = "ok";
  const unpaid = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_overnight_cos_pack", arguments: {} } }, { envo: e });
  assert.equal(unpaid.body.result.isError, true);
  assert.match(unpaid.body.result.content[0].text, /Payment required: \$9 USDC/);
  assert.match(unpaid.body.result.content[0].text, /overnight-cos-pack/);
  assert.match(unpaid.body.result.content[0].text, /9000000/);
  const paid = await send("/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_overnight_cos_pack", arguments: {} } }),
    headers: { "content-type": "application/json", "payment-signature": packPayment() },
    envo: e,
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.result.isError, undefined);
  const sc = paid.body.result.structuredContent;
  assert.equal(sc.product, "overnight-cos-pack");
  assert.ok(sc.files.prompts["04_cos_writer_bot.txt"]);
  assert.equal(sc.access.tier, "paid");
});


// ---------------------------------------------------------------- 0.6.0: Endpoint Spot-Check ($0.25, 1 free/day)
const SPOT = "/v1/products/endpoint-spot-check";
const spotPayment = (over = {}) => b64({
  x402Version: 2,
  resource: { url: "https://lookup.fixture" + SPOT },
  accepted: { scheme: "exact", network: "eip155:8453", amount: "250000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over },
  payload: { signature: "0x" + "ee".repeat(65), authorization: { from: "0x" + "11".repeat(20), to: PAY_TO, value: over.amount || "250000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "22".repeat(32) } },
});
function spotEnv(extra = {}) {
  const e = meteredEnv();
  e.env.SPOT_PRICE_ATOMIC = "250000";
  e.env.SPOT_FREE_PER_DAY = "1";
  e.env.SPOT_PAID_PER_HOUR = "30";
  Object.assign(e.env, extra);
  return e;
}

test("spot-check SSRF: localhost, 127.0.0.1, 169.254.169.254, 10.x → 400 skip/ssrf_blocked, no outbound fetch", async () => {
  const e = spotEnv();
  lastSpotFetchInit = null;
  // 0.49.2: localhost and 127.0.0.1 are docs placeholders now: rejected (402 + input_error) before the SSRF gate, still no fetch
  for (const u of ["http://localhost/admin", "http://127.0.0.1/"]) {
    const r = await send(SPOT + "?url=" + encodeURIComponent(u) + "&client=ssrf-a", { envo: e });
    assert.equal(r.status, 402, u); assert.equal(r.body.input_error.code, "placeholder_host", u);
  }
  const blocked = [
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/secret",
    "http://192.168.1.1/",
    "http://[::1]/",
  ];
  for (const u of blocked) {
    const r = await send(SPOT + "?url=" + encodeURIComponent(u) + "&client=ssrf-a", { envo: e });
    assert.equal(r.status, 400, u);
    assert.equal(r.body.verdict, "skip", u);
    assert.equal(r.body.reason, "ssrf_blocked", u);
    assert.equal(r.body.quoted_price_usd, null, u);
    assert.ok(!("ssrf_blocked" in r.body) || r.body.ssrf_blocked === undefined, "slim body only");
  }
  assert.equal(lastSpotFetchInit, null, "must not fetch blocked targets");
});

test("spot-check free path: first call/day succeeds without payment (mock outbound 402)", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  lastSpotFetchInit = null;
  const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=spot-free-1", { envo: e });
  assert.equal(r.status, 200);
  assert.equal(r.body.access.tier, "free");
  assert.equal(r.body.verdict, "pay");
  assert.equal(r.body.reason, "listed $0.001, payment request matches the listed price");
  // free tier: verdict + plain reason + access only (quoted/claimed price, pay_to, network, asset are paid)
  assert.deepEqual(Object.keys(r.body).sort(), ["access", "confidence", "history", "locked", "locked_commitments", "paid_check", "pay_to_changed", "payment_terms_sha256", "prior_checks", "quality", "reason", "reason_code", "receipt_id", "receipt_url", "reputation", "upsell", "verdict"]);
  assert.equal(r.body.upsell, "Full 402 details (exact payment terms, pay_to, deadline) for this endpoint for $0.02");
  assert.equal(r.body.prior_checks, "https://402xagent.com/v1/skips");
  assert.match(r.body.payment_terms_sha256, /^[0-9a-f]{64}$/);
  assert.ok(lastSpotFetchInit);
  const h = lastSpotFetchInit.headers || {};
  const hdrObj = h instanceof Headers ? Object.fromEntries(h.entries()) : h;
  const keys = Object.keys(hdrObj).map((k) => k.toLowerCase());
  assert.ok(!keys.includes("payment-signature") && !keys.includes("x-payment"), "never send payment headers outbound");
  // second call same day → 402 at the flat $0.02 (0.38.0)
  const r2 = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=spot-free-1", { envo: e });
  assert.equal(r2.status, 402);
  assert.equal(r2.body.accepts[0].amount, "20000");
  assert.equal(r2.body.price_usd, "0.02");
  assert.equal(r2.body.product, "endpoint-spot-check");
});

test("spot-check unpaid after free exhausted → 402 amount 20000 (flat $0.02, 0.38.0); paid path works; never pays target", async () => {
  const e = spotEnv();
  facCalls.length = 0;
  facMode = "ok";
  spotTargetMode = "402";
  await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=spot-pay-1", { envo: e });
  const unpaid = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=spot-pay-1", { envo: e });
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.body.accepts[0].amount, "20000");
  // 0.19.0 analytics: the free answer and the 402 carry client id, target URL, UA family, ref and product "spot"
  const sp = e.points.filter((x) => x.blobs[15] === "spot").slice(-2);
  assert.deepEqual(sp.map((x) => x.blobs[12]), ["free", "payment-required"]);
  for (const x of sp) assert.deepEqual([x.blobs[0], x.blobs[3]], [sp[0].blobs[0], "https://spot.target.fixture/api"]);
  assert.ok(sp[1].blobs[0] && "blob9 UA family" && typeof sp[1].blobs[8] === "string" && typeof sp[1].blobs[10] === "string");
  facMode = "invalid";
  const failed = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=spot-pay-1", { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.equal(failed.status, 402);
  const fp = e.points[e.points.length - 1];
  assert.deepEqual([fp.blobs[12], fp.blobs[15], fp.blobs[3]], ["payment-failed", "spot", "https://spot.target.fixture/api"]);
  assert.match(fp.blobs[14], /^0x[0-9a-f]{40}$/, "signer recorded");
  assert.match(fp.blobs[16], /payment not valid/);
  facMode = "ok";
  facCalls.length = 0;
  lastSpotFetchInit = null;
  const paid = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=spot-pay-1", {
    envo: e,
    headers: { "payment-signature": spotPayment({ amount: "20000" }) },
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.access.tier, "paid");
  assert.equal(paid.body.access.charged_usd, "0.02");
  assert.equal(paid.body.pay_to, PAY_TO);
  assert.equal(paid.body.network, "eip155:8453");
  assert.equal(paid.body.asset, USDC);
  assert.equal(paid.body.verdict, "pay");
  assert.equal(paid.body.reason, "price_ok");
  assert.equal(paid.body.quoted_price_usd, 0.001);
  { // 0.40.1: the stored (signed) receipt of a paid check records the payment
    const db = fakeD1(), fc = facCalls.length;
    const p2 = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api2") + "&client=spot-pay-1", { envo: { ...e, env: { ...e.env, RECEIPTS_DB: db } }, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
    assert.equal(p2.body.access && p2.body.access.tier, "paid", JSON.stringify(p2.body).slice(0, 300));
    assert.ok(db.rows.length, "rows: " + JSON.stringify(Object.keys(p2.body)) + JSON.stringify(p2.body.receipt_id || null));
    const row = db.rows.find((x) => x.id === p2.body.receipt_id || x.id === (p2.body.receipt && p2.body.receipt.id)) || db.rows[db.rows.length - 1];
    assert.deepEqual(JSON.parse(row.body).payment_received, { tier: "paid", payer: "0x" + "11".repeat(20), amount_atomic: "20000", amount_usd: "0.02", asset: USDC, network: "eip155:8453", settle_tx: TX, basescan_url: "https://basescan.org/tx/" + TX });
    facCalls.length = fc;
  }
  assert.equal(paid.body.claimed_price_usd, null);
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]);
  const h = lastSpotFetchInit.headers || {};
  const hdrObj = h instanceof Headers ? Object.fromEntries(h.entries()) : h;
  assert.ok(!Object.keys(hdrObj).some((k) => /payment/i.test(k)), "outbound must not carry payment headers");
});

test("spot-check timeout and oversized body handled safely", async () => {
  const e = spotEnv();
  spotTargetMode = "timeout";
  const t = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/slow") + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(t.status, 200);
  assert.equal(t.body.access.tier, "exempt");
  assert.equal(t.body.verdict, "recheck"); // transient (0.14.0)
  assert.equal(t.body.reason, "timeout");
  assert.equal(t.body.quoted_price_usd, null);
  spotTargetMode = "huge";
  const h = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/huge") + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(h.status, 200);
  assert.equal(h.body.verdict, "skip"); // 200 with no terms, no trial headers (0.14.0)
  assert.equal(h.body.reason, "no_paywall");
  spotTargetMode = "402";
});

test("no 402 terms is skip/no_paywall; trial headers are recheck/free_trial_active (+remaining) (0.14.0)", async () => {
  const e = spotEnv();
  const go = (path, q = "") => send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture" + path) + "&client=withgrokbot-selftest" + q, { envo: e });
  spotTargetMode = "ok200";
  let r = await go("/a", "&claimed_price=0.01");
  assert.deepEqual([r.body.verdict, r.body.reason, r.body.payment, r.body.payment_terms_sha256], ["skip", "no_paywall", null, null]);
  assert.ok(!("free_trial_remaining" in r.body));
  spotTargetMode = "trial";
  r = await go("/b");
  assert.deepEqual([r.body.verdict, r.body.reason, r.body.free_trial_remaining, r.body.payment], ["recheck", "free_trial_active", 3, null]);
  spotTargetMode = "trialflag";
  r = await go("/c");
  assert.deepEqual([r.body.verdict, r.body.reason, r.body.free_trial_remaining], ["recheck", "free_trial_active", null]);
  spotTargetMode = "notfound";
  r = await go("/d");
  assert.deepEqual([r.body.verdict, r.body.reason], ["skip", "no_paywall"]);
  // free tier words + the remaining count
  spotTargetMode = "trial";
  const f = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/e") + "&claimed_price=0.05&client=trial-free-1", { envo: e });
  assert.equal(f.body.verdict, "recheck");
  assert.equal(f.body.reason, "listed $0.05, seller says a free trial is active, so there is no price to check yet, try again later (3 trial calls left)");
  spotTargetMode = "402";
});

test("verdict table (0.14.0): recheck only for transient + trial; trial recheck still skips on a listing mismatch", async () => {
  const { applyNoTermsListing } = await import("../worker/src/lib.js");
  const { decideVerdict, freeTrialSignal } = await import("../worker/src/spotcheck.js");
  const probe = { reachable: true, http_status: 200, x402_challenge: false, accepts: [], free_trial: null };
  assert.deepEqual(decideVerdict(probe, null), { verdict: "skip", reason: "no_paywall" });
  assert.deepEqual(decideVerdict({ ...probe, http_status: 503 }, null), { verdict: "recheck", reason: "server_error" });
  assert.deepEqual(decideVerdict({ ...probe, reachable: false, error: "fetch failed" }, null), { verdict: "recheck", reason: "unreachable" });
  assert.deepEqual(decideVerdict({ ...probe, reachable: false, error: "timeout after 5000ms" }, null), { verdict: "recheck", reason: "timeout" });
  assert.deepEqual(decideVerdict({ ...probe, http_status: 402, x402_challenge: true, known_answer: false }, null), { verdict: "skip", reason: "bad_challenge" });
  const d = decideVerdict({ ...probe, free_trial: { active: true, remaining: null } }, null);
  assert.deepEqual(d, { verdict: "recheck", reason: "free_trial_active" });
  const listing = { claimed_price_usd: 0.01, listed_pay_to: "0x" + "11".repeat(20), listed_network: "eip155:8453", pay_to: null, network: null, quoted_price_usd: null };
  const q0 = { claimed_price: null, pay_to: null, network: null };
  assert.deepEqual(applyNoTermsListing(d, probe, q0, null), d);
  assert.deepEqual(applyNoTermsListing(d, probe, q0, listing), d);
  assert.deepEqual(applyNoTermsListing(d, probe, { ...q0, claimed_price: 0.01 }, listing), d);
  assert.deepEqual(applyNoTermsListing(d, probe, { ...q0, claimed_price: 0.5 }, listing), { verdict: "skip", reason: "price_mismatch" });
  assert.deepEqual(applyNoTermsListing(d, probe, { ...q0, network: "eip155:84532" }, listing), { verdict: "skip", reason: "network_mismatch" });
  assert.deepEqual(applyNoTermsListing(d, probe, { ...q0, pay_to: "0x" + "22".repeat(20) }, listing), { verdict: "skip", reason: "pay_to_mismatch" });
  assert.deepEqual(applyNoTermsListing(d, probe, q0, { ...listing, pay_to: "0x" + "33".repeat(20) }), { verdict: "skip", reason: "pay_to_mismatch" });
  assert.deepEqual(applyNoTermsListing(d, probe, q0, { ...listing, quoted_price_usd: 0.2 }), { verdict: "skip", reason: "price_mismatch" });
  // a real skip or a pay is untouched
  assert.deepEqual(applyNoTermsListing({ verdict: "skip", reason: "no_paywall" }, probe, { ...q0, claimed_price: 9 }, listing), { verdict: "skip", reason: "no_paywall" });
  // header parsing
  const H = (o) => new Headers(o);
  assert.equal(freeTrialSignal(H({})), null);
  assert.deepEqual(freeTrialSignal(H({ "x-free-trial": "true", "x-free-trial-remaining": "0" })), { active: true, remaining: 0 });
  assert.deepEqual(freeTrialSignal(H({ "x-free-trial-remaining": "7" })), { active: true, remaining: 7 });
  assert.deepEqual(freeTrialSignal(H({ "x-free-trial": "false" })), { active: false, remaining: null });
  assert.deepEqual(decideVerdict({ ...probe, http_status: 404, free_trial: { active: true, remaining: 1 } }, null), { verdict: "recheck", reason: "free_trial_active" });
  assert.deepEqual(decideVerdict({ ...probe, free_trial: { active: false, remaining: null } }, null), { verdict: "skip", reason: "no_paywall" });
});

test("MCP endpoint_spot_check listed; unpaid after free returns pay instructions", async () => {
  const e = spotEnv();
  const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { envo: e });
  const tool = listed.body.result.tools.find((t) => t.name === "endpoint_spot_check");
  assert.ok(tool);
  assert.match(tool.description, /verdict/);
  spotTargetMode = "402";
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: "https://spot.target.fixture/api", claimed_price: 0.001 } } };
  const free = await rpc(call, { envo: e });
  assert.equal(free.body.result.isError, undefined);
  assert.equal(free.body.result.structuredContent.verdict, "pay");
  assert.match(free.body.result.structuredContent.reason, /^listed \$/);
  assert.equal(free.body.result.structuredContent.quoted_price_usd, undefined);
  const paidNeed = await rpc(call, { envo: e });
  assert.equal(paidNeed.body.result.isError, true);
  assert.match(paidNeed.body.result.content[0].text, /Payment required: \$0\.02 USDC/);
  const health = (await send("/health", { envo: e })).body;
  assert.equal(health.version, VERSION);
  const oa = (await send("/openapi.json", { envo: e })).body;
  assert.ok(oa.paths[SPOT]);
  assert.match(oa.paths[SPOT].get.responses[200].description, /verdict/);
});

test("spot-check price_mismatch → skip; no claimed → pay when challenge ok", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  const mismatch = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.0001&client=withgrokbot-selftest", { envo: e });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.body.verdict, "skip");
  assert.equal(mismatch.body.reason, "price_mismatch");
  assert.equal(mismatch.body.quoted_price_usd, 0.001);
  assert.equal(mismatch.body.claimed_price_usd, 0.0001);
  const noclaim = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(noclaim.status, 200);
  assert.equal(noclaim.body.verdict, "pay");
  assert.equal(noclaim.body.reason, "price_ok");
  assert.equal(noclaim.body.claimed_price_usd, null);
});

test("spot-check aliases: endpoint= and claimed_price_usd= accepted (0.6.3); /v1/skips + /v1/receipts serve", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  const a = await send(SPOT + "?endpoint=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price_usd=0.0001&client=withgrokbot-selftest", { envo: e });
  assert.equal(a.status, 200);
  assert.equal(a.body.verdict, "skip");
  assert.equal(a.body.claimed_price_usd, 0.0001);
  const none = await send(SPOT + "?client=withgrokbot-selftest", { envo: e, headers: { "x-payment": "x" } });
  assert.equal(none.status, 200, "0.26.1: GET with no url (payment header present) = usage/help, HTTP 200");
  assert.deepEqual(Object.keys(none.body), ["error", "field", "example", "example_filled", "free_check", "mistake", "hint", "fixed_example", "docs"]);
  assert.equal(none.body.field, "url");
  assert.ok(none.body.error.startsWith('Missing "url". Example: ') && !none.body.error.includes("\n"));
  const wrong = await send(SPOT + "?link=https://a.fixture/x", { envo: e });
  assert.equal(wrong.status, 400);
  assert.ok(wrong.body.error.includes('unknown param "link"'));
  const bad = await send(SPOT + "?url=notaurl", { envo: e });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, "url");
  assert.ok(bad.body.error.startsWith('Invalid "url"'));
  const badBody = await send(SPOT, { method: "POST", body: "nope", envo: e });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.body.field, "body");
  const put = await send(SPOT, { method: "PUT", envo: e });
  assert.equal(put.status, 400);
  assert.equal(put.body.field, "method");
  const sk = await send("/v1/skips?format=json", { envo: e });
  assert.equal(sk.status, 200);
  assert.ok(sk.body.total_receipts > 0 && sk.body.skips.every((r) => r.verdict === "skip"));
  const one = await send("/v1/receipts/" + sk.body.featured_mismatch.split("/").pop(), { envo: e });
  assert.equal(one.status, 200);
  assert.equal(one.body.verdict, "skip");
});

test("spot-check Bazaar/402 examples match the real paid and free response shapes (0.6.4)", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  facMode = "ok";
  const target = "/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=shape-1";
  const free = await send(target, { envo: e });
  const unpaid = await send(target, { envo: e });
  const paid = await send(target, { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.equal(free.body.access.tier, "free");
  assert.equal(unpaid.status, 402);
  assert.equal(paid.body.access.tier, "paid");
  // 0.50.2: the 402 carries trimmed Bazaar metadata + a docs link; full examples moved to GET .../endpoint-spot-check/docs
  assert.equal(unpaid.body.docs, "https://api.402xagent.com/v1/products/endpoint-spot-check/docs");
  assert.equal(unpaid.body.extensions.bazaar.info.output.docs, unpaid.body.docs);
  const docs = (await send("/v1/products/endpoint-spot-check/docs", { envo: e })).body;
  const bz = docs.bazaar;
  const keys = (o) => Object.keys(o).sort();
  assert.deepEqual(keys(bz.info.output.example), keys(paid.body), "bazaar example = real paid shape");
  assert.deepEqual(keys(bz.info.output.example.access).filter((k) => k in paid.body.access), keys(bz.info.output.example.access));
  assert.equal(bz.info.output.example.access.tier, "paid");
  assert.deepEqual(keys(bz.info.output.free_example), keys(free.body), "free example = real free shape");
  assert.ok(!("quoted_price_usd" in bz.info.output.free_example), "free example must not show quoted_price");
  assert.deepEqual(keys(docs.paid_example), keys(paid.body));
  assert.deepEqual(keys(docs.free_example), keys(free.body));
  for (const f of docs.paid_fields) assert.ok(f in paid.body && !(f in free.body), f);
  for (const k of bz.schema.properties.output.properties.example.required) assert.ok(k in paid.body, k);
  for (const k of bz.schema.properties.output.properties.free_example.required) assert.ok(k in free.body, k);
  const oa = (await send("/openapi.json", { envo: e })).body;
  const ex = oa.paths[SPOT].get.responses[200].content["application/json"].examples;
  assert.deepEqual(keys(ex.free.value), keys(free.body));
  assert.deepEqual(keys(ex.paid.value), keys(paid.body));
});

test("spot-check paid by our own wallet (payer = payTo) is recorded as self, not outside", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  facMode = "ok";
  const target = "/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=selfpay-1";
  await send(target, { envo: e });
  facPayer = PAY_TO;
  try {
    const paid = await send(target, { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.access.self_test, true);
    const pt = e.points.filter((p) => p.blobs[12] === "paid").pop();
    assert.equal(pt.blobs[5], "self");
    assert.equal(pt.doubles[0], 0);
  } finally {
    facPayer = "0x" + "11".repeat(20);
  }
  const outside = await send(target.replace("selfpay-1", "selfpay-2"), { envo: e });
  const paid2 = await send(target.replace("selfpay-1", "selfpay-2"), { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.equal(outside.status, 200);
  assert.equal(paid2.status, 200);
  assert.equal(paid2.body.access.self_test, undefined);
  assert.equal(e.points.filter((p) => p.blobs[12] === "paid").pop().blobs[5], "");
});

test("first-router pool: allowlisted client gets N free full checks (config-driven), then normal daily free + 402", async () => {
  const e = spotEnv({ SPOT_PARTNER_CLIENTS: "router-abc123:3, bad id:5, other.router:2" });
  spotTargetMode = "402";
  const t = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=Router-ABC123";
  for (let i = 1; i <= 3; i++) {
    const r = await send(t, { envo: e });
    assert.equal(r.status, 200);
    assert.equal(r.body.access.tier, "partner");
    assert.equal(r.body.access.partner_free_total, 3);
    assert.equal(r.body.access.partner_used, i);
    assert.equal(r.body.access.partner_remaining, 3 - i);
    assert.equal(r.body.quoted_price_usd, 0.001, "partner checks are full checks");
    assert.equal(r.body.pay_to, PAY_TO);
    assert.equal(r.body.reason, "price_ok");
  }
  assert.equal(e.points.filter((p) => p.blobs[12] === "partner").length, 3);
  const daily = await send(t, { envo: e });
  assert.equal(daily.body.access.tier, "free", "pool used up: back to the normal 1 free/day");
  const after = await send(t, { envo: e });
  assert.equal(after.status, 402);
  // pools are per id; unlisted ids and malformed entries get nothing
  assert.equal((await send(t.replace("Router-ABC123", "other.router"), { envo: e })).body.access.tier, "partner");
  assert.equal((await send(t.replace("Router-ABC123", "router-abc124"), { envo: e })).body.access.tier, "free");
  const none = spotEnv();
  assert.equal((await send(t, { envo: none })).body.access.tier, "free", "no config, no pool");
});

test("spot-check method=POST probes the target with POST and an empty JSON body; bad method is a 400", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  lastSpotFetchInit = null;
  const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&method=post&client=withgrokbot-selftest", { envo: e });
  assert.equal(r.status, 200);
  assert.equal(lastSpotFetchInit.method, "POST");
  assert.equal(lastSpotFetchInit.body, "{}");
  assert.ok(!Object.keys(lastSpotFetchInit.headers).some((k) => /payment/i.test(k)));
  await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(lastSpotFetchInit.method, "GET");
  const bad = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&method=DELETE", { envo: e });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, "method");
});

test("spot-check expected pay_to / network: mismatches are skip; our crawl's listing is the default expectation", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  const base = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest";
  const ok = await send(base + "&pay_to=" + PAY_TO.toLowerCase() + "&network=eip155:8453", { envo: e });
  assert.equal(ok.body.verdict, "pay");
  assert.equal(ok.body.expected_pay_to, PAY_TO.toLowerCase());
  assert.equal(ok.body.expected_source, "request");
  const wallet = await send(base + "&pay_to=0x" + "ab".repeat(20), { envo: e });
  assert.deepEqual([wallet.body.verdict, wallet.body.reason], ["skip", "pay_to_mismatch"]);
  const net = await send(base + "&network=eip155:84532", { envo: e });
  assert.deepEqual([net.body.verdict, net.body.reason], ["skip", "network_mismatch"]);
  const bad = await send(base + "&pay_to=not%20a%20wallet", { envo: e });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, "pay_to");
  // Crawl listing as the default expectation: a synthetic Base Sepolia listing in CRAWL_KV,
  // while the fixture 402 (https://spot.target.fixture/*) is Base mainnet USDC. Independent of weekly crawl data.
  const ext = "https://spot.target.fixture/sepolia-listing";
  const id = await receiptIdFor(ext);
  const rec = { id, url: ext, listed_pay_to: "0x" + "b1".repeat(20), listed_network: "eip155:84532", claimed_price_usd: 0.001, source_list: "cdp-bazaar", timestamp: "2026-10-07T00:00:00Z" };
  const store = new Map([["c:" + id.slice(0, 2), JSON.stringify({ [id]: rec })]]);
  const kv = { async get(k, o) { const v = store.get(k); return v == null ? null : o && o.type === "json" ? JSON.parse(v) : v; } };
  const listedEnv = spotEnv({ CRAWL_KV: kv });
  const listed = await send(SPOT + "?url=" + encodeURIComponent(ext) + "&client=withgrokbot-selftest", { envo: listedEnv });
  assert.equal(listed.body.verdict, "skip");
  assert.equal(listed.body.reason, "network_mismatch");
  assert.equal(listed.body.expected_network, "eip155:84532");
  assert.equal(listed.body.expected_source, "listing");
  assert.equal(listed.body.claimed_price_usd, 0.001);
  const free = await send(SPOT + "?url=" + encodeURIComponent(ext) + "&client=free-sepolia-1", { envo: listedEnv });
  assert.equal(free.body.access.tier, "free");
  assert.equal(free.body.reason, "listed $0.001, asks for payment on a different network than listed");
});

test("PAY STEP: paid pay verdict returns the exact signable payment; hash commits to it; skip approves nothing", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  const ok = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=withgrokbot-selftest", { envo: e });
  assert.equal(ok.body.verdict, "pay");
  const dl = new Date(Date.parse(ok.body.probe.probed_at) + 300000).toISOString().replace(/\.\d{3}Z$/, "Z");
  assert.deepEqual(ok.body.payment, { network: "eip155:8453", asset: USDC, amount: { atomic: "1000", usd: 0.001 }, pay_to: PAY_TO, deadline: dl, deadline_source: "maxTimeoutSeconds", scheme: "exact", amount_atomic: "1000", amount_usd: 0.001, asset_is_usdc: true });
  assert.equal(ok.body.check_type, "self-checked");
  const h = createHash("sha256").update(["eip155:8453", USDC.toLowerCase(), "1000", PAY_TO.toLowerCase()].join("|")).digest("hex");
  assert.equal(ok.body.payment_terms_sha256, h);
  assert.equal(await termsSha256(ok.body.payment), h);
  const skip = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.0001&client=withgrokbot-selftest", { envo: e });
  assert.equal(skip.body.verdict, "skip");
  assert.equal(skip.body.payment, null);
  assert.equal(skip.body.payment_terms_sha256, null);
  // free tier carries the same hash, never the terms
  const free = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=paystep-free", { envo: e });
  assert.equal(free.body.payment_terms_sha256, h);
  assert.equal(free.body.payment, undefined);
});

test("PAY STEP: picks the accept matching the expectation; non-USDC asset is skip/asset_not_usdc; amount vs claimed", async () => {
  const usdc = { scheme: "exact", network: "eip155:8453", asset: USDC, amount: "10000", payTo: "0x" + "aa".repeat(20), amount_usd: 0.01 };
  const sep = { scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "10000", payTo: "0x" + "bb".repeat(20), amount_usd: 0.01 };
  assert.equal(pickPayment({ accepts: [usdc, sep] }, { network: "eip155:84532" }).pay_to, sep.payTo);
  // 0.27.0 fix: listing names only Base Sepolia, the same seller's 402 also offers Base mainnet USDC -> judge the mainnet offer
  const sepSame = { ...sep, payTo: usdc.payTo };
  for (const exp of [{ network: "eip155:84532" }, { network: "eip155:84532", pay_to: usdc.payTo }]) {
    const pmx = pickPayment({ accepts: [sepSame, usdc] }, exp);
    assert.equal(pmx.network, "eip155:8453");
    assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pmx, { claimed: 0.01 }), { verdict: "pay", reason: "price_ok" });
  }
  assert.equal(pickPayment({ accepts: [sepSame] }, { network: "eip155:84532" }).network, "eip155:84532", "testnet-only 402 unchanged");
  // 0.27.0 fix: within 1% of the listed price is a match (dynamic pricing drift); further is still a mismatch
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pickPayment({ accepts: [{ ...usdc, amount: "1869" }] }, {}), { claimed: 0.001866 }), { verdict: "pay", reason: "price_ok" });
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pickPayment({ accepts: [{ ...usdc, amount: "1890" }] }, {}), { claimed: 0.001866 }), { verdict: "skip", reason: "price_mismatch" });
  const weird = { ...usdc, asset: "0x" + "99".repeat(20) };
  assert.equal(pickPayment({ accepts: [weird, usdc] }, {}).asset, USDC, "prefers the USDC accept when nothing is expected");
  const pm = pickPayment({ accepts: [weird] }, {});
  assert.equal(pm.asset_is_usdc, false);
  assert.equal(pm.amount_usd, null);
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pm, {}), { verdict: "skip", reason: "asset_not_usdc" });
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pickPayment({ accepts: [usdc] }, {}), { claimed: 0.005 }), { verdict: "skip", reason: "price_mismatch" });
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, null, {}), { verdict: "skip", reason: "bad_challenge" });
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pickPayment({ accepts: [sep] }, {}), {}), { verdict: "skip", reason: "network_unsupported" }, "testnets are not supported mainnets");
  const poly = { scheme: "exact", network: "eip155:137", asset: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174", amount: "10000", payTo: "0x" + "cc".repeat(20) }; // bridged USDC.e, not canonical
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pickPayment({ accepts: [poly] }, {}), {}), { verdict: "skip", reason: "asset_not_usdc" });
  assert.deepEqual(applyPayment({ verdict: "pay", reason: "price_ok" }, pickPayment({ accepts: [{ ...poly, asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" }] }, {}), {}), { verdict: "pay", reason: "price_ok" });
  // payment object deadline: validBefore wins, else maxTimeoutSeconds, else 60 s
  const pmB = pickPayment({ accepts: [{ ...usdc, validBefore: 1791651600 }] }, {});
  assert.deepEqual([paymentObject(pmB, "2026-10-10T17:00:00Z").deadline, paymentObject(pmB, "2026-10-10T17:00:00Z").deadline_source], [new Date(1791651600000).toISOString().replace(/\.\d{3}Z$/, "Z"), "validBefore"]);
  assert.deepEqual([paymentObject(pickPayment({ accepts: [usdc] }, {}), "2026-10-10T17:00:00Z").deadline, paymentObject(pickPayment({ accepts: [usdc] }, {}), "2026-10-10T17:00:00Z").deadline_source], ["2026-10-10T17:01:00Z", "default_60s"]);
  assert.equal(pickPayment({ accepts: [{ scheme: "upto", network: "eip155:8453", amount: "1", payTo: "0x1" }] }, {}), null);
});

// In-memory D1 stand-in (prepare/bind/run/first) for the receipts table.
function fakeD1() {
  const rows = [];
  const hist = [];
  const qual = []; // 0.37.0 endpoint_quality
  const comm = []; // 0.46.0 commitments
  const er = []; // 0.46.0 endpoint_reports
  const ops = []; // 0.46.0: every prepared SQL (budget tests)
  const counters = [];
  return {
    rows,
    hist,
    qual,
    comm,
    er,
    ops,
    counters, // 0.48.0 ops counters (paywall_daily / notfound_daily), kept out of the per-route budget `ops`
    prepare(sql) {
      if (/paywall_daily|notfound_daily/.test(sql)) return { bind: (...a) => ({ async run() { counters.push({ sql, a }); return { success: true }; } }) };
      ops.push(sql);
      return {
        bind(...a) {
          return {
            async run() {
              if (/^INSERT OR IGNORE INTO commitments/.test(sql)) { if (!comm.some((c) => c.ref === a[0])) comm.push({ ref: a[0], hkey: a[1], url: a[2], created_at: a[3], expires_at: a[4], digests: a[5], snapshots: a[6], nonces: a[7] }); return { success: true }; }
              if (/^DELETE FROM commitments/.test(sql)) { for (let i = comm.length - 1; i >= 0; i--) if (comm[i].expires_at < a[0]) comm.splice(i, 1); return { success: true }; }
              if (/^INSERT INTO endpoint_reports/.test(sql)) { er.push({ id: a[0], created_at: a[1], body: a[2] }); return { success: true }; }
              if (/^INSERT INTO endpoint_history/.test(sql)) { const k = ["hkey", "observed_at", "http_status", "amount_atomic", "price_usd", "network", "asset", "pay_to", "verdict"]; hist.push(Object.fromEntries(k.map((x, i) => [x, a[i]]))); return { success: true }; }
              if (/^INSERT INTO endpoint_quality/.test(sql)) { const k = ["hkey", "host", "observed_at", "http_status", "content_type", "body_bytes", "schema_declared", "schema_match", "code"]; qual.push(Object.fromEntries(k.map((x, i) => [x, a[i]]))); return { success: true }; }
              if (/^DELETE FROM endpoint_quality/.test(sql)) { const mine = qual.filter((q) => q.hkey === a[0]).sort((x, y) => (x.observed_at < y.observed_at ? 1 : -1)); for (const q of mine.slice(a[2])) qual.splice(qual.indexOf(q), 1); return { success: true }; }
              if (/^DELETE FROM endpoint_history/.test(sql)) { for (let i = hist.length - 1; i >= 0; i--) if (hist[i].hkey === a[0] && hist[i].observed_at < a[1]) hist.splice(i, 1); return { success: true }; }
              if (/^UPDATE spot_receipts SET pub_url/.test(sql)) {
                const r = rows.find((x) => x.id === a[2] && !x.pub_url);
                if (rows.some((x) => x.pub_day === a[1] && x.pub_url === a[0])) throw new Error("UNIQUE pub");
                if (r) Object.assign(r, { pub_url: a[0], pub_day: a[1] });
                return { success: true };
              }
              if (/^INSERT/.test(sql)) { if (rows.some((r) => r.id === a[0])) throw new Error("UNIQUE"); rows.push({ id: a[0], url: a[1], created_at: a[2], verdict: a[3], reason: a[4], check_type: a[5], ref: a[6], norm_key: a[7], probed_at: a[8], body: a[9] }); } return { success: true }; },
            async all() {
              if (/SELECT id, url, created_at, verdict, body FROM spot_receipts WHERE/.test(sql)) {
                const m = /url >= \?/.test(sql) ? (r) => (r.url >= a[0] && r.url < a[1]) || (r.url >= a[2] && r.url < a[3]) : (r) => r.url === a[0] || r.url === a[1];
                return { results: rows.filter(m).sort((x, y) => (x.created_at < y.created_at ? 1 : -1)).slice(0, 25) };
              }
              // 0.37.0 reputation reads
              if (/SELECT url, created_at, verdict FROM spot_receipts WHERE/.test(sql)) return { results: rows.filter((r) => (r.url >= a[0] && r.url < a[1]) || (r.url >= a[2] && r.url < a[3])).sort((x, y) => (x.created_at < y.created_at ? 1 : -1)).slice(0, 500).map(({ url, created_at, verdict }) => ({ url, created_at, verdict })) };
              if (/FROM endpoint_history WHERE hkey IN/.test(sql)) return { results: hist.filter((h) => a.includes(h.hkey)).sort((x, y) => (x.observed_at < y.observed_at ? 1 : -1)).slice(0, 300) };
              if (/FROM endpoint_quality WHERE host = \?/.test(sql)) return { results: qual.filter((q) => q.host === a[0]).sort((x, y) => (x.observed_at < y.observed_at ? 1 : -1)).slice(0, 100) };
              if (/FROM endpoint_history/.test(sql)) return { results: hist.filter((h) => h.hkey === a[0]).sort((x, y) => (x.observed_at < y.observed_at ? 1 : -1)).slice(0, a[1]).map(({ hkey, ...r }) => r) };
              if (/WHERE pub_url IS NOT NULL ORDER BY/.test(sql)) {
                const out = rows.filter((r) => r.pub_url).sort((x, y) => (x.created_at === y.created_at ? (x.id < y.id ? 1 : -1) : x.created_at < y.created_at ? 1 : -1));
                return { results: out.slice(0, a[0]) };
              }
              // SELECT ... WHERE check_type = ? [AND ref = ?] [AND (created_at < ? OR (created_at = ? AND id < ?))] ORDER BY created_at DESC, id DESC LIMIT ?
              let i = 0;
              const type = a[i++];
              const ref = / AND ref = \?/.test(sql) ? a[i++] : null;
              const cur = /created_at < \?/.test(sql) ? [a[i++], a[i++], a[i++]] : null;
              const lim = a[i++];
              let out = rows.filter((r) => r.check_type === type && (ref === null || r.ref === ref));
              if (cur) out = out.filter((r) => r.created_at < cur[0] || (r.created_at === cur[1] && r.id < cur[2]));
              out.sort((x, y) => (x.created_at === y.created_at ? (x.id < y.id ? 1 : -1) : x.created_at < y.created_at ? 1 : -1));
              return { results: out.slice(0, lim) };
            },
            async first() {
              if (/FROM commitments WHERE ref = \?/.test(sql)) return comm.find((c) => c.ref === a[0]) || null;
              if (/FROM endpoint_reports WHERE id = \?/.test(sql)) { const r = er.find((x) => x.id === a[0]); return r ? { body: r.body } : null; }
              if (/FROM endpoint_quality WHERE hkey = \? ORDER BY observed_at DESC LIMIT 1/.test(sql)) return qual.filter((q) => q.hkey === a[0]).sort((x, y) => (x.observed_at < y.observed_at ? 1 : -1))[0] || null;
              if (/MIN\(created_at\) AS first_seen/.test(sql)) { const m = rows.filter((r) => (r.url >= a[0] && r.url < a[1]) || (r.url >= a[2] && r.url < a[3])).map((r) => r.created_at).sort()[0]; return { first_seen: m || null }; }
              if (/COUNT\(\*\) AS n/.test(sql)) {
                const d = rows.filter((r) => r.pub_day === a[2] && r.pub_url);
                const pre = a[1].slice(0, -1);
                return { n: d.length, same: d.filter((r) => r.pub_url === a[0]).length, host: d.filter((r) => r.pub_url.startsWith(pre)).length };
              }
              if (/WHERE id = \?/.test(sql)) return rows.find((r) => r.id === a[0]) || null;
              if (/WHERE norm_key = \?/.test(sql)) return rows.filter((r) => r.norm_key === a[0] && r.probed_at >= a[1]).sort((x, y) => (x.probed_at < y.probed_at ? 1 : -1))[0] || null;
              if (/WHERE url = \?/.test(sql)) return rows.map((r, i) => [r, i]).filter(([r]) => r.url === a[0]).sort(([x, i], [y, j]) => (x.created_at < y.created_at ? 1 : x.created_at > y.created_at ? -1 : /rowid DESC/.test(sql) ? j - i : 0)).map(([r]) => r)[0] || null;
              return null;
            },
          };
        },
      };
    },
  };
}

test("public receipts: every delivered decision is stored; GET by id and by-url are free; no client id stored", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const t = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=rcpt-client-1";
  const free = await send(t, { envo: e });
  assert.match(free.body.receipt_id, /^sc-[0-9a-f]{16}$/);
  assert.equal(free.body.receipt_url, "https://402xagent.com/v1/receipts/" + free.body.receipt_id);
  assert.equal(db.rows.length, 1);
  assert.equal(JSON.parse(db.rows[0].body).client, "rcpt-client-1", "the explicit client param is stored (0.42.3); an IP-derived id never is");
  const unpaid = await send(t, { envo: e });
  assert.equal(unpaid.status, 402);
  assert.equal(db.rows.length, 1, "a 402 (no decision delivered) stores nothing");
  const got = await send("/v1/receipts/" + free.body.receipt_id, { envo: e });
  assert.equal(got.status, 200);
  assert.ok(!("client" in got.body) && !JSON.stringify(got.body).includes("rcpt-client-1"), "receipts never expose the client id publicly");
  assert.equal(got.body.url, "https://spot.target.fixture/api");
  assert.equal(got.body.verdict, "pay");
  assert.equal(got.body.reason, "price_ok");
  assert.match(got.body.checked_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  // 0.24.0: an outside free receipt is redacted (terms + approved payment are the paid check); D1 keeps the full body
  assert.deepEqual(got.body.live_402, { http_status: 402, x402_challenge: true, accepts_count: 1, error: null, free_trial: null });
  assert.equal(got.body.approved_payment, null);
  assert.equal(got.body.access_tier, "free");
  assert.ok(!JSON.stringify(got.body).includes(PAY_TO) && !JSON.stringify(got.body).includes("probe_snapshot"));
  assert.ok(db.rows[0].body.includes(PAY_TO), "stored body stays full (cache + paid view)");
  assert.equal(got.body.payment_terms_sha256, free.body.payment_terms_sha256);
  // a later decision for the same URL becomes the latest
  await new Promise((r) => setTimeout(r, 1100));
  const later = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.0001&client=withgrokbot-selftest", { envo: e });
  const by = await send("/v1/receipts/by-url?url=" + encodeURIComponent("https://spot.target.fixture/api"), { envo: e });
  assert.equal(by.status, 200);
  assert.equal(by.body.latest_live.id, later.body.receipt_id);
  assert.equal(by.body.latest_live.verdict, "skip");
  assert.equal(by.body.latest_crawl, null);
  // crawl-only URL: by-url returns the crawl receipt; unknown: 404 with a check_now link; missing url: 400
  const sk = (await send("/v1/skips?format=json", { envo: e })).body.skips[0];
  const crawl = await send("/v1/receipts/by-url?url=" + encodeURIComponent(sk.url), { envo: e });
  assert.equal(crawl.body.latest_live, null);
  assert.equal(crawl.body.latest_crawl.id, sk.id);
  const none = await send("/v1/receipts/by-url?url=https%3A%2F%2Fnever.fixture%2Fx", { envo: e });
  assert.equal(none.status, 404);
  assert.match(none.body.check_now, /endpoint-spot-check\?url=/);
  assert.equal((await send("/v1/receipts/by-url", { envo: e })).status, 400);
  assert.equal((await send("/v1/receipts/sc-0000000000000000", { envo: e })).status, 404);
  // old crawl ids still resolve
  assert.equal((await send("/v1/receipts/" + sk.id, { envo: e })).status, 200);
  // SSRF-blocked targets: 400, nothing fetched, nothing stored
  const n = db.rows.length;
  assert.equal((await send(SPOT + "?url=" + encodeURIComponent("http://10.0.0.1/") + "&client=withgrokbot-selftest", { envo: e })).status, 400);
  assert.equal(db.rows.length, n);
  // MCP get_receipt
  const m = await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_receipt", arguments: { id: free.body.receipt_id } } }, { envo: e });
  assert.equal(m.body.result.structuredContent.id, free.body.receipt_id);
  const mu = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "get_receipt", arguments: { url: "https://spot.target.fixture/api" } } }, { envo: e });
  assert.equal(mu.body.result.structuredContent.latest_live.id, later.body.receipt_id);
  // 0.72.1: the free receipt read carries the paid_check offer: top-level on the unsigned by-url wrapper; beside (not inside) a signed receipt
  { const { paidCheckBlock: pcb } = await import("../worker/src/paidcheck.js");
    assert.deepEqual(mu.body.result.structuredContent.paid_check, pcb("https://spot.target.fixture/api"), "by-url offer");
    assert.ok(!("paid_check" in m.body.result.structuredContent), "a signed receipt is not modified");
    assert.deepEqual(m.body.result._meta.paid_check, pcb(m.body.result.structuredContent.url), "offer beside the receipt");
    assert.deepEqual(JSON.parse(m.body.result.content[1].text), { paid_check: pcb(m.body.result.structuredContent.url) });
    const mc = await rpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "get_receipt", arguments: { id: sk.id } } }, { envo: e });
    assert.ok(!("paid_check" in mc.body.result.structuredContent), "crawl receipt body untouched");
    assert.deepEqual(mc.body.result._meta.paid_check, pcb(mc.body.result.structuredContent.url), "crawl receipt offer"); }
  // 0.73.0 (review of 0.72.1): the signed case for real. Sign a live receipt with a test key, read it through MCP get_receipt by id, and run the
  // repo's own verifier (ed25519 over JCS of the receipt minus `signature`) on structuredContent. The offer is beside the receipt (_meta), never inside.
  { const { generateKeyPairSync } = await import("node:crypto");
    const SG = await import("../worker/src/sign.js"); const { verifierCore: vcore } = await import("../worker/src/verify-core.js"); const { paidCheckBlock: pcb2 } = await import("../worker/src/paidcheck.js");
    const { privateKey: sk2 } = generateKeyPairSync("ed25519"); const jwk2 = { ...sk2.export({ format: "jwk" }), kid: "test-sig-mcp-0721" };
    SG._addTestKey({ kid: jwk2.kid, x: jwk2.x }); SG._resetSigner();
    const db2 = fakeD1(), e2 = spotEnv({ RECEIPTS_DB: db2, RECEIPT_SIGNING_KEY: JSON.stringify(jwk2) });
    spotTargetMode = "402";
    const made = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=mcp-signed-1", { envo: e2 });
    assert.equal(made.status, 200);
    const sm = await rpc({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "get_receipt", arguments: { id: made.body.receipt_id } } }, { envo: e2 });
    const rcpt = sm.body.result.structuredContent;
    assert.equal(rcpt.kid, jwk2.kid, "the receipt is signed"); assert.match(rcpt.signature, /^[A-Za-z0-9_-]{86}$/);
    const V2 = vcore([{ kid: jwk2.kid, x: jwk2.x }]);
    for (const o of [{}, { forceFallback: true }]) { const v = await V2.verifyReceipt(rcpt, o); assert.equal(v.status, "valid", "ed25519 verify on structuredContent: " + JSON.stringify(v).slice(0, 200)); }
    assert.ok(!("paid_check" in rcpt), "no offer inside the signed receipt");
    assert.deepEqual(sm.body.result._meta.paid_check, pcb2(rcpt.url), "offer present in _meta");
    assert.equal((await V2.verifyReceipt({ ...rcpt, paid_check: sm.body.result._meta.paid_check })).status, "invalid", "an offer put inside the receipt would break the signature, which is why it sits beside it"); }
  const oa = (await send("/openapi.json", { envo: e })).body;
  assert.ok(oa.paths["/v1/receipts/by-url"] && oa.paths["/v1/receipts/{id}"]);
});

test("public receipts: store outage never breaks an answer; no DB -> receipt fields null", async () => {
  const broken = { prepare() { return { bind() { return { run: async () => { throw new Error("D1 down"); }, first: async () => { throw new Error("D1 down"); } }; } }; } };
  const e = spotEnv({ RECEIPTS_DB: broken });
  spotTargetMode = "402";
  const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(r.status, 200);
  assert.equal((await send("/v1/receipts/sc-0000000000000000", { envo: e })).status, 503);
  const n = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest", { envo: spotEnv() });
  assert.equal(n.body.receipt_url, null);
});

test("router tier: allowlisted router pays $0.20 for a 10-check pack ($0.02/check, 0.38.0), one settlement; credits then spent; others unchanged", async () => {
  const e = spotEnv({ SPOT_ROUTER_CLIENTS: "router-test-1", SPOT_PARTNER_CLIENTS: "router-test-1:1" });
  facCalls.length = 0;
  facMode = "ok";
  spotTargetMode = "402";
  const T = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=router-test-1";
  assert.equal((await send(T, { envo: e })).body.access.tier, "partner", "partner pool first");
  assert.equal((await send(T, { envo: e })).body.access.tier, "free", "then the daily free check");
  const unpaid = await send(T, { envo: e });
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.body.accepts[0].amount, "200000");
  assert.match(unpaid.body.error, /buys 10 checks \(\$0\.02\/check\)/);
  assert.match(unpaid.body.pricing, /router tier/);
  const paid = await send(T, { envo: e, headers: { "payment-signature": spotPayment({ amount: "200000" }) } });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.access.tier, "router-pack");
  assert.equal(paid.body.access.credits_added, 9);
  assert.equal(paid.body.access.credits_remaining, 9);
  assert.equal(facCalls.filter((x) => x[0] === "/settle").length, 1);
  for (let i = 8; i >= 0; i--) {
    const r = await send(T, { envo: e });
    assert.equal(r.status, 200);
    assert.equal(r.body.access.tier, "router-prepaid");
    assert.equal(r.body.access.credits_remaining, i);
    assert.equal(r.body.verdict, "pay");
    assert.ok(r.body.payment, "prepaid checks get the full paid shape");
  }
  assert.equal((await send(T, { envo: e })).status, 402, "pack used up -> next pack");
  assert.equal(facCalls.filter((x) => x[0] === "/settle").length, 1, "10 checks, one settlement");
  // a higher signed amount is not accepted on the router tier (exact pack price only)
  assert.equal((await send(T, { envo: e, headers: { "payment-signature": spotPayment({ amount: "250000" }) } })).status, 402);
  // non-router clients pay the flat $0.02
  await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=not-a-router", { envo: e });
  const other = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=not-a-router", { envo: e });
  assert.match(other.body.pricing, /flat \$0\.02/);
});

test("weekly crawl coverage (0.11.0): normUrl matches crawl_probe.py; KV-backed receipts, skip pages, by-url and spot-check listing", async () => {
  const urls = ["HTTPS://Api.X.com:443/a/b/?z=1&a=2#f", "http://x.com", "https://x.com/", "https://u:p@x.com:8443/a//", "https://x.com/a?b", "https://h.fixture/p?x=%2F&&a=1", "not a url"];
  const py = spawnSync("python3", ["-c", "import sys,json;sys.path.insert(0,sys.argv[1]);from crawl_probe import norm_url;print(json.dumps([norm_url(u) for u in json.loads(sys.argv[2])]))", [new URL("../../receipts/scripts", import.meta.url).pathname, new URL("../scripts/weekly-crawl", import.meta.url).pathname].find((d) => existsSync(d + "/crawl_probe.py")), JSON.stringify(urls)], { encoding: "utf8" });
  assert.deepEqual(urls.map(normUrl), JSON.parse(py.stdout), "JS and Python normalizers agree");
  const ext = "https://spot.target.fixture/kv-thing";
  const id = await receiptIdFor(ext + "/");
  assert.equal(id, await receiptIdFor("HTTPS://SPOT.target.fixture:443/kv-thing"));
  const rec = { id, url: ext, verdict: "skip", reason: "payTo differs from listing (0x" + "11".repeat(20) + " listed, 0x" + "22".repeat(20) + " in 402)", listed_pay_to: "0x" + "11".repeat(20), listed_network: "eip155:8453", claimed_price_usd: 0.002, source_list: "agent-tools-cloud", also_listed_in: ["payapi-market"], timestamp: "2026-10-09T20:00:00Z" };
  const store = new Map([["c:" + id.slice(0, 2), JSON.stringify({ [id]: rec })], ["s:2", JSON.stringify([rec])]]);
  const kv = { async get(k, o) { const v = store.get(k); return v == null ? null : o && o.type === "json" ? JSON.parse(v) : v; } };
  const e = spotEnv({ CRAWL_KV: kv });
  const r = await send("/v1/receipts/" + id, { envo: e });
  assert.equal(r.status, 200);
  assert.equal(r.body.url, ext);
  const by = await send("/v1/receipts/by-url?url=" + encodeURIComponent(ext + "/"), { envo: e });
  assert.equal(by.status, 200);
  assert.equal(by.body.latest_crawl.id, id);
  const sk = await send("/v1/skips.json", { envo: e });
  assert.equal(sk.body.endpoints_covered, RECEIPTS_META.endpoints_covered ?? RECEIPTS_META.total);
  assert.ok("new_this_week" in sk.body);
  assert.equal(sk.body.page, 1);
  if ((RECEIPTS_META.skip_pages || 1) >= 2) {
    const p2 = await send("/v1/skips.json?page=2", { envo: e });
    assert.equal(p2.body.page, 2);
    assert.equal(p2.body.skips[0].id, id);
  }
  const hres = await worker.fetch(new Request("https://lookup.fixture/v1/skips", { headers: { accept: "text/html" } }), e.env, { waitUntil() {} });
  const html = await hres.text();
  assert.match(html, /endpoints covered/);
  assert.match(html, /new this week/);
  // the spot-check uses the KV listing as the expectation (pay_to/network) for URLs not in the bundle
  const sc = await send(SPOT + "?url=" + encodeURIComponent(ext) + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(sc.body.expected_source, "listing");
  assert.equal(sc.body.expected_pay_to, rec.listed_pay_to);
  // KV missing or down: no crash
  assert.equal((await send("/v1/receipts/" + id, { envo: spotEnv() })).status, 404);
  const broken = spotEnv({ CRAWL_KV: { get: async () => { throw new Error("kv down"); } } });
  assert.equal((await send("/v1/receipts/" + id, { envo: broken })).status, 404);
});

test("bot tags (0.11.0): scanner, example-param, indexer on lookup + spot; views on pack/skips/receipts/docs are counted", async () => {
  const pts = async (path, o = {}) => {
    const e = spotEnv();
    const req = new Request("https://lookup.fixture" + path, { method: o.method || "GET", headers: { "user-agent": o.ua || "node", "cf-connecting-ip": "203.0.113.9", ...(o.headers || {}) } });
    const waits = [];
    const res = await worker.fetch(req, e.env, { waitUntil(p) { waits.push(p); } });
    await Promise.all(waits);
    return { status: res.status, points: e.points };
  };
  const reason = (r) => r.points.map((p) => p.blobs[5]);
  assert.deepEqual(reason(await pts("/v1/lookup")), ["scanner"]);
  assert.deepEqual(reason(await pts("/v1/lookup/paid")), ["scanner"]);
  assert.deepEqual(reason(await pts(SPOT)), ["scanner"]);
  assert.deepEqual(reason(await pts(SPOT + "?url=" + encodeURIComponent("https://example.com/api/paid"))), ["example-param"]);
  assert.deepEqual(reason(await pts("/v1/lookup?task=web-search&max_price=0.01")), ["example-param"]);
  assert.deepEqual(reason(await pts("/v1/lookup?task=web-search&max_price=0.01&ref=via-cdp")), [""], "an attributed caller is never auto-tagged");
  assert.deepEqual(reason(await pts("/v1/lookup?task=web-search&max_price=0.02", { ua: "PayAI-Bazaar/1.0" })), ["indexer"]);
  assert.deepEqual(reason(await pts(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api"), { ua: "x402-observer/2" })), ["indexer"]);
  assert.deepEqual(reason(await pts(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api"), { ua: "Googlebot/2.1" })), ["crawler"], "spot route now runs the crawler filter");
  const real = await pts(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&ref=via-x402-spotcheck");
  assert.deepEqual(reason(real), [""]);
  assert.equal(real.points[0].blobs[10], "via-x402-spotcheck", "spot ref " + JSON.stringify(real.points[0].blobs));
  for (const [path, access] of [["/v1/skips", "view-skips"], ["/v1/skips.json?page=1", "view-skips"], ["/v1/receipts", "view-receipts"], ["/openapi.json", "view-docs-openapi"], ["/llms.txt", "view-docs-llms"], ["/.well-known/x402", "view-docs-wellknown"], ["/", "view-docs-home"], ["/v1/products/overnight-cos-pack", "view-pack-402"]]) {
    const r = await pts(path);
    assert.equal(r.points.length, 1, path);
    assert.equal(r.points[0].blobs[12], access, path + " " + JSON.stringify(r.points[0].blobs));
  }
  const v = await pts("/v1/skips?ref=via-x402scan", { ua: "Mozilla/5.0" });
  assert.equal(v.points[0].blobs[10], "via-x402scan", JSON.stringify(v.points[0].blobs));
  assert.equal(v.points[0].blobs[5], "");
  // 0.51.2: browser UA without Sec-Fetch-Mode / Sec-CH-UA / Accept-Language on a view = scripted client ("headless")
  const sweep = await pts("/v1/receipts/0000000000", { ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36", headers: { referer: "https://www.google.com/" } });
  assert.equal(sweep.points[0].blobs[5], "headless", JSON.stringify(sweep.points[0].blobs));
  assert.equal(sweep.points[0].blobs[17], "sfm:-|al:0|chua:0");
  const human = await pts("/v1/receipts/0000000000", { ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36", headers: { referer: "https://www.google.com/", "sec-fetch-mode": "navigate", "accept-language": "en-US,en;q=0.9", "sec-ch-ua": '"Chromium";v="130"' } });
  assert.equal(human.points[0].blobs[5], "", "a real browser navigation stays untagged");
  assert.equal(human.points[0].blobs[17], "sfm:navigate|al:1|chua:1");
  const safari = await pts("/v1/receipts/0000000000", { ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1", headers: { "accept-language": "en-GB" } });
  assert.equal(safari.points[0].blobs[5], "", "any one browser header is enough");
  const gb = await pts("/v1/receipts/0000000000", { ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" });
  assert.equal(gb.points[0].blobs[5], "crawler", "real Googlebot keeps its crawler tag");
});

test("guessed Spot-Check paths 308 to /v1/products/endpoint-spot-check with the query; 404 names the spot-check route (0.12.1)", async () => {
  const e = spotEnv();
  for (const p of ["/endpoint-spot-check", "/v1/endpoint-spot-check", "/spot-check", "/v1/spot-check"]) {
    const r = await send(p + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest", { envo: e });
    assert.equal(r.status, 308, p);
    assert.equal(r.headers.get("location"), "https://lookup.fixture/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=withgrokbot-selftest", p);
    assert.equal(r.body.moved_to, r.headers.get("location"));
  }
  const nf = await send("/nope", { envo: e });
  assert.equal(nf.status, 404);
  assert.match(nf.body.spot_check, /\/v1\/products\/endpoint-spot-check\?url=/);
});

test("dry run (0.13.0): free, never signed or paid, always stored; free-tier shape with no approval hash; listable; capped; tagged", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, SPOT_DRY_PER_DAY: "3", SPOT_DRY_PER_IP_DAY: "4" });
  facCalls.length = 0;
  spotTargetMode = "402";
  lastSpotFetchInit = null;
  const u = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001";
  const r = await send(u + "&mode=dry-run&ref=via-agentkit&client=dry-client-1", { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ["access", "check_type", "confidence", "history", "locked", "locked_commitments", "mode", "paid_check", "payment_terms_sha256", "prior_checks", "quality", "reason", "reason_code", "receipt_id", "receipt_url", "reputation", "verdict"]);
  assert.equal(r.body.prior_checks, "https://402xagent.com/v1/skips");
  assert.equal(r.body.mode, "dry-run");
  assert.equal(r.body.verdict, "pay");
  assert.equal(r.body.reason, "listed $0.001, payment request matches the listed price");
  assert.equal(r.body.payment_terms_sha256, null, "a dry run never approves terms");
  assert.equal(r.body.access.tier, "dry-run");
  assert.deepEqual([r.body.access.dry_runs_per_day, r.body.access.dry_runs_used_today, r.body.access.dry_runs_remaining_today], [3, 1, 2]);
  assert.equal(facCalls.length, 0, "nothing verified or settled, even with a payment header");
  const h = lastSpotFetchInit.headers || {};
  assert.ok(!Object.keys(h instanceof Headers ? Object.fromEntries(h.entries()) : h).some((k) => /payment/i.test(k)), "probe carries no payment headers");
  // stored receipt
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].check_type, "dry-run");
  assert.equal(db.rows[0].ref, "via-agentkit");
  const rec = (await send("/v1/receipts/" + r.body.receipt_id, { envo: e })).body;
  assert.equal(rec.check_type, "dry-run");
  assert.equal(rec.url, "https://spot.target.fixture/api");
  assert.deepEqual(rec.listing, { source: "request" }); // 0.24.0: outside dry runs are redacted
  assert.deepEqual(rec.live_demand, { http_status: 402, x402_challenge: true, schemes: ["exact"] });
  assert.deepEqual([rec.verdict, rec.reason, rec.ref, rec.caller, rec.approved_payment, rec.payment_terms_sha256], ["pay", "price_ok", "via-agentkit", "via-agentkit", null, null]);
  assert.match(rec.checked_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(!db.rows[0].body.includes("203.0.113"), "no IP in the receipt"); assert.equal(JSON.parse(db.rows[0].body).client, "dry-client-1", "0.42.3: explicit client recorded");
  // ref=dry-run-<caller> alias; a 200-with-trial target records what it returned
  await new Promise((res) => setTimeout(res, 1100)); // receipts sort by second-resolution checked_at
  spotTargetMode = "trial";
  const a = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/t") + "&ref=dry-run-bot-a", { envo: e });
  assert.deepEqual([a.body.mode, a.body.verdict], ["dry-run", "recheck"]);
  const ra = (await send("/v1/receipts/" + a.body.receipt_id, { envo: e })).body;
  assert.deepEqual(ra.live_demand, { http_status: 200, x402_challenge: false, free_trial: { active: true, remaining: 3 }, error: null });
  assert.deepEqual([ra.ref, ra.caller, ra.listing], ["dry-run-bot-a", "bot-a", null]);
  // exempt self-test client: check_type self-checked
  spotTargetMode = "402";
  const live = await send(u + "&client=withgrokbot-selftest&ref=via-cdp", { envo: e });
  assert.equal(live.body.access.tier, "exempt");
  assert.equal((await send("/v1/receipts/" + live.body.receipt_id, { envo: e })).body.check_type, "self-checked");
  // listing + filter + cursor
  const l1 = await send("/v1/receipts?type=dry-run&limit=1", { envo: e });
  assert.equal(l1.status, 200);
  assert.equal(l1.body.count, 1);
  assert.equal(l1.body.receipts[0].id, a.body.receipt_id, "newest first");
  assert.ok(l1.body.next_cursor);
  const l2 = await send("/v1/receipts?type=dry-run&limit=1&cursor=" + l1.body.next_cursor, { envo: e });
  assert.deepEqual([l2.body.receipts[0].id, l2.body.next_cursor], [r.body.receipt_id, null]);
  assert.deepEqual((await send("/v1/receipts?type=dry-run&ref=dry-run-bot-a", { envo: e })).body.receipts.map((x) => x.id), [a.body.receipt_id]);
  assert.deepEqual((await send("/v1/receipts?type=self-checked", { envo: e })).body.receipts.map((x) => x.id), [live.body.receipt_id]);
  assert.equal((await send("/v1/receipts?type=bogus", { envo: e })).status, 400);
  assert.equal((await send("/v1/receipts?type=dry-run&cursor=zzz", { envo: e })).status, 400);
  assert.ok((await send("/v1/receipts", { envo: e })).body.receipts, "plain /v1/receipts is still the crawl listing");
  // cap: 3 per caller (ref), then 429 without probing or storing
  await send(u + "&mode=dry-run&ref=via-agentkit", { envo: e });
  await send(u + "&mode=dry-run&ref=via-agentkit", { envo: e });
  const n = db.rows.length;
  lastSpotFetchInit = null;
  const capped = await send(u + "&mode=dry-run&ref=via-agentkit", { envo: e });
  assert.equal(capped.status, 429);
  assert.match(capped.body.error, /3 per caller/);
  assert.equal(lastSpotFetchInit, null, "capped dry run does not probe");
  assert.equal(db.rows.length, n);
  // per-IP cap across refs (4 per IP: r, bot-a and two more ran from this IP)
  const other = await send(u + "&mode=dry-run&ref=dry-run-rotating-1", { envo: e });
  assert.equal(other.status, 429);
  assert.match(other.body.error, /4 per UTC day from one network/);
  assert.equal((await send(u + "&mode=dry-run&ref=dry-run-rotating-2", { envo: e, ip: "198.51.100.9" })).status, 200, "another network is not capped");
  // bad mode is a 400; no DB -> 503 (dry runs are always stored)
  assert.equal((await send(u + "&mode=fast", { envo: e })).status, 400);
  assert.equal((await send(u + "&mode=dry-run&ref=x1", { envo: spotEnv() })).status, 503);
  // analytics: blob6 + blob13 = dry-run, never qualifying
  const pts = e.points.filter((p) => p.blobs[12].startsWith("dry-run"));
  assert.ok(pts.length >= 5);
  for (const p of pts) { assert.equal(p.blobs[5], "dry-run"); assert.equal(p.doubles[0], 0); }
  assert.ok(e.points.some((p) => p.blobs[12] === "dry-run-capped"));
  // MCP: mode passes through
  const m = await rpc({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: "https://spot.target.fixture/api", mode: "dry-run", ref: "dry-run-mcp-1" } } }, { envo: e, ip: "192.0.2.44" });
  assert.equal(m.body.result.structuredContent.mode, "dry-run");
  // pre-0.13.0 rows read as check_type live
  db.rows.push({ id: "sc-00000000000000aa", url: "https://old.fixture/x", created_at: "2026-10-01T00:00:00Z", verdict: "pay", reason: "price_ok", check_type: "live", ref: null, body: JSON.stringify({ id: "sc-00000000000000aa", check_type: "live spot-check (unpaid probe of the target; never pays it)" }) });
  const old = (await send("/v1/receipts/sc-00000000000000aa", { envo: e })).body;
  assert.deepEqual([old.check_type, old.check_note], ["live", "live spot-check (unpaid probe of the target; never pays it)"]);
  const oa = (await send("/openapi.json", { envo: e })).body;
  assert.ok(oa.paths[SPOT].get.parameters.some((x) => x.name === "mode"));
  assert.ok(oa.paths["/v1/receipts"].get.parameters.some((x) => x.name === "type"));
});

test("determinism (0.14.0): one probe per normalized URL + method for 5 min; consecutive calls agree; every call stored and labelled", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const t = "https://spot.target.fixture/det";
  const first = await send(SPOT + "?url=" + encodeURIComponent(t) + "&client=withgrokbot-selftest", { envo: e });
  spotTargetMode = "trial"; // the target flips (e.g. per-caller trial) ...
  const second = await send(SPOT + "?url=" + encodeURIComponent("HTTPS://SPOT.target.fixture/det/") + "&client=withgrokbot-selftest", { envo: e });
  assert.deepEqual([first.body.verdict, second.body.verdict], ["pay", "pay"], "... but the cached probe keeps the verdict");
  assert.deepEqual([first.body.probe.cached, second.body.probe.cached], [false, true]);
  assert.equal(second.body.probe.probed_at, first.body.probe.probed_at);
  assert.deepEqual(second.body.payment, first.body.payment);
  assert.notEqual(second.body.receipt_id, first.body.receipt_id, "each call gets its own receipt");
  // POST is a different key; an outside caller is labelled dry-run, our self-test client self-checked
  const post = await send(SPOT + "?url=" + encodeURIComponent(t) + "&method=POST&client=outside-1", { envo: e });
  assert.equal(post.body.verdict, "recheck");
  assert.equal(post.body.access.tier, "free");
  const labels = db.rows.map((r) => [r.check_type, JSON.parse(r.body).mode]);
  assert.deepEqual(labels, [["self-checked", "live"], ["self-checked", "live"], ["live", "live"]]); // 0.42.3: a live outside check is labelled live
  // cache window over -> a fresh probe
  const e2 = spotEnv({ RECEIPTS_DB: db, SPOT_PROBE_CACHE_S: "0" });
  const fresh = await send(SPOT + "?url=" + encodeURIComponent(t) + "&client=withgrokbot-selftest", { envo: e2 });
  assert.deepEqual([fresh.body.verdict, fresh.body.reason, fresh.body.probe.cached], ["recheck", "free_trial_active", false]);
  spotTargetMode = "402";
});

test("402xAgent rebrand (0.17.0): every host serves the same API; 402 resource follows the host; links canonical; no old brand", async () => {
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  const hosts = ["https://402xagent.com", "https://api.402xagent.com", "https://payscout.dev", "https://api.payscout.dev", "https://verified-catalog-lookup.withgrokbot.workers.dev"];
  for (const h of hosts) {
    const get = async (p, init = {}) => worker.fetch(new Request(h + p, { headers: { "user-agent": "agent-x/1.0", "cf-connecting-ip": "203.0.113.7", ...(init.headers || {}) }, method: init.method || "GET", body: init.body }), e.env, { waitUntil() {} });
    assert.equal((await (await get("/health")).json()).version, VERSION, h);
    const oaT = await (await get("/openapi.json")).text();
    const oa = JSON.parse(oaT);
    assert.match(oa.info.title, /^402xAgent: /);
    assert.deepEqual(oa.servers.map((s) => s.url), ["https://api.402xagent.com", "https://402xagent.com", "https://verified-catalog-lookup.withgrokbot.workers.dev"], h);
    const pack = await get("/v1/products/overnight-cos-pack", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(pack.status, 402, "POST still gets the 402 on " + h);
    const pr = JSON.parse(Buffer.from(pack.headers.get("payment-required"), "base64").toString());
    assert.equal(pr.resource.url, h + "/v1/products/overnight-cos-pack", "402 resource is the host the client called (signed requirements match there)");
    const sp = await get("/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://seller.fixture/api/x") + "&client=rb-" + hosts.indexOf(h));
    const spT = await sp.text();
    assert.equal(sp.status, 200, h);
    assert.match(String(JSON.parse(spT).receipt_url), /^https:\/\/402xagent\.com\/v1\/receipts\/sc-/, "receipt links are canonical: " + spT.slice(0, 300));
    const llms = await (await get("/llms.txt")).text();
    assert.match(llms, /^# 402xAgent \+ x402 Verified Catalog/);
    const root = await (await get("/", { headers: { accept: "application/json" } })).json();
    assert.equal(root.hosts.home, "https://402xagent.com");
    assert.equal(root.products["endpoint-spot-check"].url, "https://402xagent.com/v1/products/endpoint-spot-check", "route paths unchanged");
    const wk = await (await get("/.well-known/x402")).json();
    assert.ok(wk.resources.every((u) => u.startsWith("https://api.402xagent.com/")));
    assert.match(await (await get("/robots.txt")).text(), /Sitemap: https:\/\/402xagent\.com\/sitemap\.xml/);
    const pubs = [oaT, spT, llms, JSON.stringify(root), JSON.stringify(pr).split(h + "/v1/products/overnight-cos-pack").join("<resource>"), JSON.stringify(wk), await (await get("/v1/skips.json")).text(), await (await get("/v1/receipts")).text()];
    pubs.push(await (await get("/v1/skips")).text(), await (await get("/", { headers: { accept: "text/html" } })).text());
    for (const t of pubs) assert.doesNotMatch(t, /payscout/i, "old brand gone from public copy on " + h + ": " + (t.match(/.{60}payscout.{60}/is) || [""])[0]);
    // 0.18.0: no Spot-Check name in public copy (route path /v1/products/endpoint-spot-check and tool name endpoint_spot_check stay)
    for (const t of pubs) { const c = t.split("endpoint-spot-check").join(""); assert.doesNotMatch(c, /spot[- ]check|formerly/i, "no Spot-Check copy on " + h + ": " + (c.match(/.{60}(spot[- ]check|formerly).{60}/is) || [""])[0]); }
  }
  const m = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { envo: e });
  const names = m.body.result.tools.map((t) => t.name);
  for (const n of ["endpoint_spot_check", "get_receipt", "lookup", "search_catalog", "get_service"]) assert.ok(names.includes(n), "tool name kept: " + n);
  assert.doesNotMatch(JSON.stringify(m.body), /payscout/i);
  assert.doesNotMatch(JSON.stringify(m.body).split("endpoint-spot-check").join(""), /spot[- ]check|formerly/i, "MCP tool copy");
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { envo: e });
  assert.equal(init.body.result.serverInfo.title, "402xAgent + verified x402 catalog");
  const sk = await worker.fetch(new Request("https://402xagent.com/v1/skips", { headers: { accept: "text/html" } }), e.env, { waitUntil() {} });
  const skT = await sk.text();
  assert.match(skT, /<title>Latest skips · 402xAgent<\/title>/); // 0.58.7: the redesigned page (skips-html.js)
  assert.doesNotMatch(skT, /payscout/i);
});

test("receipts stored under an earlier brand are served with the 402xAgent name and a canonical permalink", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  const body = { service: "PayScout (formerly Spot-Check)", id: "sc-00000000000000aa", url: "https://x.fixture/a", check_type: "dry-run", verdict: "pay", reason: "price_ok", permalink: "https://payscout.dev/v1/receipts/sc-00000000000000aa" };
  await db.prepare("INSERT INTO spot_receipts (id, url, created_at, verdict, reason, check_type, ref, norm_key, probed_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(body.id, body.url, "2026-10-10T18:00:00Z", "pay", "price_ok", "dry-run", null, null, null, JSON.stringify(body)).run();
  const r = await worker.fetch(new Request("https://api.402xagent.com/v1/receipts/sc-00000000000000aa"), e.env, { waitUntil() {} });
  const t = await r.text();
  assert.equal(r.status, 200);
  assert.doesNotMatch(t, /payscout|formerly|Spot-Check/i);
  assert.equal(JSON.parse(t).service, "402xAgent");
  assert.equal(JSON.parse(t).permalink, "https://402xagent.com/v1/receipts/sc-00000000000000aa");
});

test("old hosts (0.17.0): browser page views 301 to 402xagent.com; API, x402, MCP, POST and payment retries keep answering", async () => {
  const e = spotEnv();
  const H = "text/html,application/xhtml+xml,*/*;q=0.8";
  const go = (u, init = {}) => worker.fetch(new Request(u, { method: init.method || "GET", headers: init.headers || {}, body: init.body }), e.env, { waitUntil() {} });
  for (const h of ["https://payscout.dev", "https://api.payscout.dev", "https://verified-catalog-lookup.withgrokbot.workers.dev"]) {
    for (const p of ["/", "/v1/skips?page=1", "/llms.txt", "/openapi.json", "/v1/receipts/b5e13e8271"]) {
      const r = await go(h + p, { headers: { accept: H } });
      assert.equal(r.status, 301, h + p);
      assert.equal(r.headers.get("location"), "https://402xagent.com" + p);
    }
    // not redirected: JSON / default Accept, API + x402 + MCP paths, POST, payment retries
    assert.equal((await go(h + "/", { headers: { accept: "application/json" } })).status, 200);
    assert.equal((await go(h + "/v1/skips.json")).status, 200);
    assert.equal((await go(h + "/llms.txt", { headers: { accept: "*/*" } })).status, 200);
    assert.equal((await go(h + "/v1/products/overnight-cos-pack", { headers: { accept: H } })).status, 402);
    assert.equal((await go(h + "/v1/lookup/paid?task=web-search", { headers: { accept: H } })).status, 402);
    assert.equal((await go(h + "/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://seller.fixture/api/x") + "&client=oh-" + h.length, { headers: { accept: H } })).status, 200);
    assert.notEqual((await go(h + "/v1/skips", { headers: { accept: H, "x-payment": "e30=" } })).status, 301);
    const mcp = await go(h + "/mcp", { method: "POST", headers: { accept: "application/json, text/event-stream, text/html", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(mcp.status, 200);
  }
  // the new hosts never redirect
  for (const h of ["https://402xagent.com", "https://api.402xagent.com"]) assert.notEqual((await go(h + "/v1/skips", { headers: { accept: H } })).status, 301);
});

test("landing page (0.17.0): HTML to browsers on 402xagent.com only, real counts, no client ids, JSON elsewhere", async () => {
  const e = spotEnv();
  const go = (h, accept) => worker.fetch(new Request(h + "/?cb=1", { headers: accept ? { accept } : {} }), e.env, { waitUntil() {} });
  const html = await go("https://402xagent.com", "text/html,application/xhtml+xml,*/*;q=0.8");
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type"), /text\/html/);
  const t = await html.text();
  // 0.58.0: the new human landing page (home.js); old 0.18.0 copy assertions moved to its own test below
  for (const re of [/<h1>Ask before your<br>agent <span class="serif">pays\.<\/span><\/h1>/, /og:title" content="402xAgent/, /rel="canonical" href="https:\/\/402xagent.com\/"/, /og:url" content="https:\/\/402xagent.com\/"/, /id="checker"/, /wrapFetchWithPayment<\/span>\(<span class="f">spotCheckFetch/, /href="\/v1\/skips"/, /href="\/docs"/, /href="\/pricing"/])
    assert.match(t, re);
  assert.ok(t.includes(`<div class="proof-num">${RECEIPTS_META.skip.toLocaleString("en-US")}</div>`), "skip count is the real crawl number");
  assert.ok(t.includes(`<div class="proof-num">${RECEIPTS_META.endpoints_covered.toLocaleString("en-US")}</div>`));
  assert.doesNotMatch(t, /payscout|router-ab|client=router|<link rel="stylesheet"|fonts\.googleapis/i, "no old brand, client ids, personal names or external assets");
  assert.deepEqual([...t.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script src="/home.js" defer>'], "one same-origin script, no inline script");
  assert.equal(html.headers.get("content-security-policy"), (await import("../worker/src/tryit.js")).DOCS_CSP);
  assert.equal(html.headers.get("x-content-type-options"), "nosniff");
  assert.match(t, /<meta name="color-scheme" content="light">/);
  assert.match(t, /class="brand-logo" src="\/brand\/logo-light\.png"/);
  assert.match(t, /rel="icon" type="image\/png" href="\/brand\/logo-light\.png"/);
  assert.match(t, /og:image" content="https:\/\/402xagent\.com\/og\.png"/);
  assert.match(t, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(t, /rel="apple-touch-icon"/);
  assert.doesNotMatch(t.split("endpoint-spot-check").join(""), /spot[- ]check|formerly/i);
  for (const [p, ct] of [["/brand/logo-light.png", "image/png"], ["/brand/logo-dark.png", "image/png"], ["/brand/mark-402.png", "image/png"], ["/og.png", "image/png"], ["/favicon.ico", "image/x-icon"], ["/apple-touch-icon.png", "image/png"], ["/brand/favicon-32.png", "image/png"]]) {
    for (const h of ["https://402xagent.com", "https://verified-catalog-lookup.withgrokbot.workers.dev"]) {
      const r = await worker.fetch(new Request(h + p, { headers: { accept: "image/avif,image/webp,*/*" } }), e.env, { waitUntil() {} });
      assert.equal(r.status, 200, h + p);
      assert.equal(r.headers.get("content-type"), ct);
      const b = new Uint8Array(await r.arrayBuffer());
      assert.ok(b.length > 200, p);
      if (ct === "image/png") assert.deepEqual([...b.slice(1, 4)], [80, 78, 71], p + " is a PNG");
    }
  }
  for (const [h, a] of [["https://402xagent.com", "application/json"], ["https://402xagent.com", null], ["https://api.402xagent.com", "text/html,*/*"]]) {
    const r = await go(h, a);
    assert.match(r.headers.get("content-type"), /application\/json/, h + " " + a);
    assert.equal((await r.json()).version, VERSION);
  }
});

test("free check is the front door (0.20.0): 402s point to it, free answers carry prior_checks, docs lead with it", async () => {
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  const FC = "https://api.402xagent.com/v1/products/endpoint-spot-check?url=<endpoint>";
  const get = (u, init = {}) => worker.fetch(new Request(u, { method: init.method || "GET", headers: { "user-agent": "agent-y/1.0", "cf-connecting-ip": "203.0.113.9", ...(init.headers || {}) }, body: init.body }), e.env, { waitUntil() {} });
  const decode = (r) => JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString());
  for (const [u, init] of [["https://api.402xagent.com/v1/lookup/paid?task=web-search&max_price=0.05"], ["https://api.402xagent.com/v1/products/overnight-cos-pack"], ["https://api.402xagent.com/v1/products/overnight-cos-pack", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }]]) {
    const r = await get(u, init);
    assert.equal(r.status, 402, u);
    const b = await r.json(), h = decode(r);
    assert.equal(b.x402Version, 2); assert.ok(Array.isArray(b.accepts) && b.accepts[0].payTo && b.resource.url, "still valid x402 v2");
    assert.equal(b.free_check.url, FC, u);
    assert.ok(b.error.includes("Free check first: " + FC), "error text: " + b.error);
    assert.ok(h.error.includes(FC), "PAYMENT-REQUIRED error text");
    assert.deepEqual(h.accepts, b.accepts);
  }
  // check route after the free quota: 402 names the free check, this endpoint's URL and a dry run that works now
  const T = "https://seller.real/api/x";
  const first = await get("https://api.402xagent.com/v1/products/endpoint-spot-check?url=" + encodeURIComponent(T) + "&client=fd-1");
  assert.equal(first.status, 200);
  const fb = await first.json();
  assert.equal(fb.prior_checks, "https://402xagent.com/v1/skips");
  const second = await get("https://api.402xagent.com/v1/products/endpoint-spot-check?url=" + encodeURIComponent(T) + "&client=fd-1");
  assert.equal(second.status, 402);
  const sb = await second.json();
  assert.ok(sb.error.includes(FC) && /dry-run/.test(sb.error), sb.error);
  assert.equal(sb.free_check.this_endpoint, "https://api.402xagent.com/v1/products/endpoint-spot-check?url=" + encodeURIComponent(T));
  assert.equal(sb.free_check.dry_run_now, sb.free_check.this_endpoint + "&mode=dry-run");
  assert.ok(decode(second).error.includes(FC));
  // free lookup carries prior_checks; paid/exempt shapes untouched
  const fl = await (await get("https://api.402xagent.com/v1/lookup?task=web-search&max_price=0.05&client=fd-2")).json();
  assert.equal(fl.access.tier, "free"); assert.equal(fl.prior_checks, "https://402xagent.com/v1/skips");
  const ex = await (await get("https://api.402xagent.com/v1/lookup?task=web-search&max_price=0.05&client=withgrokbot")).json();
  assert.ok(!("prior_checks" in ex), "exempt answer unchanged");
  // docs lead with the free check
  const llms = await (await get("https://api.402xagent.com/llms.txt")).text();
  assert.ok(llms.split("\n").slice(0, 6).join("\n").includes("Start with the free check: GET " + FC), llms.slice(0, 300));
  assert.ok(llms.indexOf(FC) < llms.indexOf("paid check"));
  const oa = await (await get("https://api.402xagent.com/openapi.json")).json();
  assert.ok(oa.info.description.startsWith("Start free: GET " + FC));
  const wk = await (await get("https://api.402xagent.com/.well-known/x402")).json();
  assert.equal(wk.free_check.url, FC);
  assert.ok(wk.resources.every((x) => typeof x === "string") && wk.payment.x402.networks[0] === "eip155:8453", "parsers' fields unchanged");
  const sj = await (await get("https://api.402xagent.com/v1/skips.json")).json();
  assert.equal(Object.keys(sj)[0], "free_check"); assert.equal(sj.free_check.url, FC);
  const sh = await (await get("https://402xagent.com/v1/skips", { headers: { accept: "text/html" } })).text();
  // 0.58.7: the free check stays first in the page: the shared header's "Run a free check" (/#checker) comes before the
  // counts and the rows; the original free-check box is kept verbatim inside the method <details>.
  assert.ok(sh.indexOf('href="/#checker">Run a free check') > 0 && sh.indexOf('href="/#checker">Run a free check') < sh.indexOf("endpoints covered"));
  const md = sh.indexOf('<details class="sk-method"'); assert.ok(md > 0 && sh.indexOf("Check your endpoint free first") > md && sh.indexOf("Check your endpoint free first") < sh.indexOf("</details>", md));
  const home = await (await get("https://402xagent.com/", { headers: { accept: "text/html" } })).text();
  // 0.58.0: the hero's checker runs the free check (same route as FC) through /home.js
  const hero = home.slice(home.indexOf('<div class="wrap hero">'), home.indexOf('class="hero-note"'));
  assert.ok(hero.includes('id="hc-form"') && hero.includes('id="hc-url"'), "hero holds the free checker");
  assert.ok(FC.includes("/v1/products/endpoint-spot-check?url=") && (await import("../worker/src/home.js")).HOME_JS.includes('fetch("/v1/products/endpoint-spot-check?"'), "checker calls the free check");
});

test("agent-tools.cloud ownership token: per-host config only; unset serves nothing; never redirected", async () => {
  const H = "https://verified-catalog-lookup.withgrokbot.workers.dev";
  const go = (e, u, accept = "text/html,*/*") => worker.fetch(new Request(u, { headers: { accept } }), e.env, { waitUntil() {} });
  const off = spotEnv();
  assert.equal((await go(off, H + "/.well-known/agent-tools-verify.txt")).status, 404);
  assert.ok(!("agentToolsVerify" in (await (await go(off, H + "/.well-known/x402")).json())));
  const tok = "atc_R7xK2mQ9pL4vB8nT6wZ3yF5c";
  const on = spotEnv({ AGENT_TOOLS_VERIFY: JSON.stringify({ "verified-catalog-lookup.withgrokbot.workers.dev": tok }) });
  const f = await go(on, H + "/.well-known/agent-tools-verify.txt");
  assert.equal(f.status, 200);
  assert.equal(await f.text(), tok + "\n");
  const wk = await (await go(on, H + "/.well-known/x402")).json();
  assert.equal(wk.agentToolsVerify, tok);
  assert.ok(Array.isArray(wk.resources) && wk.payment.x402.networks.length === 1, "x402 descriptor otherwise unchanged");
  assert.equal((await go(on, "https://api.402xagent.com/.well-known/agent-tools-verify.txt")).status, 404, "other hosts need their own token");
  assert.ok(!("agentToolsVerify" in (await (await go(on, "https://api.402xagent.com/.well-known/x402")).json())));
  // the real tokens from wrangler.toml: top-level, each only on its own host
  const toml = (await import("node:fs")).readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  const map = JSON.parse(toml.match(/^AGENT_TOOLS_VERIFY = '(.*)'$/m)[1]);
  const real = spotEnv({ AGENT_TOOLS_VERIFY: JSON.stringify(map) });
  assert.deepEqual(Object.keys(map).sort(), ["api.402xagent.com", "verified-catalog-lookup.withgrokbot.workers.dev"]);
  for (const [host, t] of Object.entries(map)) {
    const w = await (await go(real, "https://" + host + "/.well-known/x402", "*/*")).json();
    assert.equal(w.agentToolsVerify, t, host);
    assert.equal(await (await go(real, "https://" + host + "/.well-known/agent-tools-verify.txt")).text(), t + "\n");
    for (const other of ["402xagent.com", "payscout.dev", "api.payscout.dev", ...Object.keys(map).filter((h) => h !== host)]) {
      const o = await (await go(real, "https://" + other + "/.well-known/x402", "*/*")).text();
      assert.ok(!o.includes(t), t + " must not show on " + other);
    }
  }
  const bad = spotEnv({ AGENT_TOOLS_VERIFY: "{not json" });
  assert.equal((await go(bad, H + "/.well-known/agent-tools-verify.txt")).status, 404);
});

test("0.22.0: 400s name the mistake + a copy-pasteable fixed free check; /v1/skips JSON unless Accept text/html; verdict/shape/host analytics", async () => {
  const R = "https://api.402xagent.com/v1/products/endpoint-spot-check";
  const ok = (b) => assert.equal(b.docs, "https://api.402xagent.com/openapi.json");
  const e = spotEnv();
  // bare call -> real example
  let r = await send(SPOT, { envo: e, ua: "node", headers: { "x-payment": "x" } });
  assert.equal(r.status, 200); assert.equal(r.body.mistake, "no_params"); ok(r.body); // 0.26.1: usage/health GET
  assert.deepEqual(r.body.fixed_example, { method: "GET", url: R + "?url=https://api.402rates.com/v1/ping" });
  assert.equal(r.points.at(-1).blobs[16], "no_params"); assert.equal(r.points.at(-1).blobs[17], "GET||");
  assert.equal(r.points.at(-1).blobs[19], "lookup.fixture");
  // cb= alone is not "an unknown param"
  r = await send(SPOT + "?cb=123", { envo: e, headers: { "x-payment": "x" } });
  assert.equal(r.body.mistake, "no_params"); assert.ok(!r.body.error.includes('"cb"'));
  // wrong param name -> their value moved to url=, encoded (query string preserved)
  const tv = "https://api.example.org/v1/quote?sym=ETH&n=2";
  r = await send(SPOT + "?link=" + encodeURIComponent(tv), { envo: e });
  assert.equal(r.body.mistake, "wrong_param_name"); assert.match(r.body.hint, /"link"/);
  assert.equal(r.body.fixed_example.url, R + "?url=" + encodeURIComponent(tv));
  assert.equal(new URL(r.body.fixed_example.url).searchParams.get("url"), tv);
  assert.equal(r.points.at(-1).blobs[17], "GET||link");
  // no scheme -> https:// added
  r = await send(SPOT + "?url=api.example.org/v1/ping", { envo: e });
  assert.equal(r.body.mistake, "url_missing_scheme"); assert.equal(r.body.fixed_example.url, R + "?url=" + encodeURIComponent("https://api.example.org/v1/ping"));
  r = await send(SPOT + "?url=notaurl", { envo: e });
  assert.equal(r.body.mistake, "url_not_http"); assert.equal(r.body.fixed_example.url, R + "?url=https://api.402rates.com/v1/ping");
  // POST JSON wrong field -> right JSON body
  r = await send(SPOT, { envo: e, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target_url: "https://api.example.org/x" }) });
  assert.equal(r.body.mistake, "post_wrong_field");
  assert.deepEqual(r.body.fixed_example, { method: "POST", url: R, headers: { "content-type": "application/json" }, body: { url: "https://api.example.org/x" } });
  assert.equal(r.points.at(-1).blobs[17], "POST|application/json|body:target_url");
  // POST form body -> JSON body with their value
  r = await send(SPOT, { envo: e, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "url=" + encodeURIComponent("https://api.example.org/y") });
  assert.equal(r.body.mistake, "post_form_body"); assert.deepEqual(r.body.fixed_example.body, { url: "https://api.example.org/y" });
  r = await send(SPOT, { envo: e, method: "POST", headers: { "content-type": "application/json", "x-payment": "x" }, body: "{}" });
  assert.equal(r.body.mistake, "no_params"); assert.equal(r.body.fixed_example.method, "POST");
  r = await send(SPOT + "?url=https://a.fixture/x&claimed_price=abc", { envo: e });
  assert.equal(r.body.mistake, "bad_claimed_price"); assert.equal(r.body.fixed_example.url, R + "?url=" + encodeURIComponent("https://a.fixture/x"));
  r = await send(SPOT, { envo: e, method: "PUT" });
  assert.equal(r.body.mistake, "http_method");
  // verdict mix + unencoded inner query logged on a 200 (answer unchanged)
  spotTargetMode = "402";
  const e2 = spotEnv({ RECEIPTS_DB: fakeD1() });
  r = await send(SPOT + "?url=https://spot.target.fixture/api?a=1&b=2&client=withgrokbot-selftest", { envo: e2 });
  assert.equal(r.status, 200);
  const p = r.points.at(-1);
  assert.equal(p.blobs[18], r.body.verdict); assert.ok(["pay", "skip", "recheck"].includes(p.blobs[18]));
  assert.equal(p.blobs[16], "url_query_unencoded"); assert.equal(p.blobs[17], "GET||b,client,url");
  // dry runs carry the verdict too
  r = await send(SPOT + "?mode=dry-run&url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=someone", { envo: e2 });
  assert.equal(r.status, 200); assert.equal(e2.points.at(-1).blobs[18], r.body.verdict);
  // host blob on views (funnel)
  const e3 = spotEnv();
  const wu = [];
  await worker.fetch(new Request("https://402xagent.com/", { headers: { accept: "text/html", "user-agent": "Mozilla/5.0" } }), e3.env, { waitUntil(p) { wu.push(p); } });
  await Promise.all(wu);
  assert.equal(e3.points.at(-1).blobs[12], "view-docs-home"); assert.equal(e3.points.at(-1).blobs[19], "402xagent.com");
  // /v1/skips negotiation
  const sk = async (h, q = "") => worker.fetch(new Request("https://402xagent.com/v1/skips" + q, { headers: h }), e3.env, { waitUntil() {} });
  for (const h of [{ accept: "*/*" }, {}, { accept: "application/json" }, { accept: "text/plain" }]) {
    const x = await sk(h);
    assert.match(x.headers.get("content-type"), /application\/json/, JSON.stringify(h));
    const b = await x.json(); assert.ok(Array.isArray(b.skips) && b.free_check, JSON.stringify(h));
  }
  const br = await sk({ accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
  assert.match(br.headers.get("content-type"), /text\/html/); assert.equal(br.headers.get("vary"), "accept");
  assert.match((await sk({ accept: "text/html" }, "?format=json")).headers.get("content-type"), /application\/json/);
});

test("0.23.0 Solana: SVM 402s read like Base (network, mint, pay_to, scheme, price); same skip rules; devnet = testnet rule; cached", async () => {
  const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", DEV = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", PT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  const chk = (k, extra = "", client = "withgrokbot-selftest") => send(SPOT + "?url=" + encodeURIComponent("https://sol.target.fixture/" + k) + "&client=" + client + extra, { envo: e });
  // good: pay; payment object = network, mint, amount (6 decimals), pay_to, deadline; Solana extras only gained
  const g = await chk("good", "&claimed_price=0.01");
  assert.deepEqual([g.body.verdict, g.body.reason], ["pay", "price_ok"]);
  const dl = new Date(Date.parse(g.body.probe.probed_at) + 60000).toISOString().replace(/\.\d{3}Z$/, "Z");
  assert.deepEqual(g.body.payment, { network: SOL, asset: MINT, amount: { atomic: "10000", usd: 0.01 }, pay_to: PT, deadline: dl, deadline_source: "maxTimeoutSeconds", scheme: "exact", amount_atomic: "10000", amount_usd: 0.01, asset_is_usdc: true, chain: "solana", mint: MINT, decimals: 6, fee_payer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" });
  const rc = (await send("/v1/receipts/" + g.body.receipt_id, { envo: e })).body;
  assert.deepEqual(rc.live_402.accepts[0], { scheme: "exact", network: SOL, asset: MINT, amount_atomic: "10000", pay_to: PT, asset_is_usdc: true, amount_usd: 0.01, chain: "solana", mint: MINT, decimals: 6, fee_payer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" });
  // same URL again: same verdict from the cached probe
  const g2 = await chk("good", "&claimed_price=0.01");
  assert.deepEqual([g2.body.verdict, g2.body.reason, g2.body.probe.cached, g2.body.probe.probed_at], ["pay", "price_ok", true, g.body.probe.probed_at]);
  // v1 name "solana" + maxAmountRequired, listing network given as the CAIP-2 id
  const v1 = await chk("v1", "&network=" + encodeURIComponent(SOL));
  assert.equal(v1.body.verdict, "pay"); assert.equal(v1.body.payment.network, "solana"); assert.equal(v1.body.payment.amount.usd, 0.01);
  // wrong mint (USDT) and a case-changed USDC mint (base58 is case-sensitive)
  assert.deepEqual([(await chk("wrongmint")).body.reason, (await chk("lowermint")).body.reason], ["asset_not_usdc", "asset_not_usdc"]);
  // devnet vs a mainnet listing -> network_mismatch; devnet with no listing -> network_unsupported (same as Base Sepolia)
  assert.deepEqual([(await chk("devnet", "&network=" + encodeURIComponent(SOL))).body.reason], ["network_mismatch"]);
  const dv = await chk("devnet", "&cb=2");
  assert.deepEqual([dv.body.verdict, dv.body.reason], ["skip", "network_unsupported"]);
  const dvr = (await send("/v1/receipts/" + dv.body.receipt_id, { envo: e })).body.live_402.accepts[0];
  assert.deepEqual([dvr.testnet, dvr.asset_is_usdc, dvr.mint], [true, true, "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"]);
  // pay_to mismatch vs the listing, incl. a case-only difference
  assert.equal((await chk("good", "&pay_to=" + "So1anaWa11etXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX")).body.reason, "pay_to_mismatch");
  assert.equal((await chk("good", "&pay_to=" + PT.toLowerCase())).body.reason, "pay_to_mismatch");
  assert.equal((await chk("good", "&pay_to=" + PT + "&network=solana")).body.verdict, "pay");
  // upto: amount is the maximum; price is checked against it
  const up = await chk("upto", "&claimed_price=0.05");
  assert.deepEqual([up.body.verdict, up.body.payment.scheme, up.body.payment.amount_kind, up.body.payment.amount.usd], ["pay", "upto", "max", 0.05]);
  assert.equal((await chk("upto", "&claimed_price=0.01")).body.reason, "price_mismatch");
  // free tier: still only verdict + short reason + prior_checks + receipt link
  const f = await chk("good", "", "sol-free-1");
  assert.equal(f.body.access.tier, "free"); assert.equal(f.body.payment, undefined); assert.equal(f.body.prior_checks, "https://402xagent.com/v1/skips");
  assert.doesNotMatch(JSON.stringify(f.body), /9xQeWvG8|EPjFWdd5|feePayer|fee_payer/);
  // our own rail stays Base USDC
  const pr = await send(SPOT + "?url=" + encodeURIComponent("https://sol.target.fixture/good") + "&client=sol-free-1", { envo: e });
  assert.equal(pr.status, 402); assert.ok(pr.body.accepts.every((a) => a.network === "eip155:8453"));
  // constants match the published @x402/svm SDK when it is installed (SVM_SDK_DIR=<dir with node_modules/@x402/svm>)
  const L = await import("../worker/src/lib.js");
  assert.equal(L.USDC_SOLANA_MAINNET, MINT);
  if (process.env.SVM_SDK_DIR) {
    const { createRequire } = await import("node:module");
    const sdk = createRequire(process.env.SVM_SDK_DIR + "/")("@x402/svm");
    assert.deepEqual([L.SOLANA_MAINNET_CAIP2, L.SOLANA_DEVNET_CAIP2, L.USDC_SOLANA_MAINNET, L.USDC_SOLANA_DEVNET], [sdk.SOLANA_MAINNET_CAIP2, sdk.SOLANA_DEVNET_CAIP2, sdk.USDC_MAINNET_ADDRESS, sdk.USDC_DEVNET_ADDRESS]);
    assert.deepEqual([L.caip("solana"), L.caip("solana-devnet")], [sdk.V1_TO_V2_NETWORK_MAP.solana.toLowerCase(), sdk.V1_TO_V2_NETWORK_MAP["solana-devnet"].toLowerCase()]);
    console.log("  (Solana constants pinned against the installed @x402/svm)");
  }
});

test("0.23.1: upto on Solana only (Base upto-only stays skip/bad_challenge); terms hash: Base pinned, Solana base58 case kept", async () => {
  // Base/EVM regression: an upto-only 402 is exactly as before 0.23.0
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  spotTargetMode = "upto";
  const b = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/upto-only") + "&client=withgrokbot-selftest", { envo: e });
  spotTargetMode = "402";
  assert.deepEqual([b.body.verdict, b.body.reason, b.body.payment, b.body.payment_terms_sha256], ["skip", "bad_challenge", null, null]);
  const br = (await send("/v1/receipts/" + b.body.receipt_id, { envo: e })).body.live_402.accepts[0];
  assert.deepEqual(Object.keys(br).sort(), ["amount_atomic", "asset", "network", "pay_to", "scheme"], "EVM accept rows gain nothing");
  for (const n of ["eip155:8453", "base", "eip155:1", "eip155:84532", "base-sepolia"])
    assert.equal(pickPayment({ accepts: [{ scheme: "upto", network: n, amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "1".repeat(40) }] }, {}), null, n);
  assert.equal(pickPayment({ accepts: [{ scheme: "upto", network: "solana", amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" }] }, {}).amount_kind, "max");
  // v1 names equal the full ids
  const L = await import("../worker/src/lib.js");
  assert.deepEqual([L.caip("solana"), L.caip("solana-devnet"), L.caip("base"), L.caip("base-sepolia")], ["solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp", "solana:etwtrabzayq6imfeykouru166vu2xqa1", "eip155:8453", "eip155:84532"]);
  // Base hash pinned (api.402rates.com/v1/ping, live 2026-10-11 before and after 0.23.1)
  const base = { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount_atomic: "1000", pay_to: "0xf567Cfe0FDb87A1D6Ca330e3f30f0D3DA0F7cb98" };
  assert.equal(await termsSha256(base), "6ddcc14caebdf8cf0f7eb183c0916b2dc2d36500875d99d039c81e4ea5f2844e");
  assert.equal(await termsSha256({ ...base, asset: base.asset.toLowerCase(), pay_to: base.pay_to.toUpperCase().replace("0X", "0x") }), "6ddcc14caebdf8cf0f7eb183c0916b2dc2d36500875d99d039c81e4ea5f2844e", "EVM stays case-insensitive");
  // Solana: mint and pay_to hashed as-is; a case change is a different payment
  const sol = { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount_atomic: "5000", pay_to: "GLu63pRCYrp4BJu5P5ciYKxgeZFW9c8TJ8jWzK3TB9AR" };
  const h = await termsSha256(sol);
  assert.equal(h, createHash("sha256").update("solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp|EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v|5000|GLu63pRCYrp4BJu5P5ciYKxgeZFW9c8TJ8jWzK3TB9AR").digest("hex"));
  assert.notEqual(await termsSha256({ ...sol, asset: sol.asset.toLowerCase() }), h);
  assert.notEqual(await termsSha256({ ...sol, pay_to: sol.pay_to.toLowerCase() }), h);
  // live path: the Solana fixture's free-tier hash is the case-kept one
  const f = await send(SPOT + "?url=" + encodeURIComponent("https://sol.target.fixture/good") + "&client=sol-hash-1", { envo: e });
  assert.equal(f.body.payment_terms_sha256, await termsSha256({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount_atomic: "10000", pay_to: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" }));
});

test("0.24.0: outside free/dry-run receipts redacted in every view; paid/exempt full; query + fragment never stored or shown", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const T = "https://spot.target.fixture/q?api_key=SECRET123&u=me#frag";
  const free = await send(SPOT + "?url=" + encodeURIComponent(T) + "&claimed_price=0.001&client=outside-1", { envo: e });
  assert.equal(free.body.access.tier, "free");
  const row = db.rows.at(-1);
  assert.equal(row.url, "https://spot.target.fixture/q");
  assert.ok(!row.body.includes("SECRET123") && !row.body.includes("frag"), "no query/fragment stored anywhere");
  assert.match(row.norm_key, /^k:[0-9a-f]{64}$/);
  const hide = (o, why) => { const t = JSON.stringify(o); assert.ok(!t.includes(PAY_TO) && !/amount_atomic|probe_snapshot|norm_key|SECRET123/.test(t), why + ": " + t.slice(0, 300)); };
  const one = (await send("/v1/receipts/" + free.body.receipt_id, { envo: e })).body;
  hide(one, "by id");
  assert.deepEqual([one.verdict, one.reason, one.reason_text, one.approved_payment, one.url], ["pay", "price_ok", "payment request matches the listed price", null, "https://spot.target.fixture/q"]);
  assert.match(one.redacted, /paid check/);
  hide((await send("/v1/receipts?type=dry-run", { envo: e })).body, "type list");
  const by = (await send("/v1/receipts/by-url?url=" + encodeURIComponent(T), { envo: e })).body;
  assert.equal(by.latest_live.id, free.body.receipt_id, "by-url finds it with the query stripped");
  hide(by.latest_live, "by-url");
  // the cache still works on the hashed key; another query is another key
  const ex = await send(SPOT + "?url=" + encodeURIComponent(T) + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(ex.body.probe.cached, true);
  const ex2 = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/q?api_key=OTHER") + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(ex2.body.probe.cached, false);
  // exempt/self receipt stays full
  const full = (await send("/v1/receipts/" + ex.body.receipt_id, { envo: e })).body;
  assert.equal(full.live_402.accepts[0].pay_to, PAY_TO); assert.equal(full.approved_payment.pay_to, PAY_TO); assert.equal(full.redacted, undefined);
  assert.equal(full.url, "https://spot.target.fixture/q");
  // paid / router-prepaid full; legacy rows without a tier: full only when self
  const { redactReceipt } = await import("../worker/src/lib.js");
  const body = JSON.parse(db.rows.find((r) => r.id === free.body.receipt_id).body);
  for (const tier of ["paid", "router-prepaid"]) assert.deepEqual(redactReceipt({ ...body, access_tier: tier }), { ...body, access_tier: tier });
  const legacy = { ...body, access_tier: undefined, check_type: "live" };
  assert.equal(redactReceipt(legacy).approved_payment, null);
  assert.equal(redactReceipt({ ...legacy, caller: "self-test" }).approved_payment.pay_to, PAY_TO);
  // MCP receipt reads go through the same view
  const m = await send("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_receipt", arguments: { id: free.body.receipt_id } } }), envo: e });
  if (m.body && m.body.result && !m.body.result.isError) assert.ok(!JSON.stringify(m.body).includes(PAY_TO), "mcp view redacted");
});

test("0.25.0: recent_checks in /v1/skips.json: outside free checks only, URL path only, no price/terms; deduped; capped", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  let n = 0;
  const chk = (u, extra = "", o = {}) => send(SPOT + "?url=" + encodeURIComponent(u) + "&claimed_price=0.001" + (extra.includes("client=") ? "" : "&client=outside-" + ++n) + extra, { envo: e, ...o });
  const R = "https://api.realx402.dev/v1/quote";
  const a = await chk(R + "?api_key=SECRET999#x");
  assert.equal(a.body.upsell, "Full 402 details (exact payment terms, pay_to, deadline) for this endpoint for $0.02");
  await chk(R); // same URL, same UTC day: deduped
  // not published: junk, tests, bots, secrets
  await chk("https://example.com/api/paid");
  await chk("https://httpbin.org/status/402");
  await chk("https://api.realx402.dev/a", "&client=withgrokbot-selftest");
  await chk("https://api.realx402.dev/b", "&client=wgb-test-1");
  await chk("https://api.realx402.dev/b2", "&client=outside-verify-2"); // 0.25.1: our verification clients
  await chk("https://api.realx402.dev/c", "&ref=via-402xagent-site");
  await chk("https://api.realx402.dev/d", "&mode=dry-run");
  await chk("https://api.realx402.dev/e", "", { ua: "PayAI-Bazaar-Indexer/1.0" });
  await chk("https://api.realx402.dev/key/abc", "");
  await chk("https://api.realx402.dev/v1/Zx9Qr7Lm2Kp8Vt4Wn6Yb3Hc5", "");
  await chk("https://user:pw@api.realx402.dev/f", "");
  const sk = (await send("/v1/skips.json", { envo: e })).body;
  assert.ok(Array.isArray(sk.skips) && "endpoints_covered" in sk, "existing structure unchanged");
  assert.equal(sk.recent_checks.length, 1, JSON.stringify(sk.recent_checks));
  const x = sk.recent_checks[0];
  assert.deepEqual(Object.keys(x), ["url", "verdict", "reason", "checked_at", "receipt_url", "caller", "reason_code", "terms_age_hours", "terms_stale"]); // 0.54.0: + terms age on pay entries; 0.55.0: + reason_code
  assert.equal(x.terms_stale, false);
  assert.deepEqual([x.url, x.verdict, x.reason, x.caller, x.receipt_url], [R, "pay", "payment request matches the listed price", "outside", "https://402xagent.com/v1/receipts/" + a.body.receipt_id]);
  assert.match(x.checked_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const txt = JSON.stringify(sk.recent_checks);
  assert.ok(!/SECRET999|0\.001|\$|0x[0-9a-fA-F]{40}|sha256|eip155/.test(txt), txt);
  // the linked receipt is the redacted view
  const rc = (await send("/v1/receipts/" + a.body.receipt_id, { envo: e })).body;
  assert.equal(rc.approved_payment, null); assert.ok(rc.redacted);
  // per-host cap: 5 per host per UTC day
  for (let i = 0; i < 7; i++) await chk("https://other.realx402.dev/p" + i);
  const sk2 = (await send("/v1/skips?format=json", { envo: e })).body.recent_checks;
  assert.equal(sk2.filter((r) => r.url.startsWith("https://other.realx402.dev/")).length, 5);
  // recheck verdicts count too; the free answer is otherwise unchanged
  spotTargetMode = "timeout";
  const t = await chk("https://api.realx402.dev/slow");
  spotTargetMode = "402";
  assert.equal(t.body.verdict, "recheck");
  assert.ok((await send("/v1/skips.json", { envo: e })).body.recent_checks.some((r) => r.url === "https://api.realx402.dev/slow" && r.verdict === "recheck"));
  // 0.25.1: a row retagged self-checked stays listed with caller "self-checked"
  const row = db.rows.find((r) => r.id === a.body.receipt_id); row.check_type = "self-checked";
  assert.equal((await send("/v1/skips.json", { envo: e })).body.recent_checks.find((r) => r.receipt_url.endsWith(a.body.receipt_id)).caller, "self-checked");
  row.check_type = "dry-run";
  // unit: URL privacy rules
  const { publicUrl, secretLike } = await import("../worker/src/recent.js");
  assert.equal(publicUrl("https://API.Real.dev:8443/a/b/?q=1#f"), "https://api.real.dev:8443/a/b");
  for (const bad of ["https://u@x.dev/a", "http://10.0.0.1/a", "https://x.dev/t/eyJhbGciOiJIUzI1NiJ9.e30.x", "https://x.dev/sk_live_abcdef123456", "https://x.dev/" + "a1".repeat(20), "https://x.dev/token/abc", "https://localhost/a", "https://foo.example.org/a"])
    assert.equal(publicUrl(bad), null, bad);
  assert.equal(secretLike("v1"), false); assert.equal(secretLike("polymarket-positions"), false);
});

test("0.26.0: /bazaar: daily cron checks Bazaar results as self-checked, redacted receipts, no query strings, off switch", async () => {
  const db = fakeD1();
  const store = new Map();
  const kv = { get: async (k, t) => (store.has(k) ? (t === "json" ? JSON.parse(store.get(k)) : store.get(k)) : null), put: async (k, v) => { store.set(k, v); } };
  const e = spotEnv({ RECEIPTS_DB: db, CRAWL_KV: kv });
  spotTargetMode = "402";
  const empty = await send("/bazaar.json", { envo: e });
  assert.equal(empty.status, 200); assert.equal(empty.body.rows.length, 0);
  const orig = globalThis.fetch; let searches = 0, other = 0;
  globalThis.fetch = async (u, init) => {
    if (String(u).startsWith("https://api.cdp.coinbase.com/platform/v2/x402/discovery/search")) {
      searches++;
      const q = new URL(String(u)).searchParams.get("query");
      const res = Array.from({ length: 14 }, (_, i) => ({ resource: `https://api.realx402.dev/${q.split(" ")[0]}/${i}?key=SECRET1`, serviceName: "S" + i, extensions: { bazaar: { info: { input: { method: i === 1 ? "POST" : "GET" } } } }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000", payTo: "0x" + "aa".repeat(20) }] }));
      res.push({ resource: "https://example.com/x" }, { resource: "https://api.realx402.dev/p/:address" }, { resource: "https://api.realx402.dev/p/{id}" }, { resource: "https://api.realx402.dev/weather/0" });
      return Response.json({ resources: res });
    }
    other++;
    return orig(u, init);
  };
  try {
    const ctx = { waitUntil() {} };
    let steps = 0;
    do { await worker.scheduled({ scheduledTime: Date.now() }, e.env, ctx); steps++; } while (JSON.parse(store.get("bazaar:v1")).build && steps < 20);
    assert.equal(searches, 3);
    assert.ok(steps <= 6, "steps " + steps);
    other = 0; await worker.scheduled({ scheduledTime: Date.now() }, e.env, ctx);
    assert.equal(searches, 3); assert.equal(other, 0, "idle step makes no subrequests");
  } finally { globalThis.fetch = orig; }
  const j = (await send("/bazaar.json", { envo: e })).body;
  assert.equal(j.rows.length, 42);
  assert.deepEqual(j.queries, ["weather forecast", "crypto token price", "web search"]);
  assert.equal(j.counts.pay + j.counts.skip + j.counts.recheck, 42);
  assert.ok(!JSON.stringify(j).includes("SECRET1") && !JSON.stringify(j).includes("?"), "no query strings");
  assert.ok(j.rows.every((r) => r.receipt_url && r.reason_text && ["pay", "skip", "recheck"].includes(r.verdict)));
  assert.equal(j.rows.find((r) => r.rank === 2).method, "POST");
  // receipts: self-checked, stored as bazaar tier, shown redacted
  const row = db.rows.find((r) => j.rows[0].receipt_url.endsWith(r.id));
  assert.equal(row.check_type, "self-checked"); assert.equal(JSON.parse(row.body).access_tier, "bazaar");
  const rec = (await send("/v1/receipts/" + row.id, { envo: e })).body;
  assert.equal(JSON.stringify(rec).includes("aaaaaaaaaa"), false, "receipt redacted: no pay_to");
  // never in recent_checks
  assert.equal(((await send("/v1/skips.json", { envo: e })).body.recent_checks || []).length, 0);
  // HTML only for browsers
  const html = await worker.fetch(new Request("https://402xagent.com/bazaar", { headers: { accept: "text/html" } }), e.env, { waitUntil() {} });
  assert.match(html.headers.get("content-type"), /text\/html/); assert.match(await html.text(), /Bazaar check/);
  // off switch: route gone, cron does nothing
  const off = spotEnv({ CRAWL_KV: kv, BAZAAR_PAGE: "off" });
  assert.equal((await send("/bazaar.json", { envo: off })).status, 404);
});

test("0.27.0: stale receipts are rechecked on idle cron steps (capped, self-checked, redacted), never on Bazaar steps", async () => {
  const { staleStep, staleCheckUrl, STALE_PER_DAY } = await import("../worker/src/stale.js");
  const now = new Date("2026-10-20T12:00:00Z");
  const old = (d) => new Date(now.getTime() - d * 86400e3).toISOString().replace(/\.\d{3}Z$/, "Z");
  const seen = [];
  const mk = (todayCount, rows) => ({ prepare(sql) { return { bind(...a) { seen.push([sql, a]); return {
    async first() { return { n: todayCount }; },
    async all() { return { results: rows }; } }; } }; } });
  const rows = [
    { url: "https://api.realx402.dev/a", last: old(5), first: old(6), method: "POST", expected: JSON.stringify({ source: "request", claimed_price_usd: 0.01, pay_to: "0x" + "ab".repeat(20), network: "eip155:8453" }) },
    { url: "https://example.com/api/paid", last: old(5), first: old(6), method: "GET", expected: null },
    ...Array.from({ length: 8 }, (_, i) => ({ url: "https://api.realx402.dev/s" + i, last: old(4), first: old(4), method: "GET", expected: JSON.stringify({ source: "listing", claimed_price_usd: 1 }) })),
  ];
  const calls = [];
  const runCheck = async (u) => { calls.push(u); return new Response("{}"); };
  const r = await staleStep({ RECEIPTS_DB: mk(0, rows) }, { now, runCheck, origin: "https://api.402xagent.com" });
  assert.deepEqual([r.did, r.n], ["rechecked", 5]);
  assert.ok(calls.every((u) => /client=withgrokbot-selftest/.test(u) && /ref=stale-recheck/.test(u)));
  assert.ok(!calls.some((u) => u.includes("example.com")), "junk hosts are not rechecked");
  assert.match(calls[0], /method=POST/); assert.match(calls[0], /claimed_price=0.01/); assert.match(calls[0], /pay_to=0x/);
  assert.ok(!/claimed_price/.test(calls[1]), "listing expectations are re-read from the listing, not frozen");
  const [, bind] = seen.find(([q]) => /GROUP BY url/.test(q));
  assert.deepEqual(bind, ["2026-10-17T12:00:00Z", "2026-09-20T12:00:00Z"]);
  calls.length = 0;
  assert.equal((await staleStep({ RECEIPTS_DB: mk(STALE_PER_DAY, rows) }, { now, runCheck, origin: "x" })).did, "cap"); assert.equal(calls.length, 0);
  assert.equal((await staleStep({ RECEIPTS_DB: mk(STALE_PER_DAY - 2, rows) }, { now, runCheck, origin: "x" })).n, 2);
  assert.equal(staleCheckUrl("o", { url: "https://a.dev/x?q=1", method: "GET" }), "o/v1/products/endpoint-spot-check?url=https%3A%2F%2Fa.dev%2Fx%3Fq%3D1&client=withgrokbot-selftest&ref=stale-recheck");
  // a stale-recheck receipt is self-checked, stored as tier "auto", and shown redacted
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const a = await send(SPOT + "?url=" + encodeURIComponent("https://api.realx402.dev/stale1") + "&claimed_price=0.001&client=withgrokbot-selftest&ref=stale-recheck", { envo: e });
  const row = db.rows.find((x) => x.id === a.body.receipt_id);
  assert.equal(row.check_type, "self-checked"); assert.equal(JSON.parse(row.body).access_tier, "auto");
  const rec = (await send("/v1/receipts/" + row.id, { envo: e })).body;
  assert.equal(rec.approved_payment, undefined === rec.approved_payment ? undefined : null);
  assert.ok(!JSON.stringify(rec.live_402 || {}).includes("pay_to\":\"0x"), "redacted receipt");
});

test("0.27.0: pay_to_changed flags a wallet change since the previous receipt for the URL (verdict unchanged)", async () => {
  const { payToChangedFrom } = await import("../worker/src/lib.js");
  const prev = { live_402: { accepts: [{ network: "eip155:8453", pay_to: "0x" + "aa".repeat(20) }, { network: "eip155:84532", pay_to: "0x" + "cc".repeat(20) }] } };
  assert.equal(payToChangedFrom(prev, { network: "eip155:8453", pay_to: "0x" + "AA".repeat(20) }), false);
  assert.equal(payToChangedFrom(prev, { network: "eip155:8453", pay_to: "0x" + "bb".repeat(20) }), true);
  assert.equal(payToChangedFrom(prev, { network: "eip155:137", pay_to: "0x" + "bb".repeat(20) }), null, "other network: nothing to compare");
  assert.equal(payToChangedFrom(null, { network: "eip155:8453", pay_to: "0x1" }), null);
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const U = SPOT + "?url=" + encodeURIComponent("https://api.realx402.dev/ptc") + "&client=withgrokbot-selftest";
  const first = await send(U, { envo: e });
  assert.equal(first.body.pay_to_changed, null);
  const r1 = db.rows.find((x) => x.id === first.body.receipt_id);
  const b = JSON.parse(r1.body); b.live_402.accepts = b.live_402.accepts.map((x) => ({ ...x, pay_to: "0x" + "ee".repeat(20) })); r1.body = JSON.stringify(b);
  r1.norm_key = "stale"; r1.created_at = "2026-01-01T00:00:00Z"; // no probe-cache hit; older than the next receipts
  const second = await send(U, { envo: e });
  assert.equal(second.body.pay_to_changed, true);
  assert.equal(second.body.verdict, first.body.verdict, "flag only");
  assert.equal(JSON.parse(db.rows.find((x) => x.id === second.body.receipt_id).body).previous_receipt_id, r1.id);
  const third = await send(U, { envo: e });
  assert.equal(third.body.pay_to_changed, false);
});

test("0.27.0: a GET that answers 405 is probed once with POST; the 402 from POST is used (false-skip fix)", async () => {
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  spotTargetMode = "postonly";
  try {
    const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/postonly") + "&claimed_price=0.001&client=withgrokbot-selftest", { envo: e });
    assert.equal(r.body.verdict, "pay", JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.probe.method_used, "POST");
    const plain = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/postonly2") + "&claimed_price=0.001&client=withgrokbot-selftest&method=POST", { envo: e });
    assert.equal(plain.body.probe.method_used, undefined, "explicit POST: no retry marker");
  } finally { spotTargetMode = "402"; }
  const r2 = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/normal") + "&claimed_price=0.001&client=withgrokbot-selftest", { envo: e });
  assert.equal(r2.body.probe.method_used, undefined);
});

test("0.39.1: no url + no payment header (GET/HEAD/POST) -> x402 v2 discovery 402 at 20000, same accepts/Bazaar as the paid challenge, Missing url hint, no free check used, nothing written; malformed/misnamed stay 400", async () => {
  const db = fakeD1(); const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const paid = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/disc") + "&client=disc-a", { envo: e, headers: { "x-payment": "" } });
  const before = { rows: db.rows.length, kv: JSON.stringify([...(e.env.KV && e.env.KV.store ? e.env.KV.store : [])]) };
  const pts0 = e.points ? e.points.length : 0;
  for (const [method, init] of [["GET", {}], ["POST", { headers: { "content-type": "application/json" }, body: "{}" }], ["POST", {}]]) {
    const r = await send(SPOT + "?client=disc-b", { envo: e, method, ...init });
    assert.equal(r.status, 402, method + " bare -> 402");
    assert.equal(r.body.x402Version, 2);
    assert.equal(r.body.accepts[0].amount, "20000");
    assert.equal(r.body.discovery, true); assert.match(r.body.error, /Missing url/); assert.ok(r.body.hint.startsWith('Missing "url"'));
    assert.deepEqual(JSON.parse(atob(r.headers.get("payment-required"))).accepts, r.body.accepts);
    const { amount: _a, ...acc } = r.body.accepts[0];
    for (const k of Object.keys(acc)) if (k !== "resource" && k !== "extra") assert.deepEqual(acc[k], paid.body.accepts ? paid.body.accepts[0][k] : acc[k], "accepts." + k);
    if (paid.body.extensions) assert.deepEqual(Object.keys(r.body.extensions || {}), Object.keys(paid.body.extensions));
  }
  const h = await worker.fetch(new Request("https://lookup.fixture" + SPOT, { method: "HEAD" }), e.env, { waitUntil() {} });
  assert.equal(h.status, 402);
  assert.equal(db.rows.length, before.rows, "no D1 write");
  // free quota untouched: disc-b still gets its first free check
  const f = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/disc2") + "&client=disc-b", { envo: e });
  assert.equal(f.status, 200); assert.equal(f.body.access.tier, "free"); assert.equal(f.body.access.free_used_today, 1);
  // with a payment header and no url: old usage answer
  assert.equal((await send(SPOT, { envo: e, headers: { "x-payment": "x" } })).status, 200);
  assert.equal((await send(SPOT + "?url=notaurl", { envo: e })).status, 400, "malformed url");
  assert.equal((await send(SPOT + "?url=api.example.org/v1/ping", { envo: e })).status, 400, "no scheme");
  assert.equal((await send(SPOT, { envo: e, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target_url: "https://a.dev/x" }) })).status, 400, "POST wrong field");
  assert.equal((await send(SPOT + "?link=https://a.fixture/x", { envo: e })).status, 400, "misnamed url param stays 400");
});

test("0.28.0: live price more than 1% BELOW the listing is pay/price_below_listing; above stays skip; stored receipts get a read-time note", async () => {
  const { markPriceRule } = await import("../worker/src/lib.js");
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  spotTargetMode = "402";
  const below = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/below") + "&claimed_price=9&client=withgrokbot-selftest", { envo: e });
  assert.deepEqual([below.body.verdict, below.body.reason], ["pay", "price_below_listing"]);
  assert.ok(below.body.payment && below.body.payment.pay_to, "pay approves the live terms");
  const free = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/below2") + "&claimed_price=9&client=below-free", { envo: e });
  assert.equal(free.body.reason, "listed $9, live price lower than listed");
  const above = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/above") + "&claimed_price=0.0001&client=withgrokbot-selftest", { envo: e });
  assert.deepEqual([above.body.verdict, above.body.reason], ["skip", "price_mismatch"]);
  const within = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/within") + "&claimed_price=" + String(above.body.quoted_price_usd * 1.005) + "&client=withgrokbot-selftest", { envo: e });
  assert.deepEqual([within.body.verdict, within.body.reason], ["pay", "price_ok"]);
  const USDCb = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const old = { verdict: "skip", reason: "price_mismatch", expected: { claimed_price_usd: 0.7, network: "eip155:8453" }, live_402: { accepts: [{ network: "eip155:8453", asset: USDCb, amount_atomic: "54000" }] } };
  assert.equal(markPriceRule(old).current_rule.reason, "price_below_listing");
  assert.equal(markPriceRule(old).verdict, "skip", "stored answer kept");
  assert.equal(markPriceRule({ ...old, live_402: { accepts: [{ network: "eip155:8453", asset: USDCb, amount_atomic: "900000" }] } }).current_rule, undefined, "above listing: no note");
});

test("0.28.1: bazaar cron fails open on KV write errors (quota) and skips the KV read once today's snapshot is live", async () => {
  const { bazaarStep, _resetBazaarIdle } = await import("../worker/src/bazaar.js");
  _resetBazaarIdle();
  const now = new Date("2026-10-13T12:00:00Z");
  let reads = 0;
  const failing = { get: async () => { reads++; return null; }, put: async () => { throw new Error("KV put() limit exceeded for the day"); } };
  const fakeFetch = async () => new Response(JSON.stringify({ items: [{ resource: "https://x.fixture/a", accepts: [] }] }), { headers: { "content-type": "application/json" } });
  const r1 = await bazaarStep({ CRAWL_KV: failing }, { now, fetchImpl: fakeFetch, runCheck: async () => new Response("{}"), origin: "https://o.fixture" });
  assert.ok(["kv-write-failed", "search-empty"].includes(r1.did), "no throw: " + r1.did);
  const live = { get: async () => { reads++; return { live: { day: "2026-10-13" }, build: null }; }, put: async () => {} };
  reads = 0;
  assert.equal((await bazaarStep({ CRAWL_KV: live }, { now, runCheck: null, origin: "" })).did, "idle");
  assert.equal((await bazaarStep({ CRAWL_KV: live }, { now, runCheck: null, origin: "" })).did, "idle");
  assert.equal(reads, 1, "second idle step reads nothing");
  _resetBazaarIdle();
});

test("0.29.0: endpoint history in D1: summary only (no price/wallet), fresh probes recorded, cached not, pruned to 30, drift/stable rules", async () => {
  const { historySummary, recordHistory, observation, HISTORY_KEEP } = await import("../worker/src/history.js");
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, SPOT_PROBE_CACHE_S: "0" });
  spotTargetMode = "402";
  const u = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/hist") + "&client=withgrokbot-selftest";
  const a = await send(u, { envo: e });
  assert.equal(a.body.history.observations, 1);
  assert.equal(a.body.history.drift, null);
  const b = await send(u, { envo: e });
  assert.equal(b.body.history.observations, 2);
  assert.equal(b.body.history.drift, false);
  assert.equal(b.body.history.stable_for_days, 0);
  assert.equal(db.hist.length, 2);
  const free = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/hist") + "&client=hist-free-1", { envo: e });
  assert.deepEqual(Object.keys(free.body.history).sort(), ["days_observed", "drift", "first_seen", "last_changed", "last_checked", "observations", "stable_for_days", "stable_since"]);
  const rec = JSON.parse(db.rows.find((r) => r.id === free.body.receipt_id).body);
  assert.deepEqual(rec.history, free.body.history, "receipt carries the same summary");
  // cached probes are not new observations
  const e2 = spotEnv({ RECEIPTS_DB: db });
  const n0 = db.hist.length;
  await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/hist2") + "&client=withgrokbot-selftest", { envo: e2 });
  await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/hist2") + "&client=withgrokbot-selftest", { envo: e2 });
  assert.equal(db.hist.length, n0 + 1);
  // rules
  const T = (d) => new Date(Date.UTC(2026, 9, d)).toISOString();
  const o = (d, amt, to = "0xA", st = 402) => ({ observed_at: T(d), http_status: st, amount_atomic: amt, network: "eip155:8453", asset: "0xU", pay_to: to });
  const now = new Date(Date.UTC(2026, 9, 13, 12));
  assert.deepEqual(historySummary([o(13, "10"), o(12, null, null, 504), o(5, "10"), o(1, "20")], now), { observations: 4, stable_for_days: 8, stable_since: T(5), last_changed: T(5), drift: false, days_observed: 4, first_seen: "2026-10-01T00:00:00Z", last_checked: "2026-10-13T00:00:00Z" });
  assert.equal(historySummary([o(13, "10", "0xB"), o(12, "10")], now).drift, true);
  assert.equal(historySummary([o(13, "10"), o(1, "10")], now).last_changed, null);
  assert.equal(historySummary([o(13, null, null, 404), o(12, "10")], now).stable_for_days, null, "no terms now: no stability claim");
  // prune
  const db2 = fakeD1();
  for (let i = 0; i < HISTORY_KEEP + 5; i++) await recordHistory({ RECEIPTS_DB: db2 }, "h:x", observation({ http_status: 402 }, { amount_atomic: "1", network: "n", pay_to: "p" }, "pay", new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()), true);
  assert.equal(db2.hist.length, HISTORY_KEEP);
  assert.equal(await recordHistory({ RECEIPTS_DB: { prepare() { throw new Error("down"); } } }, "h:x", {}, true), null, "fails open");
});

test("0.30.0: reason_code + confidence on every verdict; /rules + /rules.json published and linked (llms, OpenAPI, well-known, MCP)", async () => {
  const { REASON_CODES, confidenceFor } = await import("../worker/src/rules.js");
  const raw = async (path) => { const e = meteredEnv(); const r = await worker.fetch(new Request("https://lookup.fixture" + path, { headers: { "user-agent": "agent-x/1.0" } }), e.env, { waitUntil() {} }); return { status: r.status, text: await r.text(), ct: r.headers.get("content-type") }; };
  const rj = await send("/rules.json");
  assert.equal(rj.status, 200);
  const codes = rj.body.reason_codes.map((r) => r.code);
  const oa = (await send("/openapi.json")).body;
  const enumCodes = JSON.stringify(oa).match(/"enum":\["price_ok"[^\]]*\]/)[0].match(/"([a-z_]+)"/g).map((x) => x.slice(1, -1)).filter((x) => x !== "enum");
  for (const c of enumCodes) assert.ok(codes.includes(c), "documented: " + c);
  assert.ok(oa.paths["/rules"] && oa.paths["/rules.json"]);
  const html = await raw("/rules");
  assert.match(html.ct, /text\/html/);
  assert.match(html.text, /price_below_listing/);
  assert.match((await raw("/llms.txt")).text, /\/rules\.json/);
  assert.equal((await send("/.well-known/x402")).body.free_pages.rules, "https://402xagent.com/rules.json");
  const tl = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.match(tl.body.result.tools.find((x) => x.name === "endpoint_spot_check").description, /reason_code.*confidence.*rules\.json/);
  // rules
  assert.equal(confidenceFor({ verdict: "recheck", reason: "timeout" }), "low");
  assert.equal(confidenceFor({ verdict: "pay", reason: "price_ok" }, 0.01), "high");
  assert.equal(confidenceFor({ verdict: "pay", reason: "price_ok" }, null), "medium");
  assert.equal(confidenceFor({ verdict: "pay", reason: "price_ok" }, 0.01, { drift: true }), "medium");
  assert.equal(confidenceFor({ verdict: "skip", reason: "no_paywall" }), "medium");
  assert.equal(confidenceFor({ verdict: "skip", reason: "pay_to_mismatch" }), "high");
  assert.equal(confidenceFor({ verdict: "skip", reason: "something_new" }), "low");
  assert.ok(REASON_CODES.every((r) => ["high", "medium", "low"].includes(r.confidence)));
  // live answers (free, full, dry run) and stored receipts carry them; human reason unchanged
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const u = "?url=" + encodeURIComponent("https://spot.target.fixture/rc") + "&claimed_price=0.001";
  const free = await send(SPOT + u + "&client=rc-free-1", { envo: e });
  assert.equal(free.body.reason_code, "price_ok");
  assert.equal(free.body.confidence, "high");
  assert.match(free.body.reason, /matches/);
  const full = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.deepEqual([full.body.reason, full.body.reason_code, full.body.confidence], ["price_ok", "price_ok", "high"]);
  const dry = await send(SPOT + u + "&client=rc-dry-1&mode=dry-run", { envo: e });
  assert.equal(dry.body.reason_code, "price_ok");
  const rc = await send("/v1/receipts/" + free.body.receipt_id, { envo: e });
  assert.deepEqual([rc.body.reason_code, rc.body.confidence], ["price_ok", "high"]);
  // a pre-0.30 receipt gets the fields on read
  db.rows.push({ id: "sc-00000000000000aa", url: "https://x.fixture/a", created_at: "2026-10-01T00:00:00Z", verdict: "skip", reason: "no_paywall", check_type: "dry-run", body: JSON.stringify({ id: "sc-00000000000000aa", url: "https://x.fixture/a", verdict: "skip", reason: "no_paywall", check_type: "dry-run" }) });
  const old = await send("/v1/receipts/sc-00000000000000aa", { envo: e });
  assert.deepEqual([old.body.reason_code, old.body.confidence], ["no_paywall", "medium"]);
});

test("0.31.0: default free tier is 5 live checks per caller per UTC day, then the 402; dry-run caps unchanged", async () => {
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  delete e.env.SPOT_FREE_PER_DAY;
  spotTargetMode = "402";
  const u = (i) => SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/f" + i) + "&client=five-free-1";
  for (let i = 1; i <= 5; i++) {
    const r = await send(u(i), { envo: e });
    assert.equal(r.status, 200, "free #" + i);
    assert.deepEqual([r.body.access.tier, r.body.access.free_per_day, r.body.access.free_remaining_today], ["free", 5, 5 - i]);
  }
  const sixth = await send(u(6), { envo: e });
  assert.equal(sixth.status, 402);
  assert.match(sixth.body.error, /\(5 per UTC day\)/);
  const other = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/f7") + "&client=five-free-2", { envo: e });
  assert.equal(other.status, 200, "per caller");
  const { spotCfg } = await import("../worker/src/lib.js");
  const c = spotCfg({});
  assert.equal(c.freePerDay, 5);
  assert.equal(c.dryPerDay, spotCfg({ SPOT_FREE_PER_DAY: "1" }).dryPerDay, "dry-run cap independent of the free tier");
});

test("0.32.0: /badge/<host>.svg shows only real current status (pay+fresh = green; skip/stale/none = grey), escapes input, no fetch/no write, links the receipt", async () => {
  const { badgeState, validBadgeHost, pickBadgeRow, badgeSvg } = await import("../worker/src/badge.js");
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db });
  const now = Date.now();
  const iso = (hAgo) => new Date(now - hAgo * 3600000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const add = (id, url, verdict, hAgo, extra = {}) => db.rows.push({ id, url, created_at: iso(hAgo), verdict, reason: "x", check_type: "dry-run", body: JSON.stringify({ id, url, verdict, history: { stable_for_days: 9 }, expected: { source: "listing" }, ...extra }) });
  add("sc-00000000000000b1", "https://good.example.com/api", "pay", 1);
  add("sc-00000000000000b2", "https://old.example.com/api", "pay", 100);
  add("sc-00000000000000b3", "https://bad.example.com/api", "skip", 1);
  add("sc-00000000000000b4", "https://mixed.example.com/a", "pay", 1);
  add("sc-00000000000000b5", "https://mixed.example.com/b", "skip", 2);
  add("sc-00000000000000b6", "https://req.example.com/a", "pay", 1, { expected: { source: "request" } });
  const get = async (p) => { const r = await worker.fetch(new Request("https://lookup.fixture" + p, { redirect: "manual" }), e.env, { waitUntil() {} }); return { status: r.status, text: await r.text(), h: r.headers }; };
  const g = await get("/badge/good.example.com.svg");
  assert.equal(g.status, 200);
  assert.match(g.h.get("content-type"), /image\/svg\+xml/);
  assert.match(g.h.get("cache-control"), /max-age=300/);
  assert.match(g.text, /pay · stable 9 days/);
  assert.match(g.h.get("link"), /sc-00000000000000b1/);
  assert.match((await get("/badge/old.example.com.svg")).text, />stale</);
  assert.match((await get("/badge/bad.example.com.svg")).text, />not verified</);
  assert.match((await get("/badge/none.example.com.svg")).text, />not verified</);
  assert.match((await get("/badge/mixed.example.com.svg")).text, />not verified</, "a fresh skip elsewhere on the host blocks the pass");
  assert.match((await get("/badge/mixed.example.com.svg?path=%2Fa")).text, /pay · stable/);
  assert.match((await get("/badge/req.example.com.svg")).text, />not verified</, "caller-supplied expectations never earn a badge");
  for (const bad of ["/badge/%3Cscript%3E.svg", "/badge/127.0.0.1.svg", "/badge/localhost.svg", "/badge/x.internal.svg", "/badge/a..b.svg"]) {
    const r = await get(bad);
    assert.equal(r.status, 400, bad);
    assert.ok(!/<script/i.test(r.text));
  }
  assert.equal((await get("/badge/good.example.com.svg?path=%2Fa%3Fq")).status, 400);
  const pg = await get("/badge/good.example.com");
  assert.equal(pg.status, 200);
  assert.match(pg.text, /href="https:\/\/402xagent\.com\/v1\/receipts\/sc-00000000000000b1"/);
  assert.match(pg.text, /\[!\[402xAgent status\]/);
  assert.ok(!(await get("/badge/none.example.com")).text.includes("<script"));
  assert.ok(!badgeSvg("a<b", "c&d", "#fff\"").includes("a<b"));
  assert.equal(validBadgeHost("API.Example.com"), "api.example.com");
  assert.equal(badgeState(null).text, "not verified");
  assert.equal(pickBadgeRow([]), null);
  const rc = await send("/v1/receipts/sc-00000000000000b1", { envo: e });
  assert.equal(rc.body.badge.markdown, "[![402xAgent status](https://402xagent.com/badge/good.example.com.svg?path=%2Fapi)](https://402xagent.com/badge/good.example.com?path=%2Fapi)");
  assert.match(rc.body.badge.html, /^<a href="https:\/\/402xagent\.com\/badge\/good\.example\.com\?path=%2Fapi"><img src=/);
});

test("0.33.0: free live checks capped at 25 per network per UTC day across client names (salted hash), 429 + Retry-After; paid/exempt/dry-run unchanged", async () => {
  const { freeIpKey, secondsToUtcMidnight } = await import("../worker/src/lib.js");
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  e.env.CLIENT_SALT = "test-salt";
  e.env.SPOT_FREE_PER_DAY = "5";
  spotTargetMode = "402";
  const ip = "198.51.100.23";
  const go = (cl, i, extra = "") => send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/ip" + i) + "&client=" + cl + extra, { envo: e, ip });
  let n = 0;
  for (let c = 0; c < 5; c++) for (let i = 0; i < 5; i++) { const r = await go("rot-" + c, n++); assert.equal(r.status, 200, "free #" + n); assert.equal(r.body.access.tier, "free"); }
  const overI = n;
  const over = await go("rot-new", n++);
  assert.equal(over.status, 429, "26th free check from one network is 429 even with a fresh client name");
  assert.match(over.body.error, /25 free live checks per UTC day from one network/);
  assert.match(over.body.router_pack.price, /\$0\.20 USDC for 10 checks \(\$0\.02 each\)/);
  assert.deepEqual(over.body.paid_check, paidCheckBlock("https://spot.target.fixture/ip" + overI), "0.77.2: structured paid_check offer");
  const ra = Number(over.headers.get("retry-after"));
  assert.ok(ra > 0 && ra <= 86400 && Math.abs(ra - secondsToUtcMidnight()) < 5);
  assert.ok(!JSON.stringify(over.body).includes(ip));
  // other network still fine; exempt + dry-run unaffected
  assert.equal((await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/o") + "&client=rot-x", { envo: e, ip: "203.0.113.99" })).status, 200);
  assert.equal((await go("withgrokbot-selftest", n++)).status, 200, "self-test exempt");
  assert.equal((await go("rot-dry", n++, "&mode=dry-run")).status, 200, "dry run has its own caps");
  // hash only
  const k = await freeIpKey(new Request("https://x/", { headers: { "cf-connecting-ip": ip } }), { CLIENT_SALT: "test-salt" });
  assert.match(k, /^fip:[0-9a-f]{32}$/);
  assert.ok(!k.includes(ip) && !k.includes("198.51"));
  assert.notEqual(k, await freeIpKey(new Request("https://x/", { headers: { "cf-connecting-ip": ip } }), { CLIENT_SALT: "other" }), "salted");
  assert.ok(!e.points.some((p) => JSON.stringify(p).includes(ip)), "raw IP never in analytics points");
});

test("0.34.0: paid/exempt answers carry the full last-30 history_observations; free answers, dry runs and receipts keep only the summary", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, SPOT_PROBE_CACHE_S: "0" });
  spotTargetMode = "402";
  const u = "?url=" + encodeURIComponent("https://spot.target.fixture/hs");
  await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  const full = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(full.body.history_observations.length, 2);
  const o = full.body.history_observations[0];
  assert.deepEqual(Object.keys(o).sort(), ["amount_atomic", "asset", "http_status", "network", "observed_at", "pay_to", "price_usd"]);
  assert.equal(o.http_status, 402);
  assert.ok(o.pay_to);
  const free = await send(SPOT + u + "&client=hs-free-1", { envo: e });
  assert.equal(free.body.history_observations, undefined);
  assert.ok(!JSON.stringify(free.body).includes(o.pay_to), "free answer never shows the wallet");
  const dry = await send(SPOT + u + "&client=hs-dry-1&mode=dry-run", { envo: e });
  assert.equal(dry.body.history_observations, undefined);
  for (const r of db.rows) assert.ok(!("history_observations" in JSON.parse(r.body)), "receipts keep the summary only");
  const rc = await send("/v1/receipts/" + free.body.receipt_id, { envo: e });
  assert.ok(rc.body.history && rc.body.history_observations === undefined && !JSON.stringify(rc.body.history).includes(o.pay_to));
});

test("0.35.0: /saves behind SAVES_PAGE (off = 404); real listing differences only, no wallets, no query, no templates, no self tests, 30 days", async () => {
  const { liveSave, savesJson } = await import("../worker/src/saves.js");
  const e = spotEnv({ RECEIPTS_DB: fakeD1() });
  assert.equal((await send("/saves.json", { envo: e })).status, 404, "off by default");
  const now = new Date();
  const iso = (d) => new Date(now.getTime() - d * 86400000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "b2".repeat(20);
  const base = (o) => ({ verdict: "skip", checked_at: iso(1), id: "sc-00000000000000c1", url: "https://seller.example.com/api?key=secret", expected: { source: "listing", claimed_price_usd: 0.003, network: "eip155:8453", pay_to: W1 }, live_402: { accepts: [{ network: "eip155:8453", amount_atomic: "15000", pay_to: W2 }] }, ...o });
  const p = liveSave(base({ reason: "price_mismatch" }), now);
  assert.deepEqual([p.endpoint, p.kind, p.what], ["https://seller.example.com/api", "price_higher", "asked $0.015, listed $0.003"]);
  const w = liveSave(base({ reason: "pay_to_mismatch" }), now);
  assert.equal(w.what, "pays a different wallet");
  assert.ok(!JSON.stringify(w).includes(W1) && !JSON.stringify(w).includes(W2));
  assert.match(liveSave(base({ reason: "network_mismatch", live_402: { accepts: [{ network: "eip155:137", amount_atomic: "3000" }] } }), now).what, /asks for payment on eip155:137, listed eip155:8453/);
  assert.equal(liveSave(base({ reason: "price_mismatch", live_402: { accepts: [{ network: "eip155:8453", amount_atomic: "1000" }] } }), now), null, "cheaper is not a save");
  assert.equal(liveSave(base({ reason: "pay_to_mismatch", checked_at: iso(31) }), now), null, "older than 30 days");
  assert.equal(liveSave(base({ reason: "pay_to_mismatch", url: "https://seller.example.com/api/{id}" }), now), null, "path template");
  assert.equal(liveSave(base({ reason: "pay_to_mismatch", caller: "self-test" }), now), null, "our own test");
  assert.equal(liveSave(base({ reason: "pay_to_mismatch", url: "https://api.402xagent.com/x" }), now), null, "our own host");
  assert.equal(liveSave(base({ reason: "pay_to_mismatch", expected: { source: "request" } }), now), null, "caller-typed expectations");
  assert.equal(liveSave(base({ reason: "no_paywall" }), now), null);
  assert.equal(liveSave(base({ reason: "pay_to_mismatch", url: "https://seller.example.com/token/0x" + "c3".repeat(20) }), now), null, "address-like path segment");
  assert.equal(liveSave(base({ reason: "network_mismatch", expected: { source: "listing", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }, live_402: { accepts: [{ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }] } }), now).what, "asks for payment on Solana mainnet, listed Solana devnet");
  // on
  e.env.SAVES_PAGE = "on";
  const r = await send("/saves.json", { envo: e });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.saves) && r.body.count === r.body.saves.length);
  for (const s of r.body.saves.slice(0, 200)) { assert.ok(!/[?#]/.test(s.endpoint)); assert.ok(!/0x[0-9a-fA-F]{40}/.test(JSON.stringify(s)), "no wallet"); }
  const cr = r.body.saves.find((x) => x.source === "crawl");
  if (cr) assert.match(cr.receipt, /\?view=redacted$/);
  const html = await worker.fetch(new Request("https://lookup.fixture/saves"), e.env, { waitUntil() {} });
  assert.match(html.headers.get("content-type"), /text\/html/);
});

test("0.35.2: /saves.json splits live_count and crawl_count; HTML says showing X of Y crawl findings + N live checks", async () => {
  const { savesJson, handleSaves } = await import("../worker/src/saves.js");
  const { SAVES, SAVES_META } = await import("../worker/src/saves-data.js");
  const now = new Date();
  const body = { verdict: "skip", reason: "pay_to_mismatch", checked_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"), id: "sc-00000000000000d1", url: "https://live-only.example.com/api", expected: { source: "listing" }, live_402: { accepts: [] } };
  const db = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [{ body: JSON.stringify(body) }] }) }) }) };
  const j = await savesJson({ RECEIPTS_DB: db }, "https://o.fixture", now);
  assert.equal(j.live_count, 1);
  assert.equal(j.count, j.live_count + j.crawl_count, "count kept as the total");
  assert.equal(j.count, j.saves.length);
  assert.equal(j.crawl_count, j.saves.filter((x) => x.source === "crawl").length);
  assert.ok(j.crawl_count <= SAVES.length);
  assert.equal(j.crawl_total_before_cap, SAVES_META.total);
  const res = await handleSaves(new Request("https://o.fixture/saves"), { SAVES_PAGE: "on", RECEIPTS_DB: db }, new URL("https://o.fixture/saves"), "https://o.fixture");
  const html = await res.text();
  const n = (x) => Number(x).toLocaleString("en-US");
  if (SAVES_META.total > j.crawl_count) assert.ok(html.includes(`showing ${n(j.crawl_count)} of ${n(SAVES_META.total)} crawl findings + 1 live check `), "capped wording");
  else assert.ok(html.includes(`${n(j.crawl_count)} crawl findings + 1 live check `));
  const j0 = await savesJson({}, "https://o.fixture", now);
  assert.equal(j0.live_count, 0);
  assert.equal(j0.count, j0.crawl_count);
});

// 0.36.0: daily re-check. A tiny in-memory stand-in for the D1 statements daily.js uses.
function dailyDb({ fresh = {}, throwAll = false } = {}) {
  const runs = new Map(), queue = new Map(), log = [];
  const run = (sql, a) => {
    log.push(sql);
    if (throwAll) throw new Error("no such table");
    if (/^DELETE FROM daily_queue/.test(sql)) { for (const [k, q] of queue) if (q.day < a[0]) queue.delete(k); return {}; }
    if (/INSERT OR IGNORE INTO daily_runs/.test(sql)) { if (!runs.has(a[0])) runs.set(a[0], { day: a[0], started_at: a[1], total: a[2], finished_at: null, done: 0 }); return {}; }
    if (/INSERT OR IGNORE INTO daily_queue/.test(sql)) { const k = a[0] + " " + a[1]; if (!queue.has(k)) queue.set(k, { day: a[0], url: a[1], method: a[2], host: a[3], done_at: null }); return {}; }
    if (/^SELECT url, method, host FROM daily_queue/.test(sql)) return { results: [...queue.values()].filter((q) => q.day === a[0] && !q.done_at).sort((x, y) => (x.host < y.host ? -1 : 1)).slice(0, a[1]) };
    if (/FROM spot_receipts WHERE url = \?/.test(sql)) return fresh[a[0]] || null;
    if (/^UPDATE daily_queue/.test(sql)) { const q = queue.get(a[3] + " " + a[4]); Object.assign(q, { done_at: a[0], verdict: a[1], receipt_id: a[2] }); return {}; }
    if (/^UPDATE daily_runs/.test(sql)) { const r = runs.get(a[2]); r.finished_at = a[0]; r.done = [...queue.values()].filter((q) => q.day === a[1] && q.done_at).length; return {}; }
    if (/MAX\(finished_at\)/.test(sql)) return { t: [...runs.values()].map((r) => r.finished_at).filter(Boolean).sort().pop() || null };
    throw new Error("unexpected sql " + sql);
  };
  const stmt = (sql, a = []) => ({ bind: (...b) => stmt(sql, b), all: async () => run(sql, a), first: async () => run(sql, a), run: async () => run(sql, a), _x: () => run(sql, a) });
  return { runs, queue, log, prepare: (sql) => stmt(sql), batch: async (list) => list.map((x) => x._x()) };
}

test("0.36.0: daily re-check seeds the 26 badge hosts, checks in capped batches as the exempt self-test client (no payment), skips fresh URLs, writes no KV", async () => {
  const { BADGE_HOSTS, DAILY_BATCH, DAILY_CRON, dailySeed, dailyStep, dailyCheckUrl, lastDailyCheck } = await import("../worker/src/daily.js");
  assert.equal(BADGE_HOSTS.length, 26);
  assert.equal(new Set(BADGE_HOSTS.map((x) => x.host)).size, 26);
  assert.ok(BADGE_HOSTS.every((x) => new URL(x.url).hostname === x.host && !x.url.includes("?")));
  assert.match(DAILY_CRON, /^17 10 \* \* \*$/);
  assert.ok(DAILY_BATCH * 3 <= 30, "~3 subrequests per check stays well under 50");
  const db = dailyDb({ fresh: { [BADGE_HOSTS[0].url]: { id: "sc-fresh", verdict: "pay" } } });
  const t = new Date("2026-10-14T10:17:00Z");
  assert.equal((await dailySeed({ RECEIPTS_DB: db }, { now: t })).n, 26);
  await dailySeed({ RECEIPTS_DB: db }, { now: t }); // idempotent
  assert.equal(db.queue.size, 26);
  const calls = [];
  const runCheck = async (u) => { calls.push(u); return new Response(JSON.stringify({ verdict: "pay", receipt_id: "sc-" + calls.length })); };
  let steps = 0, r;
  do { r = await dailyStep({ RECEIPTS_DB: db }, { now: t, runCheck, origin: "https://api.402xagent.com" }); steps++; assert.ok(steps < 10); if (r.did === "checked") assert.ok(r.n + r.skipped <= DAILY_BATCH); } while (r.did === "checked");
  assert.equal(r.did, "drained");
  assert.equal(steps, Math.ceil(26 / DAILY_BATCH) + 1);
  assert.equal(calls.length, 25, "the URL with a receipt under 20 h old is not probed again");
  assert.ok(calls.every((u) => /^https:\/\/api\.402xagent\.com\/v1\/products\/endpoint-spot-check\?/.test(u) && /client=withgrokbot-selftest/.test(u) && /ref=daily-recheck/.test(u) && !/claimed_price|pay_to|network|mode=paid/.test(u)));
  assert.ok([...db.queue.values()].every((q) => q.done_at && q.verdict === "pay"));
  assert.equal(db.runs.get("2026-10-14").done, 26);
  assert.equal(await lastDailyCheck(db), t.toISOString());
  assert.match(dailyCheckUrl("o", { url: "https://a.dev/x", method: "POST" }), /method=POST/);
  // missing tables (migration not applied yet): fail open, nothing thrown
  const bad = dailyDb({ throwAll: true });
  assert.equal((await dailySeed({ RECEIPTS_DB: bad }, { now: t })).did, "db-error");
  assert.equal((await dailyStep({ RECEIPTS_DB: bad }, { now: t, runCheck, origin: "o" })).did, "none");
  assert.equal(await lastDailyCheck(bad), null);
});

test("0.36.0: scheduled routes the daily cron to the daily queue only; the 20-min cron drains it on idle steps before any stale recheck; KV untouched", async () => {
  const { DAILY_CRON } = await import("../worker/src/daily.js");
  const { _resetBazaarIdle } = await import("../worker/src/bazaar.js");
  const db = dailyDb();
  let kvPuts = 0;
  const today = new Date().toISOString().slice(0, 10);
  const kv = { get: async () => ({ live: { day: today, generated_at: new Date().toISOString(), queries: [], counts: {}, rows: [] }, build: null }), put: async () => { kvPuts++; } };
  const env = { RECEIPTS_DB: db, CRAWL_KV: kv, SPOT_PROBE_CACHE_S: "0" };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("no", { status: 404 });
  try {
    _resetBazaarIdle();
    await worker.scheduled({ cron: DAILY_CRON, scheduledTime: Date.now() }, env, { waitUntil() {} });
    assert.equal(db.queue.size, 26);
    assert.ok(!db.log.some((q) => /stale-recheck|GROUP BY url/.test(q)), "daily trigger never runs the stale step");
    const pend = () => [...db.queue.values()].filter((q) => !q.done_at).length;
    const before = pend();
    assert.ok(before <= 26 - 1);
    await worker.scheduled({ cron: "*/20 * * * *", scheduledTime: Date.now() }, env, { waitUntil() {} });
    assert.ok(pend() < before, "20-min idle step drains the daily queue");
    assert.equal(kvPuts, 0, "no KV writes");
    // off switch: the daily trigger does nothing
    const db2 = dailyDb();
    await worker.scheduled({ cron: DAILY_CRON, scheduledTime: Date.now() }, { ...env, RECEIPTS_DB: db2, DAILY_RECHECK: "off" }, { waitUntil() {} });
    assert.equal(db2.log.length, 0);
  } finally { globalThis.fetch = origFetch; _resetBazaarIdle(); }
});

test("0.36.0: Last checked line + last_checked field on /saves, /saves.json, /bazaar, /bazaar.json and the badge page; wrangler has both crons", async () => {
  const { lastCheckedText } = await import("../worker/src/daily.js");
  assert.equal(lastCheckedText("2026-10-14T10:21:33.000Z"), "Last checked: 2026-10-14 10:21 UTC");
  assert.equal(lastCheckedText(null), "Last checked: pending");
  const { savesJson, handleSaves } = await import("../worker/src/saves.js");
  const db = dailyDb(); db.runs.set("2026-10-14", { day: "2026-10-14", finished_at: "2026-10-14T10:40:00.000Z" });
  const sdb = { prepare: (sql) => /MAX\(finished_at\)/.test(sql) ? db.prepare(sql) : { bind: () => ({ all: async () => ({ results: [] }) }) } };
  const j = await savesJson({ RECEIPTS_DB: sdb }, "https://o.fixture");
  assert.equal(j.last_checked, "2026-10-14T10:40:00.000Z");
  assert.equal((await savesJson({}, "https://o.fixture")).last_checked, null);
  const html = await (await handleSaves(new Request("https://o.fixture/saves"), { SAVES_PAGE: "on", RECEIPTS_DB: sdb }, new URL("https://o.fixture/saves"), "https://o.fixture")).text();
  assert.ok(html.includes('<p class="last-checked">Last checked: 2026-10-14 10:40 UTC</p>'));
  const { bazaarJson, bazaarHtml } = await import("../worker/src/bazaar.js");
  const bj = bazaarJson({ day: "2026-10-14", generated_at: "2026-10-14T01:40:00.000Z", queries: ["q"], counts: { pay: 0, skip: 0, recheck: 0 }, rows: [] }, "https://o.fixture");
  assert.equal(bj.last_checked, "2026-10-14T01:40:00.000Z");
  assert.ok(bazaarHtml(bj).includes("Last checked: 2026-10-14 01:40 UTC"));
  assert.equal(bazaarJson(null, "o").last_checked, null);
  assert.ok(bazaarHtml(bazaarJson(null, "o")).includes("Last checked: pending"));
  const { handleBadge } = await import("../worker/src/badge.js");
  const n = new Date("2026-10-14T12:00:00Z");
  const row = { id: "sc-1", url: "https://h.example.com/x", created_at: "2026-10-14T10:18:00Z", verdict: "pay", body: "{}" };
  const bdb = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [row] }) }) }) };
  const page = await (await handleBadge(new Request("https://o.fixture/badge/h.example.com"), { RECEIPTS_DB: bdb }, new URL("https://o.fixture/badge/h.example.com"), "https://o.fixture", n)).text();
  assert.ok(page.includes("Last checked: 2026-10-14 10:18 UTC"));
  const svg = await handleBadge(new Request("https://o.fixture/badge/h.example.com.svg"), { RECEIPTS_DB: bdb }, new URL("https://o.fixture/badge/h.example.com.svg"), "https://o.fixture", n);
  assert.equal(svg.headers.get("x-402xagent-last-checked"), "2026-10-14T10:18:00Z");
  assert.equal(svg.headers.get("x-402xagent-badge"), "pay");
  const { readFileSync } = await import("node:fs");
  const toml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "worker", "wrangler.toml"), "utf8");
  assert.match(toml, /crons = \["\*\/20 \* \* \* \*", "17 10 \* \* \*", "23 6 \* \* 1", "41 3 \* \* \*"\]/);
  assert.equal(VERSION, "0.80.1");
});

// 0.37.0: response quality + seller reputation (additive only; verdicts and reason codes unchanged)
test("0.37.0 quality: codes from 402 metadata only; schema declared + validated from the challenge's own sample; never changes the verdict", async () => {
  const { qualityMeta, qualityFor, validateSchema, outputSchemaCheck, QUALITY_CODES } = await import("../worker/src/quality.js");
  assert.deepEqual(QUALITY_CODES.map((q) => q.code), ["quality_ok", "quality_unverified", "quality_bad_content_type", "quality_schema_mismatch", "quality_bad_status", "quality_unreachable"]);
  assert.equal(validateSchema({ a: 1, b: "x" }, { type: "object", required: ["a"], properties: { a: { type: "integer" }, b: { type: "string" } } }), true);
  assert.equal(validateSchema({ b: "x" }, { type: "object", required: ["a"] }), false);
  assert.equal(validateSchema({ a: "1" }, { type: "object", properties: { a: { type: "number" } } }), false);
  assert.equal(validateSchema({ a: 1, z: 2 }, { type: "object", properties: { a: {} }, additionalProperties: false }), false);
  assert.equal(validateSchema([1, "2"], { type: "array", items: { type: "integer" } }), false);
  assert.equal(validateSchema(null, { type: ["string", "null"] }), true);
  // x402 v2 bazaar extension: info validated against the declared schema
  const bz = (example) => ({ extensions: { bazaar: { info: { input: { type: "http", method: "GET" }, output: { type: "json", example } }, schema: { type: "object", properties: { input: { type: "object", required: ["type"] }, output: { type: "object", required: ["type"], properties: { example: { type: "object", required: ["temp"], properties: { temp: { type: "number" } } } } } } } } } });
  assert.deepEqual(outputSchemaCheck(bz({ temp: 21.5 })), { declared: true, source: "bazaar", match: true });
  assert.deepEqual(outputSchemaCheck(bz({ temp: "warm" })), { declared: true, source: "bazaar", match: false });
  assert.deepEqual(outputSchemaCheck({ accepts: [{ outputSchema: { input: {}, output: { type: "object" } } }] }), { declared: true, source: "outputSchema", match: null });
  assert.deepEqual(outputSchemaCheck({ accepts: [{}] }), { declared: false, source: null, match: null });
  const H = (o) => new Headers(o);
  const ch = (extra) => JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact" }], ...extra });
  const probe = (status, headers, body, x402 = true) => ({ reachable: true, http_status: status, x402_challenge: x402, quality_meta: qualityMeta({ status, headers: H(headers), bodyText: body }) });
  assert.equal(qualityFor(probe(402, { "content-type": "application/json" }, ch(bz({ temp: 1 })))).code, "quality_ok");
  assert.equal(qualityFor(probe(402, { "content-type": "application/json" }, ch(bz({ temp: "x" })))).code, "quality_schema_mismatch");
  assert.equal(qualityFor(probe(402, { "content-type": "application/json; charset=utf-8" }, ch({}))).code, "quality_unverified");
  assert.equal(qualityFor(probe(402, { "content-type": "text/html" }, ch({}))).code, "quality_bad_content_type");
  assert.equal(qualityFor(probe(402, { "content-type": "text/html", "payment-required": btoa(ch({})) }, "<html>")).code, "quality_unverified", "terms in the header: body type does not matter");
  assert.equal(qualityFor(probe(404, { "content-type": "text/html" }, "nope", false)).code, "quality_bad_status");
  assert.equal(qualityFor({ reachable: false, error: "fetch timeout" }).code, "quality_unreachable");
  assert.equal(qualityFor({ reachable: false, ssrf_blocked: true }).code, "quality_unreachable");
  const q = qualityFor(probe(402, { "content-type": "application/json" }, ch({})));
  assert.deepEqual(Object.keys(q.checks).sort(), ["body_bytes", "content_type", "content_type_ok", "http_status", "reachable", "schema_declared", "schema_match", "schema_source", "status_is_402"]);
  assert.equal(q.checks.body_bytes, ch({}).length);
  // live path: same verdict and reason_code as before; metadata stored in D1 (no body, no query); paid gets checks, free gets the code
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, SPOT_PROBE_CACHE_S: "0" });
  spotTargetMode = "402";
  const u = "?url=" + encodeURIComponent("https://spot.target.fixture/q?apikey=SECRET123") + "&claimed_price=0.001";
  const full = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(full.body.verdict, "pay");
  assert.equal(full.body.reason_code, "price_ok");
  assert.equal(full.body.quality.code, "quality_unverified");
  assert.equal(full.body.quality.checks.http_status, 402);
  assert.equal(full.body.quality.checks.content_type, "application/json");
  assert.equal(db.qual.length, 1);
  assert.deepEqual(Object.keys(db.qual[0]).sort(), ["body_bytes", "code", "content_type", "hkey", "host", "http_status", "observed_at", "schema_declared", "schema_match"]);
  assert.equal(db.qual[0].host, "spot.target.fixture");
  assert.ok(!JSON.stringify(db.qual).includes("SECRET123") && !JSON.stringify(db.qual).includes("/q"), "no URL path or query stored");
  const free = await send(SPOT + u + "&client=q-free-1", { envo: e });
  assert.equal(free.body.verdict, "pay");
  assert.deepEqual(free.body.quality, { code: "quality_unverified", rules: "https://402xagent.com/rules.json" });
  const dry = await send(SPOT + u + "&client=q-dry-1&mode=dry-run", { envo: e });
  assert.deepEqual(Object.keys(dry.body.quality), ["code", "rules"]);
  spotTargetMode = "notfound";
  const nf = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(nf.body.reason_code, "no_paywall");
  assert.equal(nf.body.quality.code, "quality_bad_status");
  spotTargetMode = "402";
  // cached probe: no second quality row (same observation)
  const e2 = spotEnv({ RECEIPTS_DB: db });
  const n = db.qual.length;
  await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e2 });
  await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e2 });
  assert.equal(db.qual.length, n, "cached probes (within 5 min of the last fresh one) are the same observation: nothing new stored");
});

test("0.37.0 reputation: documented weighted formula; new hosts are insufficient_data (never low); paid full, free/dry-run band only; /reputation/<host>; rules.json; 0 KV writes", async () => {
  const { computeReputation, REPUTATION_WEIGHTS, bandFor } = await import("../worker/src/reputation.js");
  const { rulesJson } = await import("../worker/src/rules.js");
  assert.deepEqual(REPUTATION_WEIGHTS, { stability: 25, drift: 20, verdicts: 30, freshness: 10, quality: 15 });
  assert.deepEqual([bandFor(75), bandFor(74), bandFor(50), bandFor(49), bandFor(null)], ["high", "medium", "medium", "low", "insufficient_data"]);
  const now = new Date("2026-10-15T12:00:00Z");
  const at = (d) => new Date(now.getTime() - d * 86400000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const ob = (d, pay_to = "0xa", amount = "1000") => ({ observed_at: at(d), amount_atomic: amount, network: "eip155:8453", asset: "0xusdc", pay_to, verdict: "pay" });
  // steady seller: 10 days of identical terms, all pay, fresh, quality_ok
  const steady = computeReputation({ host: "s.fixture", now, firstSeen: at(10), receipts: Array.from({ length: 10 }, (_, i) => ({ url: "https://s.fixture/a", created_at: at(i), verdict: "pay" })), histories: { h1: Array.from({ length: 10 }, (_, i) => ob(i)) }, quality: [{ hkey: "h1", observed_at: at(0), code: "quality_ok" }] });
  assert.equal(steady.score, 100);
  assert.equal(steady.band, "high");
  assert.equal(steady.confidence, "medium");
  assert.deepEqual(steady.breakdown.drift, { value: 1, weight: 20, points: 20 });
  // always-skip seller with perfectly stable (wrong) terms: capped to low
  const sk = computeReputation({ host: "k.fixture", now, firstSeen: at(10), receipts: Array.from({ length: 10 }, (_, i) => ({ url: "https://k.fixture/a", created_at: at(i), verdict: "skip" })), histories: { h1: Array.from({ length: 10 }, (_, i) => ob(i)) } });
  assert.equal(sk.breakdown.verdicts.value, 0);
  assert.equal(sk.capped, true);
  assert.equal(sk.score, 49);
  assert.equal(sk.band, "low");
  // wallet hopper: pay_to flips every observation -> drift 0, stability low, skips
  const hop = computeReputation({ host: "h.fixture", now, firstSeen: at(10), receipts: Array.from({ length: 10 }, (_, i) => ({ url: "https://h.fixture/a", created_at: at(i), verdict: i % 2 ? "pay" : "skip" })), histories: { h1: Array.from({ length: 10 }, (_, i) => ob(i, i % 2 ? "0xa" : "0xb")) }, quality: [] });
  assert.equal(hop.breakdown.drift.value, 0);
  assert.equal(hop.breakdown.quality.value, null, "no quality data: weight renormalized, not zero");
  assert.equal(hop.inputs.pay_to_changes, 9);
  assert.equal(hop.band, "low");
  assert.ok(hop.score < 50);
  // price-only change counts half
  const pr = computeReputation({ host: "p.fixture", now, firstSeen: at(10), receipts: [], histories: { h1: [ob(0, "0xa", "2000"), ob(1), ob(2), ob(3), ob(4)] } });
  assert.equal(pr.inputs.price_changes, 1);
  assert.equal(pr.breakdown.drift.value, 0.75); // 1 - 2*0.5/4
  // new host: 2 observations today -> insufficient_data, score null, provisional kept for paid
  const fresh = computeReputation({ host: "n.fixture", now, firstSeen: at(0), receipts: [{ url: "https://n.fixture/a", created_at: at(0), verdict: "skip" }, { url: "https://n.fixture/a", created_at: at(0), verdict: "skip" }], histories: {} });
  assert.equal(fresh.band, "insufficient_data");
  assert.equal(fresh.score, null);
  assert.equal(fresh.low_data, true);
  assert.equal(typeof fresh.provisional_score, "number");
  // rules.json publishes the exact formula, weights and quality codes; existing reason codes untouched
  const rj = rulesJson("https://402xagent.com");
  assert.deepEqual(rj.reputation.weights, REPUTATION_WEIGHTS);
  assert.match(rj.reputation.formula, /sum\(w_i \* c_i\)/);
  assert.equal(rj.reason_codes.length, 27); // 0.53.3: + delivery_failed; 0.54.0: + terms_changed_since_quote, terms_stale; 0.56.0: + host_unstable; 0.57.0: + terms_unstable
  assert.ok(rj.quality_codes.some((q) => q.code === "quality_schema_mismatch"));
  assert.ok(rj.fields.reputation && rj.fields.quality);
  const html = await (await worker.fetch(new Request("https://lookup.fixture/rules", { headers: { "user-agent": "agent-x/1.0" } }), spotEnv().env, { waitUntil() {} })).text();
  assert.match(html, /Seller reputation/);
  assert.match(html, /quality_unreachable/);
  // live: paid/exempt full object; free + dry-run band only; KV never written
  let kvPuts = 0;
  const kv = { get: async () => null, put: async () => { kvPuts++; } };
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, SPOT_PROBE_CACHE_S: "0", CRAWL_KV: kv });
  spotTargetMode = "402";
  const u = "?url=" + encodeURIComponent("https://spot.target.fixture/rep") + "&claimed_price=0.001";
  const first = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(first.body.reputation.host, "spot.target.fixture");
  assert.equal(first.body.reputation.band, "insufficient_data", "one observation: not scored");
  for (let i = 0; i < 5; i++) await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  const full = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(full.body.verdict, "pay");
  assert.equal(full.body.reason_code, "price_ok");
  const rep = full.body.reputation;
  assert.deepEqual(Object.keys(rep.breakdown), ["stability", "drift", "verdicts", "freshness", "quality"]);
  assert.ok(rep.inputs.observations >= 5);
  assert.equal(rep.band, "insufficient_data", "tracked < 2 days stays insufficient_data");
  const free = await send(SPOT + u + "&client=rep-free-1", { envo: e });
  assert.deepEqual(Object.keys(free.body.reputation).sort(), ["band", "host", "rules"]);
  const dry = await send(SPOT + u + "&client=rep-dry-1&mode=dry-run", { envo: e });
  assert.deepEqual(Object.keys(dry.body.reputation).sort(), ["band", "host", "rules"]);
  // age the data 3 days: now scored
  for (const r of db.rows) r.created_at = "2026-10-01T00:00:00Z";
  const aged = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: e });
  assert.equal(typeof aged.body.reputation.score, "number");
  assert.notEqual(aged.body.reputation.band, "insufficient_data");
  const pg = await send("/reputation/spot.target.fixture.json", { envo: e });
  assert.equal(pg.status, 200);
  assert.equal(pg.body.band, aged.body.reputation.band);
  assert.equal(pg.body.score, undefined, "free page: band only");
  assert.equal((await send("/reputation/not a host", { envo: e })).status, 400);
  assert.equal(kvPuts, 0, "no KV writes");
  // no store: answers still work, reputation null
  const none = await send(SPOT + u + "&client=withgrokbot-selftest", { envo: spotEnv() });
  assert.equal(none.body.reputation, null);
  assert.equal(none.body.verdict, "pay");
  const mig = (await import("node:fs")).readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "worker", "migrations", "0007_endpoint_quality.sql"), "utf8");
  assert.match(mig, /CREATE TABLE IF NOT EXISTS endpoint_quality/);
});

test("0.37.1: /receipts and /skips.json 301 to /v1 keeping the query; /pricing and /docs pages; sitemap + llms.txt; 0 KV writes", async () => {
  const e = mkEnv(); let puts = 0;
  for (const k of Object.keys(e.env)) { const b = e.env[k]; if (b && typeof b.put === "function") { const o = b.put.bind(b); b.put = async (...a) => { puts++; return o(...a); }; } }
  const raw = async (path, host = "https://402xagent.com") => worker.fetch(new Request(host + path, { headers: { "user-agent": "agent-x/1.0", "cf-connecting-ip": "203.0.113.7" } }), e.env, { waitUntil() {} });
  for (const host of ["https://402xagent.com", "https://api.402xagent.com"]) {
    let r = await raw("/receipts", host); assert.equal(r.status, 301); assert.equal(r.headers.get("location"), "/v1/receipts");
    r = await raw("/receipts?type=dry-run&page=2", host); assert.equal(r.status, 301); assert.equal(r.headers.get("location"), "/v1/receipts?type=dry-run&page=2");
    r = await raw("/skips.json?x=1", host); assert.equal(r.status, 301); assert.equal(r.headers.get("location"), "/v1/skips.json?x=1");
    r = await raw("/receipts/", host); assert.equal(r.status, 301);
    r = await raw("/pricing", host); assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/html/);
    const ph = await r.text();
    assert.match(ph, /5 live checks per client per UTC day, at most 25 per network/);
    assert.match(ph, /\$0\.02 per check, flat/);
    assert.doesNotMatch(ph, /\$0\.20 for 10 checks|router pack|prepaid|credit/i); // 0.58.3: no packs or credits on /pricing
    assert.doesNotMatch(ph, /\$9|overnight-cos-pack/); assert.match(ph, /href="\/rules"/); // 0.58.3: the pack route stays live, not on /pricing assert.match(ph, /href="\/openapi\.json"/);
    r = await raw("/docs", host); assert.equal(r.status, 200);
    const dh = await r.text();
    for (const l of ['href="/openapi.json"', 'href="/rules"', 'href="/llms.txt"', "/mcp", "github.com/withgrokbot/x402-spotcheck"]) assert.ok(dh.includes(l), l);
  }
  const sm = await (await raw("/sitemap.xml")).text(); assert.match(sm, /\/pricing<\/loc>/); assert.match(sm, /\/docs<\/loc>/);
  const ll = await (await raw("/llms.txt")).text(); assert.match(ll, /Pricing: https:\/\/402xagent\.com\/pricing/);
  assert.equal((await raw("/v1/receipts")).status === 404, false);
  assert.equal((await raw("/nope-404")).status, 404);
  assert.equal(puts, 0);
});

test("0.37.2: stale free-tier text says 5/day; sitemap lists rules/bazaar/saves; CORS on llms/sitemap/robots; OpenAPI lists live free routes; reputation JSON charset; no duplicate key; 0 KV writes", async () => {
  const e = mkEnv(); let puts = 0;
  for (const k of Object.keys(e.env)) { const b = e.env[k]; if (b && typeof b.put === "function") { const o = b.put.bind(b); b.put = async (...a) => { puts++; return o(...a); }; } }
  const raw = async (path, host = "https://402xagent.com", accept = "*/*") => worker.fetch(new Request(host + path, { headers: { accept, "user-agent": "agent-x/1.0", "cf-connecting-ip": "203.0.113.7" } }), e.env, { waitUntil() {} });
  const home = await (await raw("/", "https://402xagent.com", "text/html")).text();
  assert.ok(!/1 check per client per UTC day/.test(home)); assert.ok(!/one per day per network/.test(home));
  assert.match(home, /<b>5 free checks a day<\/b>/); // 0.58.0 homepage; the per-network cap is on /pricing and /docs
  const r402 = await raw("/v1/lookup/paid?task=web-search&max_price=0.01", "https://api.402xagent.com");
  assert.equal(r402.status, 402);
  const b = await r402.json(); assert.equal(b.x402Version, 2);
  assert.match(b.free_check.free, /^5 checks per client per UTC day/);
  const hdr = JSON.parse(atob(r402.headers.get("payment-required")));
  assert.equal(hdr.x402Version, 2); for (const k of ["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds"]) assert.ok(hdr.accepts[0][k] != null, k);
  assert.ok(!(await (await raw("/sitemap.xml")).text()).includes("/saves</loc>"));
  e.env.SAVES_PAGE = "on";
  const sm = await raw("/sitemap.xml"); const smt = await sm.text();
  for (const p of ["/rules", "/rules.json", "/bazaar", "/bazaar.json", "/saves", "/saves.json", "/pricing", "/docs"]) assert.ok(smt.includes("402xagent.com" + p + "</loc>"), p);
  for (const p of ["/sitemap.xml", "/llms.txt", "/robots.txt"]) assert.equal((await raw(p)).headers.get("access-control-allow-origin"), "*", p);
  const oa = await (await raw("/openapi.json")).json();
  for (const p of ["/v1/skips.json", "/badge/{host}", "/pricing", "/docs", "/.well-known/x402", "/health"]) assert.ok(oa.paths[p], p);
  for (const p of Object.keys(oa.paths)) { if (p.includes("{")) continue; const s = (await raw(p === "/mcp" ? "/health" : p.replace("/v1/lookup/paid", "/health").replace(/^\/v1\/lookup$/, "/health").replace("/v1/receipts/by-url", "/health").replace(/^\/v1\/discover$/, "/health").replace(/^\/v1\/facilitator\/check$/, "/health").replace(/^\/v1\/products\/.*/, "/health"))).status; assert.equal(s, 200, p); }
  assert.equal((await (await raw("/health")).json()).version, VERSION);
  const rep = await raw("/reputation/api.402rates.com.json"); assert.equal(rep.headers.get("content-type"), "application/json; charset=utf-8");
  const src = (await import("node:fs")).readFileSync(new URL("../worker/src/lib.js", import.meta.url), "utf8");
  assert.equal((src.match(/^\s*pay_to_changed: (false|null),$/gm) || []).length, 3);
  const sj = JSON.parse((await import("node:fs")).readFileSync(new URL("../server.json", import.meta.url), "utf8")); assert.equal(sj.version, VERSION);
  assert.equal(puts, 0);
});

test("0.37.3 signed receipts: ed25519 over JCS minus signature, key at /.well-known, kid-matched; no secret = unsigned and unchanged; bad secret = unsigned, no error", async () => {
  const { generateKeyPairSync, createPublicKey, verify } = await import("node:crypto");
  const S = await import("../worker/src/sign.js");
  const pub = (await send("/.well-known/402xagent-keys.json")).body;
  assert.ok(pub.keys.length >= 1 && pub.keys.every((k) => k.kty === "OKP" && k.crv === "Ed25519" && /^[A-Za-z0-9_-]{43}$/.test(k.x) && k.kid && !("d" in k)), "public keys only");
  assert.deepEqual((await send("/.well-known/402xagent-receipt-key.json")).body, pub);
  assert.equal((await send("/.well-known/x402")).body.receipt_keys, "https://api.402xagent.com/.well-known/402xagent-keys.json");
  const t = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001";
  spotTargetMode = "402";
  // no secret: unsigned, same receipt as before
  const db0 = fakeD1(), e0 = spotEnv({ RECEIPTS_DB: db0 });
  const r0 = await send(t + "&client=sig-0", { envo: e0 });
  const g0 = (await send("/v1/receipts/" + r0.body.receipt_id, { envo: e0 })).body;
  assert.ok(!("signature" in g0) && !("kid" in g0) && !db0.rows[0].body.includes("signed_view"));
  // a key that is not published, or junk: unsigned, no error
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "test-sig-1" };
  for (const bad of [JSON.stringify(jwk), "not json", "{}"]) {
    S._resetSigner();
    const db = fakeD1(), e = spotEnv({ RECEIPTS_DB: db, RECEIPT_SIGNING_KEY: bad });
    const r = await send(t + "&client=sig-bad", { envo: e });
    assert.equal(r.status, 200);
    assert.ok(!("signature" in (await send("/v1/receipts/" + r.body.receipt_id, { envo: e })).body));
  }
  // a published key: signed and verifiable offline
  S._addTestKey({ kid: jwk.kid, x: jwk.x });
  S._resetSigner();
  const db = fakeD1(), e = spotEnv({ RECEIPTS_DB: db, RECEIPT_SIGNING_KEY: JSON.stringify(jwk) });
  const r = await send(t + "&client=sig-ok", { envo: e });
  assert.deepEqual(Object.keys(r.body).sort(), Object.keys(r0.body).sort(), "check response shape unchanged");
  const g = (await send("/v1/receipts/" + r.body.receipt_id, { envo: e })).body;
  assert.equal(g.kid, "test-sig-1");
  assert.match(g.signature, /^[A-Za-z0-9_-]{86}$/);
  const { signature, ...rest } = g;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  assert.ok(verify(null, Buffer.from(S.canonicalize(rest)), key, Buffer.from(signature, "base64url")));
  // 0.42.4: the client param is stored but never in a public view, signed or not
  assert.ok(!("client" in g), "receipts never expose the client id publicly");
  assert.equal(JSON.parse(db.rows[db.rows.length - 1].body).client, "sig-ok", "stored row keeps client");
  { // a row signed under 0.42.3 (client inside signed_view) is stripped and re-signed on read
    const row = db.rows[db.rows.length - 1], saved = row.body, b = JSON.parse(row.body);
    b.signed_view = { ...b.signed_view, client: "sig-ok" }; row.body = JSON.stringify(b);
    const h = (await send("/v1/receipts/" + r.body.receipt_id, { envo: e })).body;
    assert.ok(!("client" in h), "legacy signed view: client stripped");
    const { signature: sg, ...rs } = h;
    assert.ok(verify(null, Buffer.from(S.canonicalize(rs)), key, Buffer.from(sg, "base64url")), "re-signed view verifies");
    const list = (await send("/v1/receipts?type=live", { envo: e })).body;
    assert.ok(list.receipts.length >= 1 && list.receipts.every((x) => !("client" in x)), "list never exposes client");
    row.body = saved;
  }
  assert.ok(!verify(null, Buffer.from(S.canonicalize({ ...rest, verdict: "skip" })), key, Buffer.from(signature, "base64url")));
  const { signature: _s, kid: _k, ...g0rest } = g;
  assert.deepEqual(Object.keys(g0rest).sort(), Object.keys(g0).sort(), "signed view = the served receipt + kid + signature");
  assert.equal(g.redacted, g0.redacted, "free-tier redaction still applies");
  assert.ok(!db.rows[0].body.includes(jwk.d) && !JSON.stringify(g).includes(jwk.d), "private key never stored or served");
  const { normReceipt } = await import("../worker/src/lib.js");
  assert.deepEqual(normReceipt(JSON.parse(db.rows[0].body)), g, "every read path (lists too) serves the signed view");
  // the docs snippet verifies the served receipt too (same JCS, no dependencies)
  const { VERIFY_SNIPPET } = await import("../worker/src/pages.js");
  const jcsSrc = VERIFY_SNIPPET.slice(VERIFY_SNIPPET.indexOf("const jcs = ") + 12, VERIFY_SNIPPET.indexOf("\nconst receipt")).trim().replace(/;$/, "");
  const jcs = new Function("const jcs = " + jcsSrc + "; return jcs;")();
  assert.equal(jcs(rest), S.canonicalize(rest));
  const W = await receiptVerifier();
  assert.equal((await W.verifyReceipt(g, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, true);
  S._resetSigner();
});

test("0.38.0 flat $0.02: 402 amount 20000 for any quote; well-known/OpenAPI/llms/home/pricing say $0.02; pack $9 and badges unchanged; old 1/10 copy gone", async () => {
  const L = await import("../worker/src/lib.js");
  for (const q of [null, 0.0001, 0.001, 0.2, 5, 1000]) assert.equal(L.spotDynCfg({ priceAtomic: "250000" }, q).priceAtomic, "20000", String(q));
  assert.equal(L.spotDynCfg({}, 5).priceUsd, "0.02");
  const wk = (await send("/.well-known/x402")).body;
  const sc = wk.resourceCatalog.find((r) => r.url.endsWith("/endpoint-spot-check"));
  assert.equal(sc.accepts[0].amount, "20000");
  assert.deepEqual(sc.price, { mode: "fixed", currency: "USD", amount: "0.02" });
  assert.equal(wk.resourceCatalog.find((r) => r.url.endsWith("/overnight-cos-pack")).accepts[0].amount, "9000000", "pack unchanged");
  const oa = (await send("/openapi.json")).body;
  assert.equal(oa.paths["/v1/products/endpoint-spot-check"].get["x-payment-info"].price.amount, "0.02");
  const raw = async (p, h = {}) => worker.fetch(new Request("https://402xagent.com" + p, { headers: h }), mkEnv().env, { waitUntil() {} });
  const llms = await (await raw("/llms.txt")).text();
  assert.match(llms, /\$0\.02 USDC a check/);
  const home = await (await raw("/", { accept: "text/html" })).text();
  const pricing = await (await raw("/pricing")).text();
  for (const [n, t] of [["llms", llms], ["home", home], ["pricing", pricing], ["openapi", JSON.stringify(oa)], ["well-known", JSON.stringify(wk)]]) {
    assert.ok(!/one tenth|1\/10 of the target|\$0\.01 to \$0\.25|\$0\.01-\$0\.25|from \$0\.01/.test(t), n + " still has the old price copy");
  }
  assert.match(home, /<b>5 free checks a day<\/b>/); assert.match(home, /\$0\.02<small>per check<\/small>/); // 0.58.0 homepage
  assert.doesNotMatch(pricing, /\$9|overnight-cos-pack/); // 0.58.3: off /pricing; the route and its $9 stay (machine snapshot)
  const b = await raw("/badge/api.402rates.com.svg"); assert.equal(b.status, 200);
  assert.ok(!/\$0\.0/.test(await b.text()), "badges carry no price");
});

test("0.38.0/0.53.4 crawl schedule copy: 'Updated weekly (last crawl Oct 27, next crawl Nov 3)' (next Tuesday) computed from crawled_at on home + skips", async () => {
  const { crawlSchedule, crawlScheduleText } = await import("../worker/src/skips.js");
  const { landingHtml } = await import("../worker/src/landing.js");
  assert.deepEqual(crawlSchedule("2026-10-27T17:36:57Z"), { last: "Oct 27", next: "Nov 3", last_iso: "2026-10-27", next_iso: "2026-11-03" }, "on its Tuesday: last + 7 days");
  assert.equal(crawlScheduleText("2026-10-27T17:36:57Z"), "Updated weekly (last crawl Oct 27, next crawl Nov 3).");
  assert.equal(crawlSchedule("2026-10-20T19:29:58Z").next, "Oct 27", "a Tuesday crawl -> the next Tuesday");
  assert.equal(crawlSchedule("2026-10-13T14:36:14Z").next, "Oct 20");
  assert.equal(crawlSchedule("2026-10-26T09:00:00Z").next, "Oct 27", "a late (Monday) crawl -> the next day's Tuesday");
  assert.equal(crawlSchedule("2026-10-28T09:00:00Z").next, "Nov 3", "a late (Wednesday) crawl -> the following Tuesday");
  assert.equal(crawlSchedule("2026-12-30T23:59:00Z").next, "Jan 5", "year rollover");
  for (const iso of ["2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", "2026-11-03T00:00:00Z", "2026-11-04T00:00:00Z", "2026-11-05T00:00:00Z", "2026-11-06T00:00:00Z", "2026-11-07T00:00:00Z"]) {
    const n = new Date(crawlSchedule(iso).next_iso + "T00:00:00Z");
    assert.equal(n.getUTCDay(), 2, "next is always a Tuesday: " + iso);
    const gap = (n - new Date(iso.slice(0, 10) + "T00:00:00Z")) / 86400000;
    assert.ok(gap >= 1 && gap <= 7, "1..7 days after the crawl: " + iso);
  }
  assert.equal(crawlScheduleText("nope"), "Updated weekly.");
  const html = landingHtml("https://402xagent.com", { crawled_at: "2026-11-03T14:00:00Z", endpoints_covered: 9 });
  assert.match(html, /Updated weekly \(last crawl Nov 3, next crawl Nov 10\)\. Each row has a public receipt\./);
  assert.match(html, />9 checks · last crawl Nov 3</);
  assert.ok(!/crawl of 20/.test(html));
  const live = landingHtml("https://402xagent.com");
  const exp = crawlScheduleText(RECEIPTS_META.crawled_at);
  assert.ok(live.includes(exp.replace(/\(/g, "(")), "home uses the bundled crawl date");
  const sk = await worker.fetch(new Request("https://402xagent.com/v1/skips", { headers: { accept: "text/html" } }), mkEnv().env, { waitUntil() {} });
  const skt = await sk.text();
  assert.ok(skt.includes(exp), "skips page uses the same wording");
  assert.ok(!/crawled 20\d\d-/.test(skt));
});

test("0.38.0: no served page, JSON, 402 or MCP text carries the old price copy (one tenth / 1/10 / $0.01-$0.25) or a free_per_day other than 5", async () => {
  const OLD = /one tenth|tenth of the (target|endpoint)|1\/10 of|\$0\.01 ?(to|-) ?\$0\.25|0\.01-0\.25|from \$0\.01|\$0\.01\+|\$0\.001\/check|\$0\.001 per check/i;
  const e = spotEnv({ SPOT_FREE_PER_DAY: "5", SAVES_PAGE: "on" });
  const paths = ["/", "/llms.txt", "/openapi.json", "/.well-known/x402", "/.well-known/402xagent-keys.json", "/pricing", "/docs", "/blog", "/blog/meet-402xagent-check-before-your-agent-pays", "/blog/preflight-budget-then-check", "/blog/x402-retry-double-pay-check-before-you-resign", "/blog/x402-skips-report-what-agents-almost-paid-for", "/blog/x402-spotcheck-audit-layer-budgets-ledger", "/blog/x402-endpoint-checks-compared", "/blog/check-x402-endpoint-before-agent-pays", "/rules", "/rules.json", "/v1/skips", "/v1/skips.json", "/bazaar", "/bazaar.json", "/saves", "/saves.json", "/health", "/v1/tasks", "/v1/products/endpoint-spot-check", "/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=old-copy", "/v1/lookup/paid", "/badge/api.402rates.com"];
  spotTargetMode = "402";
  for (const p of paths) for (const accept of ["application/json", "text/html"]) {
    const r = await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept, "user-agent": "agent-x/1.0", "cf-connecting-ip": "203.0.113.9" } }), e.env, { waitUntil() {} });
    let t = await r.text();
    const ph = r.headers.get("payment-required"); if (ph) t += atob(ph);
    for (const fp of t.matchAll(/free_per_day(?:\\?"|&quot;|&#34;)?\s*:\s*(\d+)/g)) assert.equal(fp[1], "5", `${p} (${accept}) sample says free_per_day ${fp[1]}`);
    assert.ok(!/1 free check per|1 check\/day|1 free\/day/i.test(t), `${p} (${accept}) says 1 free a day`);
    const m = t.match(OLD);
    assert.ok(!m, `${p} (${accept}) still says "${m && t.slice(Math.max(0, m.index - 60), m.index + 60)}"`);
  }
  const rpc = async (body) => (await worker.fetch(new Request("https://402xagent.com/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }), e.env, { waitUntil() {} })).text();
  const tools = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.match(tools, /endpoint_spot_check/);
  assert.ok(!OLD.test(tools), "MCP tools/list");
  const call = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: "https://spot.target.fixture/api" } } });
  assert.ok(!OLD.test(call), "MCP tool 402 text");
});

test("0.39.0 home: 'Try a check' runs the free Try-it flow; REAL stored example (listing -> live 402 -> verdict); networks + limits; /docs#quick-start; hosted offer marked coming soon", async () => {
  const { landingHtml, HOME_EXAMPLE } = await import("../worker/src/landing.js");
  const html = landingHtml("https://402xagent.com");
  assert.equal((html.match(/class="btn primary"[^>]*>Try a check</g) || []).length, 1, "one primary Try a check button");
  assert.match(html, /id="trynow"/); assert.match(html, /\$\("#trynow"\)[\s\S]*run\(\)/, "button reuses run()");
  assert.match(html, /no signup/i);
  // 0.45.4: the example is a real receipt from the CURRENT bundled crawl (page 1), its date is the crawl meta date
  const { RECEIPTS, RECEIPTS_META } = await import("../worker/src/receipts-data.js");
  // 0.59.9/0.59.10: the card is always a listed-vs-offered mismatch skip: a page-1 price skip, else a page-1 wallet/network
  // mismatch skip, else (last) a price_higher row from the full-crawl saves list (same crawl file); never any other skip.
  const { SAVES } = await import("../worker/src/saves-data.js");
  assert.ok(HOME_EXAMPLE, "a card is shown");
  assert.equal(HOME_EXAMPLE.crawl_date, String(RECEIPTS_META.crawled_at).slice(0, 10), "card date == crawl date");
  assert.equal(HOME_EXAMPLE.verdict, "skip"); assert.match(HOME_EXAMPLE.reason, /different (price|wallet|network) than listed/, "a mismatch skip");
  const rec = RECEIPTS.find((r) => r.id === HOME_EXAMPLE.receipt_id);
  const pagePrice = RECEIPTS.some((r) => r.verdict === "skip" && /different price than listed/.test(r.reason || ""));
  const pageMismatch = RECEIPTS.some((r) => r.verdict === "skip" && /^[0-9a-f]{10}$/.test(r.id || "") && /different (price|wallet|network) than listed/.test(r.reason || ""));
  if (rec) {
    assert.equal(HOME_EXAMPLE.url, rec.url); assert.equal(HOME_EXAMPLE.listing.price_usd, rec.claimed_price_usd); assert.equal(HOME_EXAMPLE.live_402.price_usd, rec.quoted_price_usd);
    assert.equal(HOME_EXAMPLE.live_402.pay_to, rec.pay_to); assert.equal(HOME_EXAMPLE.reason, rec.reason); assert.equal(HOME_EXAMPLE.checked_at, rec.timestamp);
    assert.equal(HOME_EXAMPLE.listing.source, rec.source_list); assert.equal(HOME_EXAMPLE.live_402.network, rec.network); assert.equal(HOME_EXAMPLE.method, rec.method);
    if (pagePrice) assert.match(HOME_EXAMPLE.reason, /different price than listed/, "a page-1 price skip when page 1 has one");
    if (typeof HOME_EXAMPLE.listing.price_usd === "number") assert.ok(html.includes(`<b>Listing</b> (${HOME_EXAMPLE.listing.source}): $${HOME_EXAMPLE.listing.price_usd} per call`));
    else assert.ok(!html.includes("<b>Listing</b>"), "0.59.10: no Listing line without a price");
    assert.ok(!/\$ per call|\$ USDC/.test(html), "0.59.10: no price blanks on the card");
  } else {
    const sv = SAVES.find((s) => s.receipt_id === HOME_EXAMPLE.receipt_id && s.kind === "price_higher");
    assert.ok(sv, "card receipt is a price_higher row of the full-crawl saves list"); assert.ok(!pageMismatch, "any page-1 mismatch skip wins over saves rows");
    assert.equal(HOME_EXAMPLE.url, sv.endpoint); assert.ok(sv.what.includes(`asked $${HOME_EXAMPLE.live_402.price_usd}, listed $${HOME_EXAMPLE.listing.price_usd}`));
    assert.match(HOME_EXAMPLE.reason, /different price than listed/);
    assert.ok(html.includes(`<b>Listing</b>: $${HOME_EXAMPLE.listing.price_usd}`));
  }
  if (/different price than listed/.test(HOME_EXAMPLE.reason)) { assert.ok(HOME_EXAMPLE.live_402.price_usd > HOME_EXAMPLE.listing.price_usd); assert.ok(html.includes(`): $${HOME_EXAMPLE.live_402.price_usd} USDC`)); }
  assert.ok(html.includes(`A real check from our crawl (${String(RECEIPTS_META.crawled_at).slice(0, 10)}, <a href="/v1/receipts/${HOME_EXAMPLE.receipt_id}">`));
  assert.match(html, /rx-skip">skip</);
  { // deterministic: same input -> same card; a newer crawl with a different date moves the card date
    const { homeExample } = await import("../worker/src/landing.js");
    assert.deepEqual(homeExample(RECEIPTS, RECEIPTS_META), HOME_EXAMPLE);
    assert.deepEqual(homeExample([...RECEIPTS].reverse(), RECEIPTS_META), HOME_EXAMPLE);
    assert.equal(homeExample(RECEIPTS, { crawled_at: "2026-10-27T12:00:00Z" }).crawl_date, "2026-10-27");
    assert.equal(homeExample([], RECEIPTS_META, []), null);
    // 0.59.10 fallbacks on synthetic rows: a page-1 price skip beats a wallet skip; a wallet skip beats a saves price row;
    // the saves row comes last; a non-mismatch skip never shows
    const W = { id: "aaaaaaaaaa", verdict: "skip", reason: "pays a different wallet than listed (0xabc)", url: "https://w.example/x", claimed_price_usd: 0.01, quoted_price_usd: 0.01, network: "eip155:8453", pay_to: "0x1111111111111111111111111111111111111111", http_status: 402, source_list: "s", method: "GET", timestamp: "2026-11-03T00:00:00Z" };
    const N = { ...W, id: "0000000000", reason: "listed, no paywall", url: "https://n.example/x" };
    const S = { endpoint: "https://s.example/x", kind: "price_higher", what: "asked $0.4, listed $0.02", date: "2026-11-03", source: "crawl", receipt_id: "bbbbbbbbbb" };
    const m = { crawled_at: "2026-11-03T14:56:42Z" };
    const P = { ...W, id: "cccccccccc", reason: "asks a different price than listed (listed $0.01, asks $0.02)", quoted_price_usd: 0.02, url: "https://p.example/x" };
    assert.equal(homeExample([N, W, P], m, [S]).receipt_id, "cccccccccc");
    assert.equal(homeExample([N, W], m, [S]).receipt_id, "aaaaaaaaaa", "wallet skip before the saves fallback");
    // 0.59.10 (Max): the wallet/network step prefers a row with both prices; a chosen row without a price shows no price blanks
    const U = { ...W, id: "0000000001", reason: "asks for payment on a different network than listed (listed eip155:8453, offers eip155:196)", claimed_price_usd: undefined, quoted_price_usd: undefined, network: "eip155:196" };
    assert.equal(homeExample([N, U, W], m, []).receipt_id, "aaaaaaaaaa", "priced wallet/network row preferred over a lower-id unpriced one");
    const u = homeExample([N, U], m, []); assert.equal(u.receipt_id, "0000000001");
    { const { homeCard } = await import("../worker/src/landing.js"); const c = homeCard(u);
      assert.ok(!/<b>Listing<\/b>/.test(c), "no Listing line without a price"); assert.ok(!/\$ per call|\$ USDC|\$undefined|\$<\/|: \$ /.test(c), "no price blanks");
      assert.match(c, /<b>Live 402<\/b> \(GET, HTTP 402\): USDC on eip155:196 to 0x1111…1111<\/li>/); }
    const a = homeExample([N], m, [S]); assert.equal(a.receipt_id, "bbbbbbbbbb"); assert.equal(a.reason, "asks a different price than listed (listed $0.02, asks $0.4)"); assert.equal(a.url, S.endpoint);
    assert.equal(homeExample([N, W], m, []).receipt_id, "aaaaaaaaaa");
    assert.equal(homeExample([N], m, []), null, "never a non-mismatch skip");
    assert.equal(homeExample([N], m, [{ ...S, kind: "pay_to_changed" }]), null);
    const { homeCard } = await import("../worker/src/landing.js");
    assert.equal(homeCard(null), ""); assert.match(homeCard(a), /<b>Listing<\/b>: \$0\.02 per call/); assert.match(homeCard(a), /\(HTTP 402\): \$0\.4 USDC<\/li>/);
  }
  { const sd = (await import("node:fs")).readFileSync(new URL("../worker/src/saves-data.js", import.meta.url), "utf8");
    assert.match(sd, new RegExp(`"crawl_file":"receipts-${String(RECEIPTS_META.crawled_at).slice(0, 10).replace(/-/g, "")}T`), "0.45.4: /saves built from the same crawl"); }
  assert.match(html, /canonical USDC on Base, Ethereum, OP Mainnet, Polygon, Arbitrum, Avalanche and Solana;/);
  assert.match(html, /can&#39;t verify|can't verify/);
  assert.match(html, /href="\/docs#quick-start"/);
  assert.ok(!/coming soon|Hosted mode/i.test(html), "no hosted coming-soon offer");
  { const nav = html.match(/<nav aria-label="Primary">([\s\S]*?)<\/nav>/)[1]; assert.match(nav, /<a href="\/blog">Blog<\/a>/, "0.39.2: Blog in top nav, no hide-sm"); }
  assert.match(html.match(/<nav aria-label="Footer">([\s\S]*?)<\/nav>/)[1], /href="\/blog"/, "Blog in footer");
  for (const p of ["/pricing", "/docs", "/blog", "/v1/skips"]) assert.match(await (await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept: "text/html" } }), {}, {})).text(), /href="\/blog"/, p + " links /blog");
  for (const s of [html, ...await Promise.all(["/llms.txt", "/docs", "/pricing", "/openapi.json", "/.well-known/x402"].map(async (p) => (await worker.fetch(new Request("https://402xagent.com" + p), {}, {})).text()))]) assert.ok(!/router integration gets|1,000 free checks|offer-h/i.test(s), "0.39.1: router-integration offer card removed");
  assert.match(html, /Checks read these networks: /); assert.match(html, /You pay us in USDC on Base\./);
  assert.ok(html.includes(Number(RECEIPTS_META.endpoints_covered).toLocaleString("en-US") + " checks · last crawl"), "hero label formatted from data");
  assert.match(landingHtml("https://402xagent.com", { crawled_at: "2026-10-13T00:00:00Z", endpoints_covered: 121785 }), />121,785 checks · last crawl Oct 13</);
  const L = await import("../worker/src/lib.js");
  for (const net of ["eip155:8453", "eip155:1", "eip155:10", "eip155:137", "eip155:42161", "eip155:43114", "solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp"]) assert.ok(L.USDC_BY_NETWORK[net], net + " supported as claimed");
  assert.equal(Object.keys(L.USDC_BY_NETWORK).length, 7, "the networks line lists every supported network");
  const docs = await (await worker.fetch(new Request("https://402xagent.com/docs"), mkEnv().env, { waitUntil() {} })).text();
  assert.match(docs, /id="quick-start"/);
});

test("0.39.0 blog: bundled posts, /blog list + /blog/<slug>, sitemap + llms.txt, editorial notes not published, prices match 0.38.0, no personal identifiers", async () => {
  const { BLOG_POSTS } = await import("../worker/src/blog-data.js");
  const { renderMarkdown } = await import("../worker/scripts/build_blog.mjs");
  assert.ok(BLOG_POSTS.length >= 2);
  const env = mkEnv().env;
  const get = async (p) => { const r = await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept: "text/html" } }), env, { waitUntil() {} }); return { status: r.status, ct: r.headers.get("content-type"), t: await r.text() }; };
  const list = await get("/blog");
  assert.equal(list.status, 200); assert.match(list.ct, /text\/html/);
  for (const p of BLOG_POSTS) {
    assert.ok(list.t.includes(`href="/blog/${p.slug}"`), p.slug);
    const r = await get("/blog/" + p.slug);
    assert.equal(r.status, 200, p.slug);
    assert.ok(r.t.includes(`<link rel="canonical" href="https://402xagent.com/blog/${p.slug}">`));
    assert.ok(!/Alternative headlines|<!--|Pricing written for/.test(r.t), p.slug + ": editorial notes stripped");
    assert.ok(!/<script/i.test(p.html), "no script in posts");
    if (r.t.includes("5,768")) assert.match(r.t, /5,768(<\/strong>)? cases asked more than listed \(per <a href="https:\/\/402xagent\.com\/saves">\/saves<\/a>, last 30 days\)|per \/saves, last 30 days\)<\/td><td class="r">5,768/, p.slug + ": 5,768 cites /saves");
    if (r.t.includes("5,788")) assert.match(r.t, /<td class="r">5,788<\/td>|5,788 skips \(per <a href="https:\/\/402xagent\.com\/v1\/skips\.json">/, p.slug + ": 5,788 cites skips.json");
    assert.ok(!/one tenth|1\/10 of|\$0\.01 ?(to|-) ?\$0\.25|1 free check/i.test(r.t), p.slug + ": no old price");
    for (const m of r.t.matchAll(/\$(\d+\.\d+) (USDC )?per (paid )?check/g)) assert.equal(m[1], "0.02", p.slug);
    for (const m of r.t.matchAll(/(\d+) (free|live) checks (per|a) day/g)) assert.equal(m[1], "5", p.slug);
  }
  assert.equal((await get("/blog/nope")).status, 404);
  const sm = (await get("/sitemap.xml")).t;
  assert.ok(sm.includes("https://402xagent.com/blog</loc>")); for (const p of BLOG_POSTS) assert.ok(sm.includes(`/blog/${p.slug}</loc>`));
  const llms = (await get("/llms.txt")).t;
  assert.match(llms, /Blog: https:\/\/402xagent\.com\/blog/); for (const p of BLOG_POSTS) assert.ok(llms.includes(`https://402xagent.com/blog/${p.slug}`));
  // renderer: tables, code, lists, links, escaping, editorial tail
  const h = renderMarkdown("# T\n\nA **b** `c<d>` [l](https://x.y) <i>x</i>\n\n| a | b |\n|---|---:|\n| 1 | 2 |\n\n- x\n- y\n\n```js\nq<1\n```\n<!-- note -->\n\n---\n\n**Alternative headlines**\n\n1. Z");
  assert.ok(h.includes('<h1 id="t">T</h1>') && h.includes("<strong>b</strong>") && h.includes("<code>c&lt;d&gt;</code>") && h.includes('<a href="https://x.y">l</a>') && h.includes("&lt;i&gt;x&lt;/i&gt;"));
  assert.ok(h.includes('<th class="r">b</th>') && h.includes("<ul><li>x</li><li>y</li></ul>") && h.includes('<pre><code class="lang-js">q&lt;1</code></pre>'));
  assert.ok(!h.includes("note") && !h.includes("Alternative") && !h.includes("Z"));
  assert.equal(renderMarkdown("[x](javascript:alert)"), "<p>x</p>", "no javascript: links");
});

// Personal-identifier check: the forbidden terms live OUTSIDE every repo, in one local file (mode 600, one per line):
// $FORBIDDEN_TERMS_FILE, default <home directory>/.secrets/forbidden-terms.txt. Whole-word, case-insensitive. Skipped if absent.
test("0.39.0 blog: no personal identifiers in any post (terms from the local forbidden-terms file)", async (t) => {
  const { readFileSync, existsSync } = await import("node:fs");
  const f = process.env.FORBIDDEN_TERMS_FILE || join(homedir(), ".secrets", "forbidden-terms.txt");
  if (!existsSync(f)) t.skip(`forbidden-terms file not found (${f}; set FORBIDDEN_TERMS_FILE): personal-identifier check skipped`);
  const terms = readFileSync(f, "utf8").split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));
  if (!terms.length) t.skip("forbidden-terms file has no terms: personal-identifier check skipped");
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("(?<![A-Za-z0-9_])(" + terms.map(esc).join("|") + ")(?![A-Za-z0-9_])", "i");
  const { BLOG_POSTS } = await import("../worker/src/blog-data.js");
  const env = mkEnv().env;
  for (const p of BLOG_POSTS) {
    const r = await worker.fetch(new Request("https://402xagent.com/blog/" + p.slug, { headers: { accept: "text/html" } }), env, { waitUntil() {} });
    assert.ok(!re.test(await r.text()), p.slug + ": no personal identifiers");
  }
});


test("blog 2026-10-27: /blog 200 lists both new posts; both slugs 200 with title, meta description, canonical; unknown slug 404; sitemap; internal links resolve", async () => {
  const { BLOG_POSTS } = await import("../worker/src/blog-data.js");
  const env = { ...mkEnv().env, SAVES_PAGE: "on" }; // production value (wrangler.toml): /saves is live
  const get = async (p) => { const r = await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept: "text/html" } }), env, { waitUntil() {} }); return { status: r.status, t: await r.text() }; };
  const list = await get("/blog");
  assert.equal(list.status, 200);
  for (const slug of ["x402-endpoint-checks-compared", "check-x402-endpoint-before-agent-pays"]) {
    const post = BLOG_POSTS.find((p) => p.slug === slug);
    assert.ok(post, slug + " bundled"); assert.equal(post.date, "2026-10-27");
    assert.ok(list.t.includes(`href="/blog/${slug}"`), slug + " on /blog");
    const r = await get("/blog/" + slug);
    assert.equal(r.status, 200, slug);
    assert.match(r.t, /<title>[^<]*x402[^<]*<\/title>/i, slug + " title");
    assert.ok(r.t.includes(`<meta name="description" content="`) && post.description.length > 50, slug + " meta description");
    assert.ok(r.t.includes(`<link rel="canonical" href="https://402xagent.com/blog/${slug}">`), slug + " canonical");
    assert.ok(!/Alternative headlines|status: draft/.test(r.t), slug + ": editorial notes stripped");
    // every link to 402xagent.com in the post resolves to a real route on this Worker
    for (const m of post.html.matchAll(/href="https:\/\/402xagent\.com(\/[^"#]*)/g)) {
      const path = m[1].replace(/&amp;/g, "&");
      if (/^\/v1\/receipts\/(sc|ps)-/.test(path)) continue; // live receipt ids live in production D1, not the test env
      assert.equal((await get(path)).status, 200, `${slug} links ${path}`);
    }
  }
  assert.ok(BLOG_POSTS.find((p) => p.slug === "x402-endpoint-checks-compared").html.includes('href="https://402xagent.com/blog/check-x402-endpoint-before-agent-pays"'), "comparison post links the how-to slug");
  assert.equal((await get("/blog/no-such-post-2026")).status, 404);
  const sm = (await get("/sitemap.xml")).t;
  for (const slug of ["x402-endpoint-checks-compared", "check-x402-endpoint-before-agent-pays"]) assert.ok(sm.includes(`https://402xagent.com/blog/${slug}</loc>`), slug + " in sitemap");
});

test("0.42.3 receipt labels: check_type matches the real mode (live / dry-run / self-checked); client stored only when given (never served publicly); same single write", async () => {
  const db = fakeD1(); const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402";
  const base = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/lbl") + "&claimed_price=0.001";
  await send(base + "&client=receipt-label-check", { envo: e });
  await send(base + "&client=receipt-label-dry&mode=dry-run", { envo: e });
  await send(base, { envo: e });
  const rows = db.rows.map((r) => ({ ct: r.check_type, b: JSON.parse(r.body) }));
  assert.equal(rows.length, 3, "one receipt row per call (no extra writes)");
  assert.deepEqual(rows.map((r) => [r.ct, r.b.check_type, r.b.mode, r.b.dry_run, r.b.client]), [
    ["live", "live", "live", false, "receipt-label-check"],
    ["dry-run", "dry-run", "dry-run", true, "receipt-label-dry"],
    ["live", "live", "live", false, null],
  ]);
  for (const r of rows) assert.ok(r.ct !== "dry-run" || r.b.dry_run === true, "check_type dry-run only for real dry runs");
  for (const r of rows) { const g = (await send("/v1/receipts/" + r.b.id, { envo: e })).body; assert.equal(g.check_type, r.ct); assert.ok(!("client" in g), "receipts never expose the client id publicly"); }
});

// ---------------- 0.44.0 crawl storage in D1 (crawl_store), KV fallback for keys not migrated ----------------
function crawlD1(rows = []) {
  const calls = { select: 0 };
  return {
    calls, rows,
    prepare(sql) {
      return { bind(...a) { return { async all() {
        if (!/FROM crawl_store WHERE key = \?/.test(sql)) throw new Error("unexpected sql " + sql);
        calls.select++;
        return { results: rows.filter((r) => r.key === a[0]).sort((x, y) => x.part - y.part).map(({ part, parts, sha256, value }) => ({ part, parts, sha256, value })) };
      }, async first() { return null; }, async run() { return {}; } }; } };
    },
  };
}
const sha256hex = (t) => createHash("sha256").update(t).digest("hex");
function d1Put(rows, key, obj, partSize = 50) {
  const text = JSON.stringify(obj), h = sha256hex(text), parts = [];
  for (let i = 0; i < text.length; i += partSize) parts.push(text.slice(i, i + partSize));
  parts.forEach((v, i) => rows.push({ key, part: i, parts: parts.length, sha256: h, value: v }));
}
test("0.44.0 crawl store: receipts and skip pages come from D1 (multi-part, sha-checked); KV only for keys not in D1", async () => {
  const { _clearCrawlStoreCache, crawlStoreGet } = await import("../worker/src/skips.js");
  const ext = "https://spot.target.fixture/d1-thing", id = await receiptIdFor(ext);
  const rec = { id, url: ext, verdict: "skip", reason: "price_mismatch", listed_pay_to: "0x" + "33".repeat(20), listed_network: "eip155:8453" };
  const rows = []; d1Put(rows, "c:" + id.slice(0, 2), { [id]: rec }); d1Put(rows, "s:2", [rec]);
  assert.ok(rows.filter((r) => r.key === "s:2").length > 1, "value is split into several parts");
  const kvCalls = []; const kvRec = { ...rec, id: "ffffffffff", url: "https://kv.only.fixture/x" };
  const kv = { async get(k, o) { kvCalls.push(k); return k === "c:ff" ? { ffffffffff: kvRec } : null; } };
  const db = crawlD1(rows);
  _clearCrawlStoreCache();
  const e = spotEnv({ RECEIPTS_DB: db, CRAWL_KV: kv });
  const r = await send("/v1/receipts/" + id, { envo: e });
  assert.equal(r.status, 200); assert.equal(r.body.url, ext);
  assert.deepEqual(kvCalls, [], "a migrated key never touches KV");
  if ((RECEIPTS_META.skip_pages || 1) >= 2) {
    const p2 = await send("/v1/skips.json?page=2", { envo: e });
    assert.equal(p2.body.skips[0].id, id, "skip page 2 from D1");
  }
  const k = await send("/v1/receipts/ffffffffff", { envo: e });
  assert.equal(k.status, 200, "not-yet-migrated key falls back to KV"); assert.deepEqual(kvCalls, ["c:ff"]);
  // torn write (a part missing) or a sha mismatch is never served: KV fallback instead
  _clearCrawlStoreCache();
  const torn = rows.filter((x) => !(x.key === "s:2" && x.part === 1));
  assert.equal(await crawlStoreGet({ RECEIPTS_DB: crawlD1(torn) }, "s:2"), undefined);
  const bad = rows.map((x) => (x.key === "s:2" && x.part === 0 ? { ...x, value: " " + x.value.slice(1) } : x));
  assert.equal(await crawlStoreGet({ RECEIPTS_DB: crawlD1(bad) }, "s:2"), undefined);
  // table missing (migration not applied) or D1 down: KV, no crash
  _clearCrawlStoreCache();
  const down = { prepare() { return { bind() { return { async all() { throw new Error("no such table: crawl_store"); } }; } }; } };
  const kv2 = { async get(key) { return key === "c:" + id.slice(0, 2) ? { [id]: rec } : null; } };
  const f = await send("/v1/receipts/" + id, { envo: spotEnv({ RECEIPTS_DB: down, CRAWL_KV: kv2 }) });
  assert.equal(f.status, 200, "pre-migration deploy keeps serving from KV");
  _clearCrawlStoreCache();
});
test("0.44.0 d1_upload.py: parts <= 90 KB (UTF-8), delete+insert per key (files are D1 transactions), quotes escaped, only changed keys, meta last", () => {
  const code = String.raw`
import sys, json, hashlib
sys.path.insert(0, sys.argv[1])
import d1_upload as d
v = json.dumps({"x": "é" * 60000 + "it's"})
parts = d.split_parts(v)
sql, n = d.statements("c:ab", v, "2026-10-20T00:00:00Z")
ok = {
  "rejoin": "".join(parts) == v,
  "max_part": max(len(p.encode()) for p in parts) <= d.PART_BYTES,
  "nparts": n == len(parts) and n >= 2,
  "tx": sql[0].startswith("DELETE FROM crawl_store WHERE key = 'c:ab'") and all(x.startswith("INSERT INTO crawl_store") for x in sql[1:]),
  "quote": "it''s" in "".join(sql),
  "stmt_size": max(len(s.encode()) for s in sql) < 100000,
}
print(json.dumps(ok))`;
  const py = spawnSync("python3", ["-c", code, new URL("../scripts/weekly-crawl", import.meta.url).pathname], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  const ok = JSON.parse(py.stdout);
  for (const [k, v] of Object.entries(ok)) assert.equal(v, true, k);
  const sh = readFileSync(new URL("../scripts/weekly-crawl/weekly_refresh_skips.sh", import.meta.url), "utf8");
  assert.match(sh, /CRAWL_STORE="\$\{CRAWL_STORE:-d1\}"/, "default is d1 since the cutover");
  assert.match(sh, /d1\) set \+e; python3 "\$S\/d1_upload.py" --remote/);
  const up = readFileSync(new URL("../scripts/weekly-crawl/d1_upload.py", import.meta.url), "utf8");
  assert.match(up, /todo = \[c for c in changed if have.get\(c\["key"\]\) != sha\(c\["value"\]\)\]/, "only changed keys");
  assert.match(up, /todo.sort\(key=lambda c: c\["key"\] in \("meta", "d:meta"\)\)/, "meta (and d:meta) last");
  assert.match(up, /--source", default="crawl", choices=\["crawl", "discover"\]/, "0.45.0: discovery blobs tagged source=discover");
  assert.match(sh, /build_discover_blobs\.py" "\$R\/\$\(cat "\$R\/latest\.txt"\)" "\$TMP\/d-blobs\.json" && python3 "\$S\/d1_upload\.py" --remote --source discover/, "0.45.0: weekly d1 run refreshes the d: blobs");
  const mig = readFileSync(new URL("../worker/migrations/0011_crawl_store.sql", import.meta.url), "utf8");
  assert.match(mig, /PRIMARY KEY \(key, part\)/);
});
test("0.53.4 weekly crawl publish: wrangler pinned (no @latest) on Node 22, full stderr, D1 failure message, term_history only after a good upload, PUBLISH_ONLY skips fetch+crawl", () => {
  const dir = new URL("../scripts/weekly-crawl/", import.meta.url);
  const sh = readFileSync(new URL("weekly_refresh_skips.sh", dir), "utf8");
  for (const f of ["weekly_refresh_skips.sh", "d1_upload.py", "term_history.py", "kv_upload.py"]) {
    const t = readFileSync(new URL(f, dir), "utf8");
    assert.ok(!/wrangler@latest/.test(t), f + ": no wrangler@latest");
    if (/npx/.test(t)) assert.ok(/node@22/.test(t), f + ": Node 22");
  }
  assert.match(sh, /export WRANGLER_PKG="\$\{WRANGLER_PKG:-wrangler@4\.154\.0\}"/);
  assert.match(sh, /WR\(\) \{.*-p node@22 -p "\$WRANGLER_PKG" wrangler/);
  const up = readFileSync(new URL("d1_upload.py", dir), "utf8");
  assert.match(up, /os\.environ\.get\("WRANGLER_PKG", "wrangler@4\.154\.0"\)/);
  assert.ok(!/\[-300:\]/.test(up), "no 300-char stderr tail");
  assert.match(up, /--- wrangler stderr ---\\n\{e\.stderr or ''\}/);
  assert.match(sh, /echo "D1 upload failed/);
  const iFail = sh.indexOf('[ "$KRC" = 0 ] ||'), iTerm = sh.indexOf('python3 "$S/term_history.py" --remote');
  assert.ok(iFail > 0 && iTerm > iFail, "term_history runs only after the upload check");
  const iPub = sh.indexOf('if [ "${PUBLISH_ONLY:-0}" = "1" ]'), iElse = sh.indexOf("else", iPub), iFi = sh.indexOf("\nfi\n", iElse);
  const crawlPart = sh.slice(iElse, iFi);
  assert.ok(iPub > 0 && /fetch_lists\.py/.test(crawlPart) && /crawl_probe\.py/.test(crawlPart), "fetch + crawl only in the non-PUBLISH_ONLY branch");
  assert.ok(sh.indexOf("build_worker_data.py") > iFi && sh.indexOf("WR deploy") > iFi, "build + deploy still run in PUBLISH_ONLY");
  const bash = spawnSync("bash", ["-n", new URL("weekly_refresh_skips.sh", dir).pathname], { encoding: "utf8" });
  assert.equal(bash.status, 0, bash.stderr);
});


// ---------------- 0.40.0 payment-status (after-payment check): mocked Base RPC, three sources ----------------
const PSA = "https://alch.fixture/v2/SECRETKEY123", PSB = "https://rpc2.fixture/k/SECRET2", PSP = "https://pub.fixture/";
const PS_FROM = "0x" + "a1".repeat(20), PS_NONCE = "0x" + "b2".repeat(32), PS_TX = "0x" + "c3".repeat(32), PS_SELLER = "0x" + "d4".repeat(20), PS_SUBMITTER = "0x" + "e5".repeat(20);
const PS_VB = 1900000000;
const psPad = (a) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const psHex = (n) => "0x" + n.toString(16);
const psNode = (o = {}) => ({ head: 5000, time: PS_VB + 1000, used: false, event: null, receipt: null, fail: false, ...o });
let psChain = {};
const psCalls = [];
function psReceipt({ block, status = 1, to = PS_SELLER, value = 10000, from = PS_FROM, event = "used" }) {
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", U = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
  const logs = [{ address: USDC, topics: [T, psPad(from), psPad(to)], data: psPad(value.toString(16)) }];
  if (event === "used") logs.unshift({ address: USDC, topics: [U, psPad(from), PS_NONCE], data: "0x" });
  return { transactionHash: PS_TX, blockNumber: psHex(block), status: psHex(status), from: PS_SUBMITTER, logs };
}
const psFetch = (orig) => async (url, init = {}) => {
  const n = psChain[String(url)];
  if (!n) return orig(url, init);
  const { method, params } = JSON.parse(init.body);
  psCalls.push([String(url), method]);
  if (n.fail) return new Response("rate limited", { status: 429 });
  const R = (result) => Response.json({ jsonrpc: "2.0", id: 1, result });
  if (method === "eth_getBlockByNumber") return R({ number: psHex(n.head), timestamp: psHex(n.time) });
  if (method === "eth_call") {
    if (n.callFail) return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "call failed" } });
    assert.equal(params[0].to, USDC.toLowerCase()); assert.ok(params[0].data.startsWith("0xe94a0102"));
    assert.equal(params[0].data, "0xe94a0102" + psPad(PS_FROM).slice(2) + PS_NONCE.slice(2), "authorizationState(from, nonce) calldata");
    return R(psPad(n.used ? "1" : "0"));
  }
  if (method === "eth_getLogs") {
    if (n.logsFail) return new Response("limit", { status: 429 });
    assert.deepEqual(params[0].topics.slice(1), [psPad(PS_FROM), PS_NONCE]);
    if (!n.event) return R([]);
    return R([{ address: USDC, topics: [n.event === "canceled" ? "0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81" : "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5", psPad(PS_FROM), PS_NONCE], data: "0x", blockNumber: psHex(n.eventBlock ?? n.head - 50), transactionHash: n.event === "canceled" ? "0x" + "77".repeat(32) : PS_TX }]);
  }
  if (method === "alchemy_getAssetTransfers") {
    if (n.alchFail) return new Response("x", { status: 500 });
    assert.equal(params[0].fromAddress, PS_FROM); assert.deepEqual(params[0].contractAddresses, [USDC.toLowerCase()]); assert.equal(params[0].order, "desc");
    n.atParams = params[0];
    const hs = n.transfers || (n.event === "used" && n.receipt ? [PS_TX] : []);
    return R({ transfers: hs.map((hash) => ({ hash, from: PS_FROM, asset: "USDC" })) });
  }
  if (method === "eth_getTransactionReceipt" && !n.receipt && n.event === "canceled" && n.eventBlock != null) // a cancel tx: AuthorizationCanceled only, no Transfer
    return R({ transactionHash: params[0], blockNumber: psHex(n.eventBlock), status: "0x1", from: PS_FROM, logs: [{ address: USDC, topics: ["0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81", psPad(PS_FROM), PS_NONCE], data: "0x" }] });
  if (method === "eth_getTransactionReceipt") return R(typeof n.receiptFor === "function" ? n.receiptFor(params[0]) : n.receipt);
  return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "nope" } });
};
const PS_PAYLOAD = (o = {}) => b64({
  x402Version: 2,
  accepted: { scheme: "exact", network: "eip155:8453", amount: "10000", asset: USDC, payTo: PS_SELLER, ...(o.accepted || {}) },
  payload: { signature: "0x" + "ee".repeat(65), authorization: { from: PS_FROM, to: PS_SELLER, value: "10000", validAfter: "0", validBefore: String(o.vb ?? PS_VB), nonce: PS_NONCE } },
});
function psD1() {
  const rows = [];
  return { rows, prepare(sql) { return { bind(...a) { return {
    async run() { if (/^INSERT INTO payment_status/.test(sql)) rows.push({ id: a[0], lookup_key: a[1], status: a[2], created_at: a[3], body: a[4] }); return { success: true }; },
    async first() {
      if (/WHERE lookup_key = \?/.test(sql)) { const r = rows.filter((x) => x.lookup_key === a[0]).at(-1); return r ? { body: r.body } : null; }
      if (/WHERE id = \?/.test(sql)) { const r = rows.find((x) => x.id === a[0]); return r ? { body: r.body } : null; }
      return null;
    },
    async all() { return { results: [] }; },
  }; } }; } };
}
const PS = "/v1/products/payment-status";
function psEnv(extra = {}) { return spotEnv({ ALCHEMY_BASE_RPC_URL: PSA, RPC2_BASE_URL: PSB, PAYSTATUS_PUBLIC_RPC: PSP, PAYSTATUS_PUBLIC_RPC2: "off", RECEIPTS_DB: psD1(), SPOT_FREE_PER_DAY: "5", ...extra }); }
async function psSend(body, { envo, headers = {}, client = "ps-agent" } = {}) {
  const orig = globalThis.fetch;
  globalThis.fetch = psFetch(orig);
  try {
    return await send(PS, { envo, method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ client, ...body }) });
  } finally { globalThis.fetch = orig; }
}
const psSet = (a, b, p = psNode({ fail: true })) => { psChain = { [PSA]: a, [PSB]: b, [PSP]: p }; psCalls.length = 0; };

test("0.40.0 payment-status: bare GET/POST/HEAD -> x402 v2 discovery 402 at 20000 with Bazaar metadata, no RPC, nothing used or written", async () => {
  const e = psEnv();
  psSet(psNode(), psNode());
  for (const method of ["GET", "POST"]) {
    const orig = globalThis.fetch; globalThis.fetch = psFetch(orig);
    let r; try { r = await send(PS, { envo: e, method }); } finally { globalThis.fetch = orig; }
    assert.equal(r.status, 402, method);
    assert.equal(r.body.x402Version, 2); assert.equal(r.body.accepts[0].amount, "20000"); assert.equal(r.body.accepts[0].payTo, PAY_TO);
    assert.equal(r.body.discovery, true); assert.match(r.body.error, /Missing payment reference/);
    assert.equal(r.body.extensions.bazaar.info.input.method, "POST");
    assert.deepEqual(unb64(r.headers.get("payment-required")), r.body);
  }
  const h = await worker.fetch(new Request("https://lookup.fixture" + PS, { method: "HEAD" }), e.env, { waitUntil() {} });
  assert.equal(h.status, 402);
  assert.equal(psCalls.length, 0, "no RPC"); assert.equal(e.env.RECEIPTS_DB.rows.length, 0, "no D1 write");
  const f = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e });
  assert.equal(f.body.access.free_used_today, 1, "discovery did not use a free check");
});

test("0.40.0 payment-status: landed (10+ confirmations) -> landed, safe_to_resign false, tx + terms match + claim; final answer stored in D1, served at /v1/receipts/ps-..., cached on repeat; signed receipt verifies", async () => {
  const S = await import("../worker/src/sign.js");
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "ps-test-key" };
  S._addTestKey({ kid: jwk.kid, x: jwk.x }); S._resetSigner();
  const e = psEnv({ RECEIPT_SIGNING_KEY: JSON.stringify(jwk) });
  const rc = psReceipt({ block: 4980 });
  psSet(psNode({ used: true, event: "used", receipt: rc }), psNode({ used: true, event: "used", receipt: rc }));
  const r = await psSend({ payment_payload: PS_PAYLOAD(), seller_url: "https://spot.target.fixture/ps" }, { envo: e });
  assert.equal(r.status, 200);
  const b = r.body;
  assert.equal(b.status, "landed"); assert.equal(b.reason, "settled_onchain");
  assert.equal(b.safe_to_resign, false); assert.equal(b.safe_to_retry_same_payload, true); assert.match(b.same_payload_note, /replay/);
  assert.equal(b.tx.hash, PS_TX); assert.equal(b.tx.confirmations, 21); assert.equal(b.tx.submitter, PS_SUBMITTER); assert.equal(b.tx.basescan_url, "https://basescan.org/tx/" + PS_TX);
  assert.deepEqual(b.tx.transfer, { from: PS_FROM, to: PS_SELLER, value: "10000" });
  assert.deepEqual(b.terms_match, { amount: "match", pay_to: "match", asset: "match", network: "match", source: "payment_payload", compared: "onchain_transfer" });
  assert.equal(b.claim.relevant, true); assert.ok(b.claim.contacts.some((c) => c.role === "facilitator" && c.submitter === PS_SUBMITTER && c.inferred));
  assert.ok(b.claim.contacts.some((c) => c.role === "seller" && c.host === "spot.target.fixture"));
  assert.equal(b.finality.reorg_safe, true); assert.equal(b.rpc.sources_agreed, 2);
  assert.ok(Array.isArray(b.cannot_know) && b.cannot_know.some((x) => /delivered/.test(x)));
  assert.equal(b.access.tier, "free"); assert.equal(b.access.shared_with, "402xAgent check");
  { const u = await psSend({ tx_hash: PS_TX }, { envo: psEnv() }); assert.equal(u.body.receipt, null); assert.match(u.body.signature_note, /unsigned/); }
  // RPC URLs (with keys) never leak
  assert.doesNotMatch(JSON.stringify(b), /SECRETKEY123|SECRET2|alch\.fixture|rpc2\.fixture/);
  assert.deepEqual(b.rpc.sources.map((s) => s.name), ["alchemy", "rpc2"]);
  // signed copy verifies (ed25519 over JCS minus signature)
  assert.equal(b.receipt.kid, "ps-test-key");
  const sig = Uint8Array.from(Buffer.from(b.receipt.signature, "base64url"));
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, publicKey, sig, S.signingInput(b.receipt)), "receipt signature verifies");
  const { receipt, cached, signature_note, access, ...top } = b;
  const { kid, signature, ...signedRest } = receipt;
  assert.deepEqual(top, signedRest, "top-level answer == signed copy");
  // stored (final) and readable
  assert.equal(e.env.RECEIPTS_DB.rows.length, 1); assert.equal(b.stored, true);
  const got = await send("/v1/receipts/" + b.id, { envo: e });
  assert.equal(got.status, 200); assert.equal(got.body.id, b.id); assert.equal(got.body.redacted_v2, true, "0.45.6: public view is redacted + re-signed");
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, publicKey, Uint8Array.from(Buffer.from(got.body.signature, "base64url")), S.signingInput(got.body)), "re-signed public view verifies");
  assert.notEqual(got.body.signature, b.receipt.signature, "old signature never served");
  for (const v of [b.query && b.query.from, b.query && b.query.nonce, b.authorization && b.authorization.from, b.tx && b.tx.hash, b.tx && b.tx.submitter].filter((x) => x && x.length >= 8))
    assert.ok(!JSON.stringify(got.body).toLowerCase().includes(String(v).toLowerCase()), "no buyer data in the public ps- view");
  // repeat: cached, no RPC
  psCalls.length = 0;
  const r2 = await psSend({ payment_payload: PS_PAYLOAD(), seller_url: "https://spot.target.fixture/ps" }, { envo: e });
  assert.equal(r2.body.cached, true); assert.equal(psCalls.length, 0); assert.equal(r2.body.access.free_used_today, 2);
  assert.equal((await send("/v1/receipts/ps-0000000000000000", { envo: e })).status, 404);
  S._resetSigner();
});

test("0.40.0 payment-status strict re-sign rule: not_landed only with two sources + unused + past validBefore+120s; expiry edge; pending; single source; fallback to public; disagreement; canceled; low confirmations; tx-only; terms mismatch", async () => {
  const ask = async (a, b, p, body = { payment_payload: PS_PAYLOAD() }) => { psSet(a, b, p); return psSend(body, { envo: psEnv(), client: "ps-" + Math.random() }); }; // fresh D1 each time (final answers are cached)
  // not_landed: both unused, expired by > margin
  let r = await ask(psNode({ time: PS_VB + 121 }), psNode({ time: PS_VB + 500 }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign, r.body.rpc.sources_agreed], ["not_landed", "expired_unused", true, 2]);
  assert.equal(r.body.authorization.used_onchain, false); assert.equal(r.body.authorization.expired, true);
  assert.equal(r.body.stored, true, "final -> stored");
  assert.ok(!psCalls.some(([u]) => u === PSP), "public node not needed with two sources");
  // Max's condition: not_landed + safe_to_resign rests on authorizationState(from, nonce) eth_call == false from BOTH
  // sources (+ expiry), never on log-search absence: no eth_getLogs is even made for an unused nonce
  { const calls = psCalls.filter(([, m]) => m === "eth_call").map(([u]) => u);
    assert.deepEqual(calls.sort(), [PSA, PSB].sort(), "one authorizationState eth_call per agreeing source");
    assert.equal(psCalls.filter(([, m]) => m === "eth_getLogs").length, 0, "no log search behind not_landed"); }
  // a source whose authorizationState call fails does not count, even if everything else answers (logs empty, head fine)
  r = await ask(psNode(), psNode({ callFail: true }), psNode({ fail: true }));
  assert.deepEqual([r.body.status, r.body.safe_to_resign, r.body.rpc.sources_agreed], ["unknown", false, 1]);
  r = await ask(psNode({ callFail: true }), psNode({ callFail: true }), psNode({ callFail: true }));
  assert.equal(r.status, 503, "no contract read anywhere -> no answer");
  // expiry edge: exactly validBefore + 120 on one source is NOT past the margin
  r = await ask(psNode({ time: PS_VB + 120 }), psNode({ time: PS_VB + 500 }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["pending", "authorization_still_valid", false]);
  assert.equal(r.body.wait_until, new Date((PS_VB + 121) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"));
  assert.equal(r.body.stored, false); assert.equal(r.body.permalink, null);
  // pending: still valid
  r = await ask(psNode({ time: PS_VB - 60 }), psNode({ time: PS_VB - 60 }));
  assert.deepEqual([r.body.status, r.body.safe_to_resign], ["pending", false]);
  // single source: rpc2 + public fail
  r = await ask(psNode(), psNode({ fail: true }), psNode({ fail: true }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign, r.body.rpc.sources_agreed], ["unknown", "single_source", false, 1]);
  assert.deepEqual(r.body.rpc.sources.map((s) => [s.name, s.ok, s.error || null]), [["alchemy", true, null], ["rpc2", false, "http_429"], ["base-public", false, "http_429"]]);
  // fallback: rpc2 fails, public answers -> two sources agree
  r = await ask(psNode(), psNode({ fail: true }), psNode());
  assert.deepEqual([r.body.status, r.body.safe_to_resign, r.body.rpc.sources_agreed], ["not_landed", true, 2]);
  // disagreement: one sees it landed, the other not
  const deep = psReceipt({ block: 4000 });
  r = await ask(psNode({ used: true, event: "used", receipt: deep }), psNode());
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["pending", "sources_disagree", false]);
  // disagreement on the nonce only (one says used, no event found)
  r = await ask(psNode(), psNode({ used: true }));
  assert.deepEqual([r.body.status, r.body.safe_to_resign], ["unknown", false]);
  // canceled
  // canceled: safe only when BOTH sources see AuthorizationCanceled (this authorizer + nonce) with >= 10 confirmations
  r = await ask(psNode({ used: true, event: "canceled", eventBlock: 4991 }), psNode({ used: true, event: "canceled", eventBlock: 4991 }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["canceled", "authorization_canceled", true]);
  r = await ask(psNode({ used: true, event: "canceled", eventBlock: 4992 }), psNode({ used: true, event: "canceled", eventBlock: 4980 }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["canceled", "canceled_low_confirmations", false], "9 confirmations on one source");
  // (0.40.1: Alchemy finds cancels only by reading the cancel tx another source located, so the lone finder is rpc2 here)
  r = await ask(psNode({ fail: true }), psNode({ used: true, event: "canceled", eventBlock: 4000 }), psNode({ fail: true }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["canceled", "canceled_single_source", false]);
  r = await ask(psNode({ used: true }), psNode({ used: true, event: "canceled", eventBlock: 4000 }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["canceled", "canceled_sources_disagree", false]);
  r = await ask(psNode({ used: true, event: "canceled", eventBlock: 4000 }), psNode({ used: true, event: "canceled", eventBlock: 4000 }));
  assert.equal(r.body.authorization.event, "canceled");
  // a source whose eth_getLogs is rate-limited still counts (nonce state) and reads the tx the other source located
  r = await ask(psNode({ used: true, event: "used", receipt: deep }), psNode({ used: true, logsFail: true, receipt: deep }), undefined, { from: PS_FROM, nonce: PS_NONCE });
  assert.deepEqual([r.body.status, r.body.rpc.sources_agreed, r.body.safe_to_resign], ["landed", 2, false]);
  assert.ok(psCalls.some(([u, m]) => u === PSB && m === "eth_getTransactionReceipt"), "second source read the receipt itself");
  // reorg window: landed with 3 confirmations -> pending, not stored
  const shallow = psReceipt({ block: 4998 });
  r = await ask(psNode({ used: true, event: "used", receipt: shallow }), psNode({ used: true, event: "used", receipt: shallow }));
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign, r.body.tx.confirmations, r.body.stored], ["pending", "low_confirmations", false, 3, false]);
  assert.equal(r.body.finality.reorg_safe, false);
  // terms mismatch: money went to another wallet / amount
  const other = psReceipt({ block: 4000, to: "0x" + "99".repeat(20), value: 25000 });
  r = await ask(psNode({ used: true, event: "used", receipt: other }), psNode({ used: true, event: "used", receipt: other }));
  assert.equal(r.body.status, "landed");
  assert.deepEqual([r.body.terms_match.pay_to, r.body.terms_match.amount], ["mismatch", "mismatch"]);
  assert.equal(r.body.claim.relevant, true);
  // explicit terms override + live 402 terms when only seller_url is given
  r = await ask(psNode({ used: true, event: "used", receipt: deep }), psNode({ used: true, event: "used", receipt: deep }), undefined, { from: PS_FROM, nonce: PS_NONCE, terms: { amount: "10000", payTo: PS_SELLER } });
  assert.deepEqual([r.body.terms_match.amount, r.body.terms_match.pay_to, r.body.terms_match.source], ["match", "match", "provided"]);
  // from + nonce without validBefore: unused -> pending, never safe
  r = await ask(psNode(), psNode(), undefined, { from: PS_FROM, nonce: PS_NONCE });
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["pending", "valid_before_unknown", false]);
  r = await ask(psNode(), psNode(), undefined, { from: PS_FROM, nonce: PS_NONCE, valid_before: String(PS_VB) });
  assert.deepEqual([r.body.status, r.body.safe_to_resign], ["not_landed", true]);
  // tx hash only: not found -> pending; reverted -> not_landed but never safe (no nonce check)
  r = await ask(psNode(), psNode(), undefined, { tx_hash: PS_TX });
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["pending", "tx_not_found", false]);
  const rev = psReceipt({ block: 4000, status: 0 });
  r = await ask(psNode({ receipt: rev }), psNode({ receipt: rev }), undefined, { tx_hash: PS_TX });
  assert.deepEqual([r.body.status, r.body.reason, r.body.safe_to_resign], ["not_landed", "tx_reverted", false]);
  r = await ask(psNode({ receipt: deep }), psNode({ receipt: deep }), undefined, { tx_hash: PS_TX });
  assert.deepEqual([r.body.status, r.body.safe_to_resign], ["landed", false]);
  // same-payload retry is always reported safe
  assert.equal(r.body.safe_to_retry_same_payload, true);
});

test("0.40.1 payment-status: every PAID call writes a NEW signed receipt (new ps- id, own D1 row) with payer, amount, settle tx, tier paid, embedding + linking the cached chain answer; free unchanged; verifies", async () => {
  const S = await import("../worker/src/sign.js");
  const { privateKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "ps-paid-key" };
  S._addTestKey({ kid: jwk.kid, x: jwk.x }); S._resetSigner();
  const db = psD1();
  const e = psEnv({ RECEIPT_SIGNING_KEY: JSON.stringify(jwk), SPOT_FREE_PER_DAY: "1", RECEIPTS_DB: db });
  const rc = psReceipt({ block: 4980 });
  psSet(psNode({ used: true, event: "used", receipt: rc }), psNode({ used: true, event: "used", receipt: rc }));
  const free = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-paid" });
  assert.equal(free.body.access.tier, "free"); assert.equal(free.body.payment_received, undefined, "free unchanged"); assert.equal(free.body.tier, undefined);
  const chainId = free.body.id;
  psCalls.length = 0;
  facMode = "ok";
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-paid", headers: { "payment-signature": v2Payment() } });
    assert.equal(r.status, 200); assert.equal(r.body.access.tier, "paid");
    const g = r.body.receipt;
    assert.ok(g && g.signature && g.kid === jwk.kid, "signed");
    assert.match(g.id, /^ps-/); assert.notEqual(g.id, chainId, "new id, not the cached chain answer's");
    assert.equal(g.tier, "paid"); assert.equal(g.status, "landed");
    assert.deepEqual(g.payment_received, { tier: "paid", payer: "0x" + "11".repeat(20), amount_atomic: "20000", amount_usd: "0.02", asset: USDC, network: "eip155:8453", settle_tx: TX, basescan_url: "https://basescan.org/tx/" + TX });
    assert.equal(g.chain_answer.receipt_id, chainId); assert.equal(g.chain_answer.receipt_url, free.body.permalink); assert.match(free.body.permalink, new RegExp(chainId + "$")); assert.equal(g.chain_answer.cached, true, "chain answer reused from D1");
    assert.equal(g.permalink, free.body.permalink.replace(chainId, g.id));
    assert.deepEqual(r.body.payment_received, g.payment_received, "top-level body is the paid body");
    const W = await receiptVerifier();
    assert.equal((await W.verifyReceipt(g, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, true, "paid receipt verifies");
    const tampered = { ...g, payment_received: { ...g.payment_received, payer: "0x" + "22".repeat(20) } };
    assert.equal((await W.verifyReceipt(tampered, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, false, "payer is under the signature");
    const served = await send("/v1/receipts/" + g.id, { envo: e });
    assert.equal(served.status, 200); assert.equal(served.body.id, g.id); assert.equal(served.body.redacted_v2, true);
    assert.equal(served.body.payment_received.settle_tx, undefined); assert.equal(served.body.payment_received.payer, undefined); assert.equal(served.body.payment_received.amount_usd, "0.02");
    assert.ok(!JSON.stringify(served.body).includes(TX.slice(2)) && !JSON.stringify(served.body).includes("11".repeat(20)), "0.45.6: no payer / settle tx in public view");
    assert.equal((await W.verifyReceipt(served.body, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, true, "re-signed view verifies");
    ids.push(g.id);
  }
  assert.notEqual(ids[0], ids[1], "each paid call has its own receipt");
  assert.equal(psCalls.filter(([, m]) => m === "eth_call").length, 0, "paid calls reused the cached final chain answer (no new chain reads)");
  // a later free lookup is still served from the chain answer, not a paid row
  const e2 = psEnv({ RECEIPTS_DB: db });
  const again = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e2, client: "ps-paid-2" });
  assert.equal(again.body.id, chainId); assert.equal(again.body.payment_received, undefined);
});

test("0.40.1 payment-status sources: RPC3_BASE_URL (keyed) sits after Alchemy and ahead of keyless; Alchemy nonce-only lookup uses alchemy_getAssetTransfers (full history) not 10-block getLogs; bounded calls; keyless keep 9,000 blocks", async () => {
  const P = await import("../worker/src/paystatus.js");
  const names = P.rpcSources({ ALCHEMY_BASE_RPC_URL: "https://a.fixture/", RPC3_BASE_URL: "https://k3.fixture/", RPC2_BASE_URL: "https://k2.fixture/" }).map((x) => [x.name, x.kind, x.logWindow]);
  assert.deepEqual(names.slice(0, 3), [["alchemy", "alchemy", 9000], ["rpc3", "keyed", 9000], ["rpc2", "keyless", 9000]]);
  assert.ok(names.slice(3).every(([, k, w]) => k === "keyless" && w === 9000));
  assert.equal(P.rpcSources({ RPC3_BASE_URL: "http://insecure.fixture/" }).some((x) => x.name === "rpc3"), false, "https only");
  assert.equal(P.rpcSources({ RPC3_BASE_URL: "https://k3.fixture/", PAYSTATUS_RPC3_LOG_WINDOW: "50000" }).find((x) => x.name === "rpc3").logWindow, 50000);
  // nonce-only lookup of an OLD payment (event far outside 9,000 blocks): Alchemy finds it via transfers, the keyless one cross-reads the tx
  const old = psReceipt({ block: 100 });
  const others = Array.from({ length: 30 }, (_, i) => "0x" + (i + 1).toString(16).padStart(64, "0"));
  psSet(psNode({ head: 500000, used: true, transfers: [...others.slice(0, 7), PS_TX, ...others.slice(7)], receiptFor: (h) => (h === PS_TX ? old : psReceipt({ block: 90, event: "none" })) }), psNode({ head: 500000, used: true, receiptFor: (h) => (h === PS_TX ? old : null) }));
  let r = await psSend({ from: PS_FROM, nonce: PS_NONCE }, { envo: psEnv(), client: "ps-old" });
  assert.deepEqual([r.body.status, r.body.rpc.sources_agreed], ["landed", 2]);
  assert.equal(r.body.tx.hash, PS_TX);
  const aCalls = psCalls.filter(([u]) => u === PSA).map(([, m]) => m);
  assert.equal(aCalls.filter((m) => m === "eth_getLogs").length, 0, "no getLogs on Alchemy (free tier: 10-block range)");
  assert.equal(aCalls.filter((m) => m === "alchemy_getAssetTransfers").length, 1);
  assert.equal(aCalls.filter((m) => m === "eth_getTransactionReceipt").length, 10, "stops at the batch with the hit (2 batches of 5)");
  const bLogs = psCalls.filter(([u, m]) => u === PSB && m === "eth_getLogs").length;
  assert.ok(bLogs >= 1, "keyless source still searches its 9,000-block window");
  // bound: no hit in 30 candidates -> at most 20 receipts read, then honest unknown
  psSet(psNode({ head: 500000, used: true, transfers: others, receiptFor: () => psReceipt({ block: 90, event: "none" }) }), psNode({ head: 500000, used: true }));
  r = await psSend({ from: PS_FROM, nonce: PS_NONCE }, { envo: psEnv(), client: "ps-old2" });
  assert.equal(r.body.status, "unknown"); assert.equal(r.body.safe_to_resign, false);
  const n = psCalls.filter(([u, m]) => u === PSA && m === "eth_getTransactionReceipt").length;
  assert.equal(n, 20, "bounded at PS_ALCH_MAX_RECEIPTS");
  assert.ok(psCalls.filter(([u]) => u === PSA).length <= 1 + 1 + 1 + 20, "head + eth_call + transfers + <=20 receipts");
  // expired validBefore narrows the transfers search toward that time
  psSet(psNode({ head: 500000, used: true, transfers: [PS_TX], receiptFor: () => old }), psNode({ head: 500000, used: true, receiptFor: () => old }));
  await psSend({ from: PS_FROM, nonce: PS_NONCE, valid_before: PS_VB }, { envo: psEnv(), client: "ps-old3" });
  assert.notEqual(psChain[PSA].atParams.toBlock, "latest");
  // Alchemy transfers call failing is non-fatal (nonce state still counts) and never makes re-signing safe
  psSet(psNode({ used: true, alchFail: true }), psNode({ used: true }));
  r = await psSend({ from: PS_FROM, nonce: PS_NONCE }, { envo: psEnv(), client: "ps-old4" });
  assert.equal(r.body.safe_to_resign, false);
});

// 0.41.0 hosted mode: a D1 layer that adds integrators + hosted_usage on top of an existing fake
function hostedD1(inner) {
  const integ = [], usage = [];
  return { integ, usage, rows: inner.rows, prepare(sql) {
    if (!/integrators|hosted_usage/.test(sql)) return inner.prepare(sql);
    return { bind(...a) { return {
      async run() { if (/^INSERT INTO hosted_usage/.test(sql)) { const [receipt_id, integrator_id, product, created_at, month, price_atomic, band, end_user_hash] = a; usage.push({ receipt_id, integrator_id, product, created_at, month, price_atomic, band, end_user_hash, invoiced: 0 }); } return { success: true }; },
      async first() {
        if (/FROM integrators WHERE id = \?/.test(sql)) return integ.find((x) => x.id === a[0]) || null;
        if (/FROM hosted_usage WHERE integrator_id = \?2/.test(sql)) { const [month, id] = a; const u = usage.filter((x) => x.integrator_id === id);
          return { total: u.length, month_checks: u.filter((x) => x.month === month).length, month_billable: u.filter((x) => x.month === month && x.price_atomic > 0).length, outstanding_atomic: u.filter((x) => !x.invoiced).reduce((t, x) => t + Number(x.price_atomic), 0) }; }
        return null;
      },
      async all() { return { results: [] }; },
    }; } };
  } };
}
const H_PEPPER = "test-pepper-not-real";
async function hostedKey(db, { id = "0a1b2c3d", name = "internal-test", status = "active", free_total = 1000, first_invoice_paid = 0 } = {}) {
  const Hm = await import("../worker/src/hosted.js");
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  db.integ.push({ id, name, status, key_hash: await Hm.keyHash(H_PEPPER, secret), free_total, first_invoice_paid });
  return "402x_live_" + id + "_" + secret;
}
const norm = (t) => String(t).replace(/\b(sc|ps)-[0-9a-f]{16}\b/g, "ID").replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "TS").replace(/"(used|free_used_today|free_remaining_today|latency_ms|elapsed_ms|probed_at)":[^,}]+/g, '"$1":X');

test("0.41.0 hosted: calls WITHOUT a key are byte-for-byte unchanged (pepper + integrators present or not; a non-402x Bearer is ignored)", async () => {
  spotTargetMode = "402";
  const run = async (extra, headers = {}) => {
    const e = spotEnv({ RECEIPTS_DB: hostedD1(fakeD1()), ...extra });
    const a = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/nokey") + "&client=nokey", { envo: e, headers });
    psSet(psNode(), psNode());
    const b = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: { ...e, env: { ...e.env, ALCHEMY_BASE_RPC_URL: PSA, RPC2_BASE_URL: PSB, PAYSTATUS_PUBLIC_RPC: PSP, PAYSTATUS_PUBLIC_RPC2: "off" } }, client: "nokey", headers });
    return [a.status, norm(JSON.stringify(a.body)), [...a.headers.keys()].sort().join(","), b.status, norm(JSON.stringify(b.body)), [...b.headers.keys()].sort().join(",")];
  };
  const base = await run({});
  assert.deepEqual(await run({ HOSTED_KEY_PEPPER: H_PEPPER }), base, "pepper set, no key");
  assert.deepEqual(await run({ HOSTED_KEY_PEPPER: H_PEPPER }, { authorization: "Bearer some-other-token" }), base, "non-402x bearer is not a key");
  assert.ok(!base[1].includes("hosted") && !base[4].includes("\"hosted\""));
  const Hm = await import("../worker/src/hosted.js");
  assert.equal(Hm.hostedKeyFrom(new Request("https://x.fixture/")), null);
});

test("0.41.0 hosted spot-check: valid key -> tier hosted, full answer, no free counter, payment header ignored, usage metered, signed receipt with hosted block verifies; bad/revoked/no-pepper refused; /v1/integrators/me", async () => {
  const S = await import("../worker/src/sign.js");
  const { privateKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "hosted-key" };
  S._addTestKey({ kid: jwk.kid, x: jwk.x }); S._resetSigner();
  const db = hostedD1(fakeD1());
  const key = await hostedKey(db);
  const e = spotEnv({ RECEIPTS_DB: db, HOSTED_KEY_PEPPER: H_PEPPER, RECEIPT_SIGNING_KEY: JSON.stringify(jwk), SPOT_FREE_PER_DAY: "0" });
  spotTargetMode = "402"; facCalls.length = 0;
  const W = await receiptVerifier();
  for (let i = 0; i < 2; i++) {
    const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/h" + i) + "&client=hosted-agent", { envo: e, headers: { authorization: "Bearer " + key, "x-402xagent-end-user": "agent-42", "payment-signature": spotPayment({ amount: "20000" }) } });
    assert.equal(r.status, 200);
    assert.equal(r.body.access.tier, "hosted"); assert.equal(r.body.access.integrator, "0a1b2c3d"); assert.equal(r.body.access.band, "free_allowance"); assert.equal(r.body.access.price_atomic, "0"); assert.equal(r.body.access.billed_on, "invoice");
    assert.match(r.body.access.end_user_hash, /^[0-9a-f]{24}$/); assert.ok(!JSON.stringify(r.body).includes("agent-42"));
    assert.ok(r.body.pay_to, "full answer (not the free redacted shape)");
    const row = db.rows.find((x) => x.id === r.body.receipt_id); const stored = JSON.parse(row.body);
    const g = stored.signed_view || stored;
    const rc = await send("/v1/receipts/" + r.body.receipt_id, { envo: e }); const sv = rc.body.receipt || rc.body;
    assert.equal(sv.access_tier, "hosted"); assert.equal(sv.hosted.integrator, "0a1b2c3d"); assert.equal(sv.hosted.band, "free_allowance");
    assert.equal((await W.verifyReceipt(sv, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, true);
    assert.equal((await W.verifyReceipt({ ...sv, hosted: { ...sv.hosted, band: "volume" } }, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, false);
    void g;
  }
  assert.equal(facCalls.length, 0, "no x402 settle for hosted calls");
  assert.deepEqual(db.usage.map((u) => [u.integrator_id, u.product, u.price_atomic, u.band]), [["0a1b2c3d", "spot", 0, "free_allowance"], ["0a1b2c3d", "spot", 0, "free_allowance"]]);
  const me = await send("/v1/integrators/me", { envo: e, headers: { authorization: "Bearer " + key } });
  assert.equal(me.status, 200); assert.equal(me.body.meter.total, 2); assert.equal(me.body.next_check.band, "free_allowance"); assert.equal(me.body.credit_limit_atomic, "20000000");
  // refusals never fall back to free
  for (const [hdrs, status, code] of [[{ authorization: "Bearer 402x_live_0a1b2c3d_" + "A".repeat(43) }, 401, "bad_key"], [{ "x-402xagent-key": "nope" }, 401, "bad_key"]]) {
    const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/bad") + "&client=hosted-agent", { envo: e, headers: hdrs });
    assert.deepEqual([r.status, r.body.code], [status, code]);
  }
  db.integ[0].status = "revoked";
  let r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/rev") + "&client=hosted-agent", { envo: e, headers: { authorization: "Bearer " + key } });
  assert.deepEqual([r.status, r.body.code], [401, "key_revoked"]);
  const e0 = spotEnv({ RECEIPTS_DB: db });
  r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/np") + "&client=hosted-agent", { envo: e0, headers: { authorization: "Bearer " + key } });
  assert.deepEqual([r.status, r.body.code], [501, "hosted_not_enabled"]);
  assert.equal(db.usage.length, 2, "refused calls are not metered");
});

test("0.41.0 hosted pricing: 1,000 free lifetime, then $0.02, then marginal $0.01 after 1,000 billable in the UTC month; cached billable; credit limit $20 -> x402 fallback, $100 after first paid invoice; rate limit", async () => {
  const Hm = await import("../worker/src/hosted.js");
  const month = Hm.utcMonth();
  assert.deepEqual(Hm.hostedPrice({ total: 999, month_billable: 0 }, { free_total: 1000 }), { price_atomic: 0, band: "free_allowance" });
  assert.deepEqual(Hm.hostedPrice({ total: 1000, month_billable: 0 }, { free_total: 1000 }), { price_atomic: 20000, band: "standard" });
  assert.deepEqual(Hm.hostedPrice({ total: 5000, month_billable: 999 }, {}), { price_atomic: 20000, band: "standard" }, "the 1,000th billable is still $0.02");
  assert.deepEqual(Hm.hostedPrice({ total: 5000, month_billable: 1000 }, {}), { price_atomic: 10000, band: "volume" }, "1,001st is $0.01");
  assert.equal(Hm.creditLimitAtomic({ first_invoice_paid: 0 }), 20000000); assert.equal(Hm.creditLimitAtomic({ first_invoice_paid: 1 }), 100000000);
  const db = hostedD1(fakeD1());
  const key = await hostedKey(db, { free_total: 1 });
  const e = spotEnv({ RECEIPTS_DB: db, HOSTED_KEY_PEPPER: H_PEPPER, SPOT_FREE_PER_DAY: "5" });
  spotTargetMode = "402";
  const call = (p, extra = {}) => send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/" + p) + "&client=hp", { envo: e, headers: { authorization: "Bearer " + key, ...extra } });
  assert.equal((await call("a")).body.access.band, "free_allowance");
  let r = await call("a"); // same url again: cached probe answer, still billable
  assert.deepEqual([r.body.access.band, r.body.access.price_atomic], ["standard", "20000"]);
  assert.equal(db.usage.at(-1).price_atomic, 20000);
  // last month's checks do not count toward this month's volume band
  for (let i = 0; i < 1000; i++) db.usage.push({ receipt_id: "old" + i, integrator_id: "0a1b2c3d", product: "spot", month: "2000-01", price_atomic: 20000, band: "standard", invoiced: 1 });
  assert.equal((await call("b")).body.access.band, "standard");
  for (let i = 0; i < 998; i++) db.usage.push({ receipt_id: "m" + i, integrator_id: "0a1b2c3d", product: "spot", month, price_atomic: 20000, band: "standard", invoiced: 1 });
  r = await call("c"); assert.equal(r.body.access.band, "volume", "after 1,000 billable this month"); assert.equal(r.body.access.price_atomic, "10000");
  // credit limit: $20 outstanding (uninvoiced) -> normal path (here: the normal 5 free/day), header says why, not metered
  db.usage.push({ receipt_id: "owed", integrator_id: "0a1b2c3d", product: "spot", month, price_atomic: 19990000, band: "standard", invoiced: 0 });
  const n = db.usage.length;
  r = await call("d");
  assert.equal(r.body.access.tier, "free"); assert.equal(r.headers.get("x-402xagent-hosted"), "fallback: credit_limit"); assert.equal(db.usage.length, n);
  db.integ[0].first_invoice_paid = 1;
  r = await call("d"); assert.equal(r.body.access.tier, "hosted", "limit is $100 after the first paid invoice");
  // rate limit per key per minute
  const e1 = spotEnv({ RECEIPTS_DB: db, HOSTED_KEY_PEPPER: H_PEPPER, HOSTED_PER_MIN: "1" });
  const c1 = (p) => send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/" + p) + "&client=hp", { envo: e1, headers: { "x-402xagent-key": key } });
  assert.equal((await c1("r1")).status, 200);
  r = await c1("r2"); assert.deepEqual([r.status, r.body.code], [429, "hosted_rate_limited"]);
});

test("0.41.0 hosted payment-status: own new ps- receipt (tier hosted, hosted block, chain answer embedded), signed + verifies, cached chain answer still billable, no free counter or x402", async () => {
  const S = await import("../worker/src/sign.js");
  const { privateKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "hosted-ps-key" };
  S._addTestKey({ kid: jwk.kid, x: jwk.x }); S._resetSigner();
  const db = hostedD1(psD1());
  const key = await hostedKey(db);
  const e = psEnv({ RECEIPTS_DB: db, HOSTED_KEY_PEPPER: H_PEPPER, RECEIPT_SIGNING_KEY: JSON.stringify(jwk), SPOT_FREE_PER_DAY: "0" });
  const rc = psReceipt({ block: 4980 });
  psSet(psNode({ used: true, event: "used", receipt: rc }), psNode({ used: true, event: "used", receipt: rc }));
  const W = await receiptVerifier();
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-h", headers: { authorization: "Bearer " + key } });
    assert.equal(r.status, 200); assert.equal(r.body.access.tier, "hosted");
    const g = r.body.receipt;
    assert.equal(g.tier, "hosted"); assert.equal(g.hosted.integrator, "0a1b2c3d"); assert.equal(g.payment_received, undefined); assert.equal(g.status, "landed");
    assert.equal(g.chain_answer.cached, i === 1);
    assert.equal((await W.verifyReceipt(g, { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } })).valid, true);
    ids.push(g.id);
  }
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(db.usage.map((u) => [u.receipt_id, u.product]), ids.map((id) => [id, "payment-status"]), "cached answer billable too");
});

test("0.40.0 payment-status: chain outage -> 503 (nothing charged, no free check); 400s; shared free counter with the check, then 402, then paid via x402; MCP tool", async () => {
  const e = psEnv({ SPOT_FREE_PER_DAY: "2" });
  psSet(psNode({ fail: true }), psNode({ fail: true }), psNode({ fail: true }));
  let r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-shared" });
  assert.equal(r.status, 503); assert.equal(r.body.code, "chain_unavailable"); assert.equal(r.body.safe_to_resign, false); assert.equal(r.headers.get("retry-after"), "30");
  assert.doesNotMatch(JSON.stringify(r.body), /SECRET|alch\.fixture/);
  for (const [b, code] of [[{ nonce: "0x12" , from: PS_FROM }, "bad_nonce"], [{ tx_hash: PS_TX, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, "unsupported_network"], [{ tx_hash: PS_TX, asset: "0x" + "00".repeat(20) }, "unsupported_asset"], [{ payment_payload: PS_PAYLOAD(), nonce: "0x" + "ff".repeat(32) }, "inconsistent"], [{ payment_payload: "not base64!" }, "bad_payload"], [{ from: PS_FROM }, "missing_reference"], [{ payment_payload: PS_PAYLOAD({ accepted: { network: "eip155:1" } }) }, "unsupported_network"]]) {
    r = await psSend(b, { envo: e, client: "ps-shared" });
    assert.equal(r.status, 400, code); assert.equal(r.body.code, code);
  }
  // shared counter: one free spot-check + one free payment-status = 2 free/day, then 402
  spotTargetMode = "402";
  const sc = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/ps-shared") + "&client=ps-shared", { envo: e });
  assert.equal(sc.body.access.tier, "free"); assert.equal(sc.body.access.free_used_today, 1, "503 and 400s used nothing");
  psSet(psNode(), psNode());
  r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-shared" });
  assert.equal(r.body.access.free_used_today, 2);
  r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-shared" });
  assert.equal(r.status, 402); assert.equal(r.body.accepts[0].amount, "20000"); assert.match(r.body.error, /shared with the 402xAgent check/);
  const sc2 = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/ps-shared2") + "&client=ps-shared", { envo: e });
  assert.equal(sc2.status, 402, "the check sees the same counter");
  // paid via x402 (our own PAYMENT-SIGNATURE header; the subject payment is in the body)
  facMode = "ok";
  r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-shared", headers: { "payment-signature": v2Payment() } });
  assert.equal(r.status, 200); assert.equal(r.body.access.tier, "paid"); assert.equal(r.body.access.charged_usd, "0.02"); assert.ok(r.headers.get("payment-response"));
  // a wrong-amount payment header is refused before any settle
  r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e, client: "ps-shared", headers: { "payment-signature": v2Payment({ amount: "10000" }) } });
  assert.equal(r.status, 402); assert.match(r.body.error, /amount does not match/);
  // per-network free cap (shared with the check): 3 free per network, across client names
  const e3 = psEnv({ SPOT_FREE_PER_IP_DAY: "3" });
  psSet(psNode(), psNode());
  for (let i = 0; i < 2; i++) assert.equal((await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e3, client: "ps-ipcap-" + i })).body.access.tier, "free");
  assert.equal((await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/ipcap") + "&client=ps-ipcap-x", { envo: e3 })).body.access.tier, "free", "3rd free on this network (a check)");
  r = await psSend({ payment_payload: PS_PAYLOAD() }, { envo: e3, client: "ps-ipcap-new" });
  assert.equal(r.status, 402); assert.match(r.body.error, /per UTC day from one network/);
  assert.equal((await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/ipcap2") + "&client=ps-ipcap-y", { envo: e3 })).status, 429, "the check sees the same network cap");
  // MCP tool
  const orig = globalThis.fetch; globalThis.fetch = psFetch(orig);
  try {
    const e2 = psEnv();
    const t = await send("/mcp", { envo: e2, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "payment_status", arguments: { payment_payload: PS_PAYLOAD() } } }) });
    const data = JSON.parse(t.body.result.content[0].text);
    assert.equal(data.status, "not_landed"); assert.equal(data.safe_to_resign, true);
    const t2 = await send("/mcp", { envo: e2, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "payment_status", arguments: {} } }) });
    assert.equal(t2.body.result.isError, true);
  } finally { globalThis.fetch = orig; }
  // docs surfaces
  const wk = await send("/.well-known/x402", { envo: e });
  assert.ok(wk.body.resourceCatalog.some((x) => x.url.endsWith("/v1/products/payment-status") && x.accepts[0].amount === "20000"));
  const oa = await send("/openapi.json", { envo: e });
  assert.ok(oa.body.paths["/v1/products/payment-status"].post);
  const llms = await (await worker.fetch(new Request("https://lookup.fixture/llms.txt"), e.env, { waitUntil() {} })).text();
  assert.match(llms, /payment-status/); assert.match(llms, /safe_to_resign/);
  const docs = await (await worker.fetch(new Request("https://402xagent.com/docs/payment-status", { headers: { accept: "text/html" } }), e.env, { waitUntil() {} })).text();
  assert.match(docs, /id="payment-status"/);
  assert.match(docs, /\$0\.02/); assert.match(docs, /same 5 free per day/);
  const pr = await (await worker.fetch(new Request("https://402xagent.com/pricing", { headers: { accept: "text/html" } }), e.env, { waitUntil() {} })).text();
  assert.match(pr, /<tr id="payment-status"><th scope="row">Payment Status<\/th>[\s\S]*?\$0\.02 per lookup, flat, after the same \d+ free checks per day \(shared with the check/); // 0.58.3 table
  assert.match(pr, /href="\/docs\/payment-status"/); // 0.58.6: the product page
});

test("0.40.0 paystatus unit: payload decode (v1 + v2), selectors/topics, rpcSources order + 'off', decide() never sets safe_to_resign without two sources", async () => {
  const P = await import("../worker/src/paystatus.js");
  const d2 = P.decodeSubjectPayload(PS_PAYLOAD());
  assert.deepEqual([d2.from, d2.nonce, d2.valid_before, d2.network, d2.terms.payTo], [PS_FROM, PS_NONCE, PS_VB, "eip155:8453", PS_SELLER]);
  const d1 = P.decodeSubjectPayload(b64({ x402Version: 1, scheme: "exact", network: "base", payload: { authorization: { from: PS_FROM, to: PS_SELLER, value: "1", validAfter: "0", validBefore: "5", nonce: PS_NONCE } } }));
  assert.equal(d1.network, "eip155:8453"); assert.equal(d1.terms, null);
  assert.equal(P.SEL_AUTHORIZATION_STATE, "0xe94a0102");
  assert.deepEqual(P.rpcSources({ ALCHEMY_BASE_RPC_URL: PSA, RPC2_BASE_URL: PSB }).map((s) => s.name), ["alchemy", "rpc2", "base-public", "drpc"]);
  assert.deepEqual(P.rpcSources({ RPC2_BASE_URL: "off", PAYSTATUS_PUBLIC_RPC: "off" }), []);
  assert.deepEqual(P.rpcSources({}).map((s) => [s.name, s.url]), [["rpc2", "https://base-rpc.publicnode.com"], ["base-public", "https://mainnet.base.org"], ["drpc", "https://base.drpc.org"]], "keyless defaults: three different operators");
  // log window: <= 9000 blocks; anchored near validBefore when it is older than ~5h
  const seen = [];
  const f = async (u, i) => { const { method, params } = JSON.parse(i.body); seen.push([method, params]);
    if (method === "eth_getBlockByNumber") return Response.json({ result: { number: "0x" + (1000000).toString(16), timestamp: "0x" + (PS_VB + 86400).toString(16) } });
    if (method === "eth_call") return Response.json({ result: "0x" + "0".repeat(63) + "1" });
    return Response.json({ result: [] }); };
  await P.readSource({ name: "t", url: "https://t.fixture" }, { from: PS_FROM, nonce: PS_NONCE, valid_before: PS_VB }, f);
  const lg = seen.find((x) => x[0] === "eth_getLogs")[1][0];
  assert.equal(parseInt(lg.toBlock, 16), 1000000 - 43200 + 150); assert.equal(parseInt(lg.toBlock, 16) - parseInt(lg.fromBlock, 16), 9000);
  const v = (o) => ({ name: "x", ok: true, head: 10, head_time: PS_VB + 999, state: false, receipt: null, event: null, ...o });
  const q = { from: PS_FROM, nonce: PS_NONCE, valid_before: PS_VB };
  assert.equal(P.decide([v({})], q).safe_to_resign, false);
  assert.equal(P.decide([v({}), { name: "y", ok: false, error: "unreachable" }], q).safe_to_resign, false);
  assert.equal(P.decide([v({}), v({ name: "y" })], q).safe_to_resign, true);
  assert.equal(P.decide([v({}), v({ name: "y", head_time: PS_VB })], q).safe_to_resign, false);
  assert.deepEqual(P.decide([{ name: "x", ok: false }], q), { error: "chain_unavailable" });
});

test("0.42.0 opt-in check_expiry: expired 402 -> skip/challenge_expired; skew cap 300; absent param unchanged; docs worked example", async () => {
  facMode = "ok";
  const strip = (b) => JSON.parse(JSON.stringify(b, (k, v) => (["checked_at", "id", "receipt_id", "receipt", "receipt_url", "signature", "ts", "generated_at", "last_checked", "check_id"].includes(k) ? undefined : v)));
  const run = async (mode, extra, client) => {
    spotTargetMode = mode;
    const e = spotEnv();
    return send("/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&claimed_price=0.001&client=" + client + extra, { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  };
  const exp = await run("expired", "&check_expiry=1", "exp-1");
  assert.equal(exp.status, 200);
  assert.equal(exp.body.verdict, "skip");
  assert.equal(exp.body.reason_code, "challenge_expired");
  assert.equal(exp.body.expiry_check.expired, true);
  const soon = await run("expiring", "&check_expiry=1&skew_s=9999", "exp-2"); // skew capped at 300 > 120 s left
  assert.equal(soon.body.reason_code, "challenge_expired");
  assert.equal(soon.body.expiry_check.skew_s, 300);
  const soonDef = await run("expiring", "&check_expiry=1", "exp-3"); // default 30 s < 120 s left
  assert.equal(soonDef.body.verdict, "pay");
  assert.equal(soonDef.body.expiry_check.expired, false);
  const fut = await run("future", "&check_expiry=1", "exp-4");
  assert.equal(fut.body.verdict, "pay");
  for (const m of ["expired", "402", "future"]) {
    const off = await run(m, "", "exp-off");
    assert.equal(off.body.verdict, "pay", m + " without the param must keep its old verdict");
    assert.ok(!("expiry_check" in off.body));
    const off2 = await run(m, "&check_expiry=0", "exp-off");
    assert.deepEqual(Object.keys(off2.body).sort(), Object.keys(off.body).sort());
  }
  spotTargetMode = "402";
  const e2 = spotEnv();
  const html = await (await worker.fetch(new Request("https://lookup.fixture/docs", { headers: { "user-agent": "agent-x/1.0" } }), e2.env, { waitUntil() {} })).text();
  assert.ok(html.includes('id="payment-status-example"') && html.includes('id="expiry-check"'), "0.58.6: the old anchors stay on /docs as pointers");
  const psPage = await (await worker.fetch(new Request("https://lookup.fixture/docs/payment-status", { headers: { "user-agent": "agent-x/1.0" } }), e2.env, { waitUntil() {} })).text();
  const ckPage = await (await worker.fetch(new Request("https://lookup.fixture/docs/check", { headers: { "user-agent": "agent-x/1.0" } }), e2.env, { waitUntil() {} })).text();
  assert.ok(psPage.includes('id="payment-status-example"') && psPage.includes("https://402xagent.com/v1/receipts/ps-65a4fdffae01d2b6") && ckPage.includes('id="expiry-check"'), "0.58.6: the sections live on the product pages");
  const rj = (await send("/rules.json", { envo: spotEnv() })).body;
  assert.ok(rj.reason_codes.some((r) => r.code === "challenge_expired"));
});

test("0.42.1 self-check: own hosts are served in-process (same-zone fetch fails), others still use fetch; spot-check route never recursed", async () => {
  const L = await import("../worker/src/lib.js");
  assert.ok(L.isOwnHost("api.402xagent.com") && L.isOwnHost("402xagent.com") && L.isOwnHost("payscout.dev") && L.isOwnHost("verified-catalog-lookup.abc.workers.dev"));
  assert.ok(!L.isOwnHost("evil402xagent.com") && !L.isOwnHost("402xagent.com.evil.fixture") && !L.isOwnHost("other.abc.workers.dev"));
  let outer = [];
  const base = async (u) => { outer.push(String(u)); return new Response("same-zone", { status: 522 }); };
  const e = spotEnv();
  const f = L.selfFetch(e.env, base);
  const r = await f("https://api.402xagent.com/v1/lookup/paid?task=web-search", { headers: { accept: "application/json" } });
  assert.equal(r.status, 402, "own host answered in-process");
  assert.equal(outer.length, 0);
  await f("https://spot.target.fixture/api"); await f("https://api.402xagent.com/v1/products/endpoint-spot-check?url=x"); await f("http://api.402xagent.com/v1/lookup/paid");
  assert.equal(outer.length, 3, "external host, the spot-check route and non-https all go through normal fetch");
  const s = await send("/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://api.402xagent.com/v1/lookup/paid?task=web-search") + "&client=self-1", { envo: e });
  assert.equal(s.status, 200);
  assert.notEqual(s.body.reason_code, "server_error");
  assert.equal(s.body.verdict, "pay", JSON.stringify(s.body).slice(0, 300));
});

// ---------------------------------------------------------------- 0.45.5: crawler-safe templates
test("0.45.5: paths with literal or encoded {placeholder} get a cheap 400 unfilled_template, never touching env (no D1/KV/fetch)", async () => {
  const touched = [];
  const env = new Proxy({}, { get(_, k) { touched.push(String(k)); throw new Error("env touched: " + String(k)); } });
  const ofetch = globalThis.fetch; let fetched = 0; globalThis.fetch = async () => { fetched++; throw new Error("no fetch"); };
  try {
    for (const p of ["/reputation/%7Bhost%7D", "/v1/receipts/%7Bid%7D", "/badge/%7Bhost%7D", "/badge/%7bhost%7d.svg", "/reputation/{host}.json", "/x/%7D", "/v1/receipts/{id}"]) {
      const res = await worker.fetch(new Request("https://api.402xagent.com" + p), env, { waitUntil() {} });
      assert.equal(res.status, 400, p);
      assert.match(res.headers.get("content-type"), /application\/json/);
      const ub = await res.json(); // 0.48.0: + field/expected/received/openapi
      assert.deepEqual({ error: ub.error, message: ub.message, docs: ub.docs }, { error: "unfilled_template", message: "Replace {placeholder} with a real value", docs: "https://402xagent.com/llms.txt" }, p);
      assert.equal(ub.field, "path", p); assert.ok(ub.expected && ub.received, p); assert.equal(ub.openapi, "https://api.402xagent.com/openapi.json");
    }
  } finally { globalThis.fetch = ofetch; }
  assert.deepEqual(touched, []); assert.equal(fetched, 0);
  // a brace only in the query string is not a template path
  assert.notEqual((await send("/health?x=%7Bid%7D")).body.error, "unfilled_template");
});

test("0.45.5: no bare {placeholder} templates a crawler could follow in llms.txt, docs, skips summary, home or OpenAPI prose; OpenAPI path params carry real examples", async () => {
  const BARE = /\{(host|id|param|slug|name|domain|endpoint)\}|%7B|sc-<id>/i;
  for (const p of ["/llms.txt", "/docs", "/", "/v1/receipts", "/.well-known/x402", "/rules.json", "/blog"]) {
    const e = meteredEnv();
    const res = await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept: p === "/docs" || p === "/" || p === "/blog" ? "text/html" : "*/*" } }), e.env, { waitUntil() {} });
    const txt = await res.text();
    const m = txt.match(BARE); assert.equal(m, null, p + ": " + (m && txt.slice(Math.max(0, m.index - 80), m.index + 40)));
  }
  const oa = (await send("/openapi.json")).body;
  for (const [k, ops] of Object.entries(oa.paths)) {
    const tpl = [...k.matchAll(/\{([a-z_]+)\}/g)].map((x) => x[1]);
    for (const op of Object.values(ops)) {
      assert.equal(BARE.test(JSON.stringify({ ...op, parameters: undefined })), false, k + ": template in prose");
      for (const n of tpl) { const prm = (op.parameters || []).find((x) => x.name === n && x.in === "path"); assert.ok(prm && prm.required && prm.example, k + " param " + n); }
    }
  }
  const { paths, ...rest } = oa; assert.equal(BARE.test(JSON.stringify(rest)), false, "templates only in paths keys");
  assert.equal(oa.paths["/v1/receipts/{id}"].get.parameters[0].example, "006776f7b6");
});

// ---------------------------------------------------------------- 0.45.6: privacy hotfix
test("0.45.6 privacy sweep: no buyer wallet, settle tx, payment proof, nonce or client in any public view (sc- legacy signed + new, ps- legacy, lists, by-url, MCP); re-signed views verify; ids stable", async () => {
  const S = await import("../worker/src/sign.js");
  const { privateKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "privacy-key" };
  S._addTestKey({ kid: jwk.kid, x: jwk.x }); S._resetSigner();
  const W = await receiptVerifier();
  const keys = { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } };
  const BUYER = "0x" + "b7".repeat(20), TXH = "0x" + "e4".repeat(32), NONCE = "0x" + "9c".repeat(32), SELLER = "0x" + "5e".repeat(20), CLIENT = "privacy-client-77", IPV = "198.51.100.23";
  const SECRETS = [BUYER, TXH, NONCE, CLIENT, IPV, TXH.slice(2), BUYER.slice(2), NONCE.slice(2)];
  const clean = (label, body) => { const t = JSON.stringify(body).toLowerCase(); for (const x of SECRETS) assert.ok(!t.includes(x.toLowerCase()), label + " leaks " + x.slice(0, 10)); for (const k of ["settle_tx", "basescan_url", "submitter", "payment_payload", "payer\"", "client_ip"]) assert.ok(!t.includes('"' + k.replace('"', '')), label + " has " + k); };
  const env = spotEnv({ RECEIPT_SIGNING_KEY: JSON.stringify(jwk), RECEIPTS_DB: fakeD1() });
  const db = env.env.RECEIPTS_DB;
  const U = "https://seller.privacy.fixture/api";
  const base = (id, at) => ({ id, url: U, access_tier: "paid", method: "GET", checked_at: at, check_type: "live", mode: "live", verdict: "pay", reason: "payment request matches the listed price",
    live_402: { http_status: 402, x402_challenge: true, accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC, amount_atomic: "10000", pay_to: SELLER }], error: null, free_trial: null },
    payment_received: { tier: "paid", payer: BUYER, amount_atomic: "20000", amount_usd: "0.02", asset: USDC, network: "eip155:8453", settle_tx: TXH, basescan_url: "https://basescan.org/tx/" + TXH },
    client: CLIENT, ip: IPV, payment_payload: { authorization: { from: BUYER, nonce: NONCE } }, note: "settled by " + BUYER, permalink: "https://402xagent.com/v1/receipts/" + id });
  const ins = (r) => db.prepare("INSERT INTO spot_receipts (id, url, created_at, verdict, reason, check_type, ref, norm_key, probed_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(r.id, r.url, r.checked_at, r.verdict, r.reason, r.check_type, null, null, r.checked_at, JSON.stringify(r)).run();
  // legacy row: old signed_view carries the buyer data under its signature
  const L = base("sc-00000000000000aa", "2026-10-19T10:00:00Z");
  const { client: _c, ...lv } = L;
  const { normReceipt: NR } = await import("../worker/src/lib.js");
  const oldSigned = await S.signObject(env.env, NR(JSON.parse(JSON.stringify(lv)))); // as 0.38.0-0.45.5 stored it
  await ins({ ...L, signed_view: oldSigned });
  // unsigned legacy row
  await ins(base("sc-00000000000000bb", "2026-10-19T09:00:00Z"));
  for (const id of ["sc-00000000000000aa", "sc-00000000000000bb"]) {
    const g = await send("/v1/receipts/" + id, { envo: env });
    assert.equal(g.status, 200); assert.equal(g.body.id, id, "id stable"); assert.equal(g.body.redacted_v2, true);
    clean(id, g.body);
    assert.equal(g.body.live_402.accepts[0].pay_to, SELLER, "seller pay_to stays public");
    assert.equal(g.body.payment_received.amount_usd, "0.02");
    if (id.endsWith("aa")) { assert.notEqual(g.body.signature, oldSigned.signature, "old signature never served"); assert.equal((await W.verifyReceipt(g.body, keys)).valid, true, "re-signed legacy verifies"); }
  }
  clean("by-url", (await send("/v1/receipts/by-url?url=" + encodeURIComponent(U), { envo: env })).body);
  const list = (await send("/v1/receipts?type=live", { envo: env })).body;
  assert.ok(list.receipts.length >= 2); clean("list", list);
  for (const r of list.receipts) if (r.signature) assert.equal((await W.verifyReceipt(r, keys)).valid, true);
  const m = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_receipt", arguments: { id: "sc-00000000000000aa" } } }, { envo: env });
  clean("mcp get_receipt", m.body);
  // new write: the signed public view is built without buyer data
  const { saveLiveReceipt } = await import("../worker/src/lib.js");
  await saveLiveReceipt(env.env, base("sc-00000000000000cc", "2026-10-21T10:00:00Z"));
  const stored = JSON.parse(db.rows.find((r) => r.id === "sc-00000000000000cc").body);
  assert.equal(stored.payment_received.payer, BUYER, "raw kept privately in storage");
  clean("new signed_view", stored.signed_view);
  const gn = (await send("/v1/receipts/sc-00000000000000cc", { envo: env })).body;
  clean("new public", gn); assert.equal((await W.verifyReceipt(gn, keys)).valid, true);
  // legacy ps- payment-status row (paid), signed with buyer data inside
  const pe = psEnv({ RECEIPT_SIGNING_KEY: JSON.stringify(jwk) });
  const ps = await S.signObject(pe.env, { id: "ps-00000000000000dd", type: "payment-status", status: "landed", checked_at: "2026-10-19T10:00:00Z",
    query: { from: BUYER, nonce: NONCE, tx_hash: TXH, valid_before: null, seller_host: "seller.privacy.fixture" },
    authorization: { from: BUYER, nonce: NONCE, used_onchain: true, event: "used" },
    tx: { hash: TXH, basescan_url: "https://basescan.org/tx/" + TXH, block: 5, status: "success", confirmations: 12, submitter: "0x" + "fa".repeat(20), transfer: { from: BUYER, to: SELLER, value: "10000" } },
    terms_match: { amount: "match", pay_to: "match" }, why: "nonce " + NONCE + " used", payment_received: { tier: "paid", payer: BUYER, settle_tx: TXH, basescan_url: "https://basescan.org/tx/" + TXH, amount_usd: "0.02" },
    permalink: "https://402xagent.com/v1/receipts/ps-00000000000000dd" });
  pe.env.RECEIPTS_DB.rows.push({ id: ps.id, lookup_key: "paid:" + ps.id, status: "landed", created_at: ps.checked_at, body: JSON.stringify(ps) });
  const gp = await send("/v1/receipts/ps-00000000000000dd", { envo: pe });
  assert.equal(gp.status, 200); assert.equal(gp.body.id, "ps-00000000000000dd"); assert.equal(gp.body.redacted_v2, true);
  clean("ps legacy", gp.body); assert.ok(!JSON.stringify(gp.body).includes("fa".repeat(20)), "no submitter");
  assert.equal(gp.body.query.seller_host, "seller.privacy.fixture"); assert.equal(gp.body.tx.confirmations, 12);
  assert.notEqual(gp.body.signature, ps.signature); assert.equal((await W.verifyReceipt(gp.body, keys)).valid, true, "re-signed ps verifies");
  S._resetSigner();
});

// ---------------------------------------------------------------- 0.46.0: locked teasers, commitments, endpoint report, receipt v2
const R46 = await import("../worker/src/report.js");
const L46 = await import("../worker/src/lib.js");
const D46 = 86400000;
const OLDW = "0x" + "ab".repeat(20), CURW = "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674";
async function seedHistory(db, url) {
  const hk = await L46.historyKey(url);
  const row = (agoD, amount, payTo, extra = {}) => ({ hkey: hk, observed_at: iso(now - agoD * D46), http_status: 402, amount_atomic: amount, price_usd: Number(amount) / 1e6, network: "eip155:8453", asset: USDC.toLowerCase(), pay_to: payTo, verdict: "pay", ...extra });
  const rows = [row(2, "1000", CURW), row(3, null, null, { http_status: null, network: null, pay_to: null, verdict: "recheck" }), row(5, "2000", CURW), row(10, "2000", OLDW), row(40, "2000", OLDW), row(45, "9999", OLDW)];
  db.hist.push(...rows);
  return { hk, changeTimes: [iso(now - 2 * D46), iso(now - 5 * D46), iso(now - 40 * D46)] };
}
async function signingSetup(kidName) {
  const S = await import("../worker/src/sign.js");
  const { privateKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: kidName };
  S._addTestKey({ kid: jwk.kid, x: jwk.x }); S._resetSigner();
  const W = await receiptVerifier();
  return { S, jwk, W, keys: { publicKey: { keys: [{ kty: "OKP", crv: "Ed25519", kid: jwk.kid, x: jwk.x }] } } };
}
const ER = "/v1/products/endpoint-report";
const erSend = (body, o = {}) => send(ER, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(o.headers || {}) }, envo: o.envo });

test("0.46.0 drift teaser: counts term changes in 30d (price, pay_to, network, asset); older and no-terms rows ignored; never says which or when", async () => {
  const t = (agoD, amount, payTo = CURW, net = "eip155:8453") => ({ observed_at: iso(now - agoD * D46), amount_atomic: amount, pay_to: payTo, network: net, asset: "0xa" });
  assert.deepEqual(R46.driftTeaser([], new Date(now)), { teaser: "no data yet", count_30d: null });
  assert.deepEqual(R46.driftTeaser([t(1, "1"), t(2, "1")], new Date(now)), { teaser: "no changes seen", count_30d: 0 }, "0.46.1: short history");
  assert.deepEqual(R46.driftTeaser([t(1, "1"), t(2, "2")], new Date(now)), { teaser: "1 change in 30d", count_30d: 1 });
  assert.deepEqual(R46.driftTeaser([t(1, "1"), { observed_at: iso(now - 1.5 * D46) }, t(2, "2", OLDW), t(3, "2", OLDW, "eip155:1"), t(40, "2", OLDW, "eip155:1"), t(45, "7", OLDW, "eip155:1")], new Date(now)), { teaser: "2 changes in 30d", count_30d: 2 });
  const snap = R46.driftSnapshot([t(1, "1"), t(2, "2", OLDW)], new Date(now));
  assert.deepEqual(snap.changes[0].fields, ["price", "pay_to"]);
  const capped = R46.driftTeaser(Array.from({ length: 30 }, (_, i) => t(i * 0.5, String(i))), new Date(now));
  assert.match(capped.teaser, /^≥29 changes in 30d$/, "capped history says ≥");
});

test("0.46.0 hygiene grades: every QUALITY_CODE mapped (ok A, bad_content_type C, schema_mismatch D, bad_status/unreachable F, unverified '–' + reason); published in rules.json", async () => {
  const { QUALITY_CODES } = await import("../worker/src/quality.js");
  for (const q of QUALITY_CODES) assert.ok(R46.GRADES[q.code], q.code);
  assert.deepEqual(Object.fromEntries(Object.entries(R46.GRADES).map(([k, v]) => [k, v.grade])), { quality_ok: "A", quality_unverified: "–", quality_bad_content_type: "C", quality_schema_mismatch: "D", quality_bad_status: "F", quality_unreachable: "F" });
  assert.ok(R46.GRADES.quality_unverified.reason);
  const rj = (await send("/rules.json")).body;
  assert.equal(rj.hygiene_grades.quality_ok.grade, "A"); assert.equal(rj.hygiene_grades.quality_unverified.grade, "–"); assert.ok(rj.hygiene_grades.quality_unverified.reason);
});

test("0.46.0 free answer: locked {drift, hygiene, unlock} + locked_commitments, whitelisted keys only; no change timestamps, old terms or field names; one D1 write, no commitment read, quota unchanged", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, ENDPOINT_REPORT: "1", SPOT_FREE_PER_DAY: "5" });
  spotTargetMode = "402";
  const U = "https://spot.target.fixture/locked-1";
  const { changeTimes } = await seedHistory(db, U);
  const before = db.ops.length;
  e.env.ALCHEMY_BASE_RPC_URL = "https://rpc.locked.fixture/k"; e.env.RPC2_BASE_URL = "https://rpc2.locked.fixture/";
  const of = globalThis.fetch; const seen = []; globalThis.fetch = (u, i) => { seen.push(String(u)); return of(u, i); };
  let r;
  try { r = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=locked-a", { envo: e }); } finally { globalThis.fetch = of; }
  assert.equal(seen.filter((u) => /rpc/.test(u)).length, 0, "no RPC on the free path");
  assert.equal(r.status, 200); assert.equal(r.body.access.tier, "free"); assert.equal(r.body.access.free_used_today, 1); assert.equal(r.body.access.free_per_day, 5);
  const ops = db.ops.slice(before);
  assert.equal(ops.filter((q) => /commitments/.test(q)).length, 1, "exactly one commitments statement");
  assert.ok(ops.some((q) => /^INSERT OR IGNORE INTO commitments/.test(q)));
  assert.equal(ops.filter((q) => /FROM commitments/.test(q)).length, 0, "no commitment read on the free path");
  const L = r.body.locked, C = r.body.locked_commitments;
  assert.deepEqual(Object.keys(L).sort(), ["drift", "hygiene", "unlock"]);
  assert.deepEqual(Object.keys(L.drift).sort(), ["count_30d", "teaser"]);
  assert.deepEqual(L.drift, { teaser: "2 changes in 30d", count_30d: 2 });
  assert.ok(Object.keys(L.hygiene).every((k) => ["grade", "reason"].includes(k)));
  assert.deepEqual(Object.keys(L.unlock).sort(), ["available", "body", "docs", "method", "price_usd", "url", "what"]);
  assert.equal(L.unlock.price_usd, "0.05"); assert.equal(L.unlock.url, "https://api.402xagent.com/v1/products/endpoint-report"); assert.equal(L.unlock.body.commitment_ref, C.ref); assert.equal(L.unlock.available, true);
  assert.deepEqual(Object.keys(C).sort(), ["alg", "drift_history", "expires_at", "hygiene_detail", "ref"]);
  assert.match(C.ref, /^cm-[0-9a-f]{16}$/); assert.match(C.drift_history, /^sha256:[0-9a-f]{64}$/); assert.match(C.hygiene_detail, /^sha256:[0-9a-f]{64}$/);
  assert.ok(Date.parse(C.expires_at) - now >= 15 * D46 && Date.parse(C.expires_at) - now <= 30 * D46 + 1000, "expires 15..30 days out");
  assert.ok(!("wash" in L) && !("wash" in C), "wash teaser is out of 0.46.0");
  const lockedTxt = JSON.stringify({ L, C });
  for (const x of [...changeTimes, OLDW, OLDW.slice(2), "\"2000\"", "observed_at", "\"from\"", "\"to\"", "pay_to", "network", "asset", "amount_atomic"]) assert.ok(!lockedTxt.includes(x), "locked leaks " + x);
  const { history, ...rest } = r.body; // stable_since / last_changed kept (Max 2026-10-21: deprecation candidates)
  const restTxt = JSON.stringify(rest);
  for (const x of [...changeTimes, OLDW.slice(2)]) assert.ok(!restTxt.includes(x), "free body leaks " + x);
  // dedupe: same snapshot, same period -> same ref, one row
  const r2 = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=locked-b", { envo: e });
  assert.equal(r2.body.locked_commitments.ref, C.ref); assert.equal(db.comm.length, 1);
  // flag off: teasers still shown, unlock marked unavailable
  const r3 = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=locked-c", { envo: spotEnv({ RECEIPTS_DB: db }) });
  assert.equal(r3.body.locked.unlock.available, false);
});

test("0.46.0 dry run and MCP endpoint_spot_check carry the same locked block", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, ENDPOINT_REPORT: "1" });
  spotTargetMode = "402";
  const U = "https://spot.target.fixture/locked-dry";
  await seedHistory(db, U);
  const d = await send(SPOT + "?url=" + encodeURIComponent(U) + "&mode=dry-run&client=dry-locked", { envo: e });
  assert.equal(d.status, 200); assert.deepEqual(d.body.locked.drift, { teaser: "2 changes in 30d", count_30d: 2 }); assert.match(d.body.locked_commitments.ref, /^cm-/);
  const m = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: U } } }, { envo: e });
  const txt = m.body.result.content[0].text;
  assert.ok(txt.includes("locked_commitments") && txt.includes("2 changes in 30d"), "MCP free answer has locked");
});

test("0.46.0 commitments: reveal verifies; tampered snapshot, wrong nonce and newer data fail; report reveals the committed snapshot, newer data only under current; expired ref 404", async () => {
  const { W, keys, S } = await signingSetup("er-key");
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, ENDPOINT_REPORT: "1" });
  spotTargetMode = "402";
  const U = "https://spot.target.fixture/locked-2";
  const { hk } = await seedHistory(db, U);
  const free = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=commit-a", { envo: e });
  const C = free.body.locked_commitments;
  // newer data after the commit: a new pay_to change
  db.hist.push({ hkey: hk, observed_at: iso(now + 60000), http_status: 402, amount_atomic: "1000", price_usd: 0.001, network: "eip155:8453", asset: USDC.toLowerCase(), pay_to: OLDW, verdict: "skip" });
  facMode = "ok";
  const rep = await erSend({ url: U, commitment_ref: C.ref, include_current: true }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(rep.status, 200, JSON.stringify(rep.body).slice(0, 300));
  assert.match(rep.body.id, /^er-[0-9a-f]{16}$/); assert.equal(rep.body.commitment_ref, C.ref);
  const v = await R46.verifyReveal(C, rep.body.revealed);
  assert.deepEqual(v, { drift_history: true, hygiene_detail: true }, "revealed matches the free answer's digests");
  assert.equal(rep.body.revealed.drift_history.snapshot.changes.length, 2, "committed snapshot, not newer data");
  assert.deepEqual(rep.body.revealed.drift_history.snapshot.changes.map((c) => c.fields), [["price"], ["pay_to"]]);
  assert.equal(rep.body.current.drift_history.changes.length, 3, "newer data only under current");
  for (const k of R46.COMMIT_KEYS) assert.match(rep.body.revealed[k].nonce, /^[0-9a-f]{64}$/);
  assert.notEqual(rep.body.revealed.drift_history.nonce, rep.body.revealed.hygiene_detail.nonce);
  // tamper / wrong nonce / newer data
  const tam = JSON.parse(JSON.stringify(rep.body.revealed)); tam.drift_history.snapshot.changes.pop();
  assert.equal((await R46.verifyReveal(C, tam)).drift_history, false, "tampered snapshot fails");
  const wn = JSON.parse(JSON.stringify(rep.body.revealed)); wn.drift_history.nonce = "0".repeat(64);
  assert.equal((await R46.verifyReveal(C, wn)).drift_history, false, "wrong nonce fails");
  const newer = { drift_history: { snapshot: rep.body.current.drift_history, nonce: rep.body.revealed.drift_history.nonce } };
  assert.equal((await R46.verifyReveal(C, newer)).drift_history, false, "newer data does not match the commitment");
  // payment: $0.05, signed receipt verifies (unsigned here: no key) -> signed run below
  assert.equal(rep.body.payment_received.amount_usd, "0.05"); assert.equal(rep.body.price_usd, "0.05");
  // expired ref -> 404, nothing charged
  db.comm[0].expires_at = iso(now - 1000);
  facCalls.length = 0;
  const ex = await erSend({ url: U, commitment_ref: C.ref }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(ex.status, 404); assert.equal(ex.body.code, "commitment_not_found"); assert.equal(facCalls.length, 0, "nothing settled");
  // mismatched endpoint
  db.comm[0].expires_at = iso(now + 10 * D46);
  const mm = await erSend({ url: "https://spot.target.fixture/other", commitment_ref: C.ref }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(mm.status, 400); assert.equal(mm.body.code, "commitment_mismatch");
  // no ref: commit and reveal in one step
  const one = await erSend({ url: U }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(one.status, 200); assert.deepEqual(await R46.verifyReveal(one.body.locked_commitments, one.body.revealed), { drift_history: true, hygiene_detail: true });
  S._resetSigner();
});

test("0.46.0 endpoint-report route: flag off 404; bare 402 discovery with nothing read; $0.05 accepts; wrong amount rejected; paid 200 signed + verifies; public er- view scrubbed and re-signed", async () => {
  const { W, keys, jwk, S } = await signingSetup("er-key-2");
  const off = await erSend({ url: "https://spot.target.fixture/x" }, { envo: spotEnv({ RECEIPTS_DB: fakeD1() }) });
  assert.equal(off.status, 404); assert.equal(off.body.code, "not_enabled");
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, ENDPOINT_REPORT: "1", RECEIPT_SIGNING_KEY: JSON.stringify(jwk) });
  const bare = await erSend({}, { envo: e });
  assert.equal(bare.status, 402); assert.equal(bare.body.discovery, true); assert.equal(bare.body.accepts[0].amount, "50000"); assert.equal(db.ops.length, 0, "nothing read");
  const nohdr = await erSend({ url: "https://spot.target.fixture/x" }, { envo: e });
  assert.equal(nohdr.status, 402); assert.equal(nohdr.body.price_usd, "0.05"); assert.equal(db.ops.length, 0);
  const wrong = await erSend({ url: "https://spot.target.fixture/x" }, { envo: e, headers: { "payment-signature": v2Payment() } });
  assert.equal(wrong.status, 402); assert.match(wrong.body.error, /amount does not match/);
  const badRef = await erSend({ url: "https://spot.target.fixture/x", commitment_ref: "{id}" }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(badRef.status, 400);
  facMode = "ok";
  const ok = await erSend({ url: "https://spot.target.fixture/x" }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(ok.status, 200); assert.ok(ok.headers.get("payment-response"));
  assert.equal((await W.verifyReceipt(ok.body, keys)).valid, true, "er- receipt verifies");
  assert.equal(ok.body.tier, "paid"); assert.equal(ok.body.payment_received.amount_atomic, "50000");
  const pub = await send("/v1/receipts/" + ok.body.id, { envo: e });
  assert.equal(pub.status, 200); assert.equal(pub.body.id, ok.body.id); assert.equal(pub.body.redacted_v2, true);
  const t = JSON.stringify(pub.body).toLowerCase();
  assert.ok(!t.includes("11".repeat(20)) && !t.includes(TX.slice(2)) && !t.includes("settle_tx") && !t.includes("basescan"), "no payer / settle tx in public er- view");
  assert.equal((await W.verifyReceipt(pub.body, keys)).valid, true, "re-signed public er- view verifies");
  assert.deepEqual(await R46.verifyReveal(pub.body.locked_commitments, pub.body.revealed), { drift_history: true, hygiene_detail: true }, "public view still verifies the reveal");
  const mcp = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_receipt", arguments: { id: ok.body.id } } }, { envo: e });
  assert.ok(!mcp.body.result.content[0].text.includes("11".repeat(20)), "MCP get_receipt er- scrubbed");
  assert.equal((await send("/v1/receipts/er-0000000000000000", { envo: e })).status, 404);
  S._resetSigner();
});

test("0.46.0 receipt v2: compact signed block (x402_version, valid_before, diff, latency_ms, request_sha256, supersedes, uncertain, source_vintage, hygiene_grade); free view shows diff field names only; policy echoed, never stored", async () => {
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, SPOT_FREE_PER_DAY: "5" });
  spotTargetMode = "402";
  const U = "https://spot.target.fixture/v2-1";
  const a = await send(SPOT + "?url=" + encodeURIComponent(U) + "&claimed_price=0.0005&client=v2-a&policy_cap_usd=1.5&policy_remaining_usd=0.4", { envo: e });
  assert.equal(a.status, 200); assert.deepEqual(a.body.policy, { cap_usd: 1.5, remaining_usd: 0.4 });
  const b = await send(SPOT + "?url=" + encodeURIComponent(U) + "&claimed_price=0.0005&client=v2-b", { envo: e });
  assert.equal(b.body.policy, undefined);
  const stored = JSON.parse(db.rows.find((r) => r.id === b.body.receipt_id).body);
  const v2 = stored.receipt_v2;
  assert.deepEqual(Object.keys(v2).sort(), ["diff", "hygiene_grade", "latency_ms", "request_sha256", "source_vintage", "supersedes", "uncertain", "valid_before", "x402_version"]);
  assert.equal(v2.x402_version, 2); assert.deepEqual(v2.valid_before, [null]); assert.match(v2.request_sha256, /^[0-9a-f]{64}$/);
  assert.equal(v2.supersedes, a.body.receipt_id, "supersedes the previous receipt for this endpoint");
  assert.deepEqual(v2.diff, [{ field: "price", listed: "0.0005", observed: "0.001" }]);
  assert.ok(Number.isFinite(v2.latency_ms)); assert.ok(Array.isArray(v2.uncertain));
  assert.ok(JSON.stringify(v2).length < 1000, "compact");
  assert.ok(!JSON.stringify(stored).includes("cap_usd"), "policy never stored");
  const pub = (await send("/v1/receipts/" + b.body.receipt_id, { envo: e })).body;
  assert.deepEqual(pub.receipt_v2.diff, [{ field: "price" }], "free public receipt: field names only");
});

test("0.46.0 discovery: with ENDPOINT_REPORT on, .well-known, OpenAPI, llms.txt, MCP tools/list, pricing and docs list endpoint-report with concrete examples (no bare templates); off by default", async () => {
  const on = spotEnv({ ENDPOINT_REPORT: "1" }), offE = spotEnv();
  const wk = (await send("/.well-known/x402", { envo: on })).body;
  assert.ok(wk.resources.includes("https://api.402xagent.com/v1/products/endpoint-report"));
  assert.equal(wk.resourceCatalog.find((r) => r.url.endsWith("/endpoint-report")).accepts[0].amount, "50000");
  assert.ok(!(await send("/.well-known/x402", { envo: offE })).body.resources.some((r) => r.endsWith("/endpoint-report")));
  const oa = (await send("/openapi.json", { envo: on })).body;
  const op = oa.paths["/v1/products/endpoint-report"].post;
  assert.equal(op.requestBody.content["application/json"].example.url, "https://api.402rates.com/v1/ping");
  assert.ok(!(await send("/openapi.json", { envo: offE })).body.paths["/v1/products/endpoint-report"]);
  const get = async (p, envo, accept = "*/*") => { const res = await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept } }), envo.env, { waitUntil() {} }); return res.text(); };
  const llms = await get("/llms.txt", on);
  assert.ok(llms.includes("POST https://api.402xagent.com/v1/products/endpoint-report with JSON {\"url\":\"https://api.402rates.com/v1/ping\""));
  assert.ok(!(await get("/llms.txt", offE)).includes("endpoint-report"));
  const BARE = /\{(host|id|param|slug|name|domain|endpoint)\}|%7B|sc-<id>/i;
  for (const p of ["/llms.txt", "/docs", "/pricing"]) assert.equal((await get(p, on, "text/html")).match(BARE), null, p);
  assert.equal(JSON.stringify(op).match(BARE), null);
  const docs = await get("/docs", on, "text/html");
  assert.ok(docs.includes('id="endpoint-report"') && docs.includes('id="endpoint-report-verify"') && docs.includes("JCS"));
  assert.ok((await get("/pricing", on, "text/html")).includes("$0.05 per report"));
  const tl = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { envo: on })).body.result.tools.map((t) => t.name);
  assert.ok(tl.includes("endpoint_report"));
  assert.ok(!(await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { envo: offE })).body.result.tools.some((t) => t.name === "endpoint_report"));
  const wr = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  assert.match(wr, /^ENDPOINT_REPORT = "1"/m, "0.46.1: on in production");
  assert.doesNotMatch(wr, /^PAYMENT_(PRESET|NETWORK|ASSET)/m, "production stays on the Base mainnet default");
  assert.ok(existsSync(new URL("../worker/migrations/0012_commitments_reports.sql", import.meta.url)));
});

test("0.46.0 payment config: default (no env) accepts are byte-identical Base mainnet; base-sepolia preset switches network, asset, EIP-712 name and facilitator; overrides validated", async () => {
  const MAIN = { scheme: "exact", network: "eip155:8453", amount: "20000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  for (const env of [{}, { PAYMENT_PRESET: "base" }, { PAYMENT_PRESET: "nonsense", PAYMENT_NETWORK: "bad", PAYMENT_ASSET: "0x12" }]) {
    const c = L46.spotDynCfg(L46.spotCfg({ PAY_TO, ...env }), null);
    assert.equal(JSON.stringify(L46.paymentRequirements(c, "https://x.fixture/r", 2)), JSON.stringify(MAIN), JSON.stringify(env));
    assert.equal(c.facilitator, "https://facilitator.payai.network");
    const v1 = L46.paymentRequirements(c, "https://x.fixture/r", 1);
    assert.equal(v1.network, "base"); assert.equal(v1.asset, MAIN.asset); assert.deepEqual(v1.extra, MAIN.extra);
  }
  // real routes with the test env (mainnet default): the 402 accepts are unchanged
  const r = await send(SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/cfg") + "&client=cfg-a", { envo: spotEnv({ SPOT_FREE_PER_DAY: "0" }) });
  assert.equal(JSON.stringify(r.body.accepts[0]), JSON.stringify(MAIN));
  const wk = (await send("/.well-known/x402")).body;
  assert.equal(wk.payment.x402.asset, MAIN.asset); assert.deepEqual(wk.payment.x402.networks, ["eip155:8453"]);
  // testnet preset
  const sc = L46.erCfg({ PAY_TO, PAYMENT_PRESET: "base-sepolia" });
  assert.deepEqual(L46.paymentRequirements(sc, "https://x.fixture/r", 2), { scheme: "exact", network: "eip155:84532", amount: "50000", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } });
  assert.equal(sc.facilitator, "https://x402.org/facilitator");
  assert.equal(L46.erCfg({ PAY_TO, PAYMENT_PRESET: "base-sepolia", FACILITATOR_URL: "https://fac.example.fixture/" }).facilitator, "https://fac.example.fixture", "FACILITATOR_URL wins");
  assert.equal(L46.checkPayload({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "50000", asset: MAIN.asset, payTo: PAY_TO } }, sc), "unsupported scheme or network (exact on eip155:84532 only)", "mainnet payment refused on the testnet preset");
  assert.equal(L46.checkPayload({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:84532", amount: "50000", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", payTo: PAY_TO } }, sc), "");
  const pr = L46.paymentReceived({ tier: "paid", charged_usd: "0.05", tx: TX, payer: "0x" + "11".repeat(20) }, "50000", sc);
  assert.equal(pr.network, "eip155:84532"); assert.equal(pr.basescan_url, "https://sepolia.basescan.org/tx/" + TX);
  assert.equal(L46.paymentReceived({ tier: "paid", charged_usd: "0.02", tx: TX }, "20000").network, "eip155:8453", "default unchanged");
});

test("0.46.1 drift teaser: 0 changes with a capped or short history says 'no changes seen' (never '≥0'); a full 30-day window with 0 says '0 changes in 30d'; ≥N only for N>0", async () => {
  const t = (agoD, amount) => ({ observed_at: iso(now - agoD * D46), amount_atomic: amount, pay_to: CURW, network: "eip155:8453", asset: "0xa" });
  const capped0 = R46.driftTeaser(Array.from({ length: 30 }, (_, i) => t(i * 0.5, "1")), new Date(now));
  assert.deepEqual(capped0, { teaser: "no changes seen", count_30d: 0 });
  assert.deepEqual(R46.driftTeaser([t(1, "1"), t(20, "1"), t(35, "1")], new Date(now)), { teaser: "0 changes in 30d", count_30d: 0 });
  assert.deepEqual(R46.driftTeaser([t(1, "1"), t(2, "2")], new Date(now)), { teaser: "1 change in 30d", count_30d: 1 });
  const cappedN = R46.driftTeaser(Array.from({ length: 30 }, (_, i) => t(i * 0.5, i < 2 ? "1" : "2")), new Date(now));
  assert.deepEqual(cappedN, { teaser: "≥1 change in 30d", count_30d: 1 });
  for (let i = 0; i < 40; i++) assert.doesNotMatch(R46.driftTeaser(Array.from({ length: 30 }, (_, k) => t(k * (i / 20 + 0.1), String(k % (i % 3 + 1)))), new Date(now)).teaser, /≥0/);
});

test("0.46.1 endpoint-report 402 text names the active preset: 'USDC on Base' by default, 'USDC on Base Sepolia' on the testnet preset", async () => {
  const body = { url: "https://api.402rates.com/v1/ping" };
  const main = (await erSend(body, { envo: spotEnv({ ENDPOINT_REPORT: "1", RECEIPTS_DB: fakeD1() }) })).body;
  assert.match(main.resource.description, /\$0\.05 USDC on Base\.$/); assert.equal(main.asset, "USDC on Base (eip155:8453)"); assert.match(main.error, /USDC on Base via x402/);
  const sep = (await erSend(body, { envo: spotEnv({ ENDPOINT_REPORT: "1", PAYMENT_PRESET: "base-sepolia", RECEIPTS_DB: fakeD1() }) })).body;
  assert.match(sep.resource.description, /\$0\.05 USDC on Base Sepolia\.$/); assert.equal(sep.asset, "USDC on Base Sepolia (eip155:84532)"); assert.match(sep.error, /USDC on Base Sepolia via x402/);
  assert.equal(sep.accepts[0].network, "eip155:84532");
});

test("0.46.1 production vars (wrangler.toml): bare POST /v1/products/endpoint-report = 402 with one $0.05 Base mainnet USDC accept; listed in .well-known, OpenAPI, llms.txt, MCP, pricing with no bare templates", async () => {
  const wr = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  const vars = {}; for (const m of wr.split("[vars]")[1].split(/\n\[/)[0].matchAll(/^([A-Z_0-9]+) = "([^"]*)"/gm)) vars[m[1]] = m[2];
  assert.equal(vars.ENDPOINT_REPORT, "1");
  const e = spotEnv({ ...vars, RECEIPTS_DB: fakeD1() });
  const r = await send(ER, { method: "POST", envo: e });
  assert.equal(r.status, 402); assert.equal(r.body.discovery, true); assert.equal(r.body.price_usd, "0.05"); assert.equal(r.body.free_per_day, 0);
  assert.deepEqual(r.body.accepts, [{ scheme: "exact", network: "eip155:8453", amount: "50000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: vars.PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }]);
  assert.deepEqual(JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString()), r.body);
  assert.equal(e.env.RECEIPTS_DB.ops.length, 0, "nothing read");
  const BARE = /\{(host|id|param|slug|name|domain|endpoint)\}|%7B|sc-<id>/i;
  const get = async (p, accept = "*/*") => (await worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept } }), e.env, { waitUntil() {} })).text();
  for (const [p, needle] of [["/.well-known/x402", "/v1/products/endpoint-report"], ["/openapi.json", "/v1/products/endpoint-report"], ["/llms.txt", "endpoint-report"], ["/pricing", "$0.05 per report"], ["/docs", 'id="endpoint-report"']]) {
    const txt = await get(p, p === "/pricing" || p === "/docs" ? "text/html" : "*/*");
    assert.ok(txt.includes(needle), p);
    const scan = p === "/openapi.json" ? (() => { const o = JSON.parse(txt); return JSON.stringify({ ...o, paths: Object.values(o.paths) }); })() : txt; // templates allowed only as OpenAPI paths keys
    assert.equal(scan.match(BARE), null, p + " bare template");
  }
  assert.ok(!(await get("/pricing", "text/html")).includes("rolling out"));
  const tl = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { envo: e })).body.result.tools;
  const er = tl.find((x) => x.name === "endpoint_report"); assert.ok(er); assert.equal(JSON.stringify(er).match(BARE), null);
});

test("0.49.0 explain line (EXPLAIN_LINE): off by default; free = redacted closed-vocabulary line (MCP too); exempt/paid shape = values; er- report line signed", async () => {
  const U = "https://spot.target.fixture/explain-1";
  spotTargetMode = "402";
  const off = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=expl-off", { envo: spotEnv({ RECEIPTS_DB: fakeD1(), ENDPOINT_REPORT: "1", SPOT_FREE_PER_DAY: "5" }) });
  assert.equal(off.status, 200); assert.equal(off.body.explain, undefined, "off by default");
  const db = fakeD1();
  const e = spotEnv({ RECEIPTS_DB: db, ENDPOINT_REPORT: "1", SPOT_FREE_PER_DAY: "5", EXPLAIN_LINE: "1" });
  await seedHistory(db, U);
  const fr = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=expl-a&claimed_price=0.5", { envo: e });
  assert.equal(fr.status, 200); assert.equal(fr.body.access.tier, "free");
  assert.match(fr.body.explain, R46.FREE_EXPLAIN_RE); assert.equal(fr.body.explain_v, "1");
  assert.match(fr.body.explain, /^Price differs from the listing/);
  assert.ok(!/\$|%|0x|\d{4}-\d\d/.test(fr.body.explain), "no amounts, %, addresses or dates in the free line");
  assert.equal((fr.body.explain.replace("in 30d", "").match(/\d+/g) || []).join(","), String(fr.body.locked.drift.count_30d), "the only number is the public drift count");
  assert.ok(db.rows.length > 0 && !JSON.stringify(db.rows).includes('"explain'), "free line is response-only (not in the stored/signed receipt)");
  const m = await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: U + "?m=1", claimed_price: "0.5" } } }, { envo: e });
  const mt = JSON.parse(m.body.result.content[0].text);
  assert.match(mt.explain, R46.FREE_EXPLAIN_RE, "MCP check tool carries the same redacted line");
  const ex = await send(SPOT + "?url=" + encodeURIComponent(U) + "&client=withgrokbot&claimed_price=0.5", { envo: e });
  assert.equal(ex.status, 200); assert.match(ex.body.explain, /^Price moved \$0\.50 to \$[0-9.]+ \([+-]\d+%\) since the listing/);
  // er- report: signed line from the revealed snapshot
  const { W, keys, jwk, S } = await signingSetup("er-key-49");
  e.env.RECEIPT_SIGNING_KEY = JSON.stringify(jwk); facMode = "ok";
  const er = await erSend({ url: U }, { envo: e, headers: { "payment-signature": v2Payment({ amount: "50000" }) } });
  assert.equal(er.status, 200); assert.match(er.body.explain, /^\d+ term changes? in 30d/);
  assert.equal(er.body.explain, R46.explainReport({ drift: er.body.revealed.drift_history.snapshot, hygiene: er.body.revealed.hygiene_detail.snapshot }), "regenerates from revealed");
  assert.equal((await W.verifyReceipt(er.body, keys)).valid, true, "explain is inside the signature");
  S._resetSigner();
});

test("0.49.0 explain templates: golden strings; payee shortened 6+4; free line matches the closed regex over random diffs and never carries values", async () => {
  const P = R46.explainPaid, F = R46.explainFree;
  assert.equal(P({ diff: [{ field: "price", listed: "0.02", observed: "0.05" }], compared: ["price", "pay_to", "network"] }), "Price moved $0.02 to $0.05 (+150%) since the listing; payee and network unchanged.");
  assert.equal(P({ diff: [{ field: "pay_to", listed: "0x1", observed: "0xAbCdEf0123456789aBcDeF0123456789AbCd1234" }], compared: ["price", "pay_to"], grade: "C" }), "Payee changed to 0xAbCd…1234; price unchanged; hygiene grade C.");
  assert.equal(P({ diff: [], compared: ["price", "pay_to", "network"], driftCount: 0, grade: "A" }), "Price, payee and network match the listing; 0 term changes in 30d; hygiene grade A.");
  assert.equal(P({ diff: [], compared: [] }), "No listing to compare.");
  assert.equal(F({ diffFields: ["price"], compared: ["price", "pay_to", "network"], driftCount: 2, grade: "C" }), "Price differs from the listing; payee and network match; 2 term changes in 30d (locked); hygiene grade C.");
  assert.equal(F({ diffFields: ["price", "pay_to"], compared: ["price", "pay_to"], grade: "–" }), "Price and payee differ from the listing; hygiene grade –.");
  assert.equal(R46.usd(0.0025), "$0.0025"); assert.equal(R46.usd(9), "$9.00"); assert.equal(R46.pct("20000", "10000"), "-50%");
  const fields = ["price", "pay_to", "network"];
  for (let i = 0; i < 200; i++) {
    const compared = fields.filter(() => Math.random() < 0.7), diffFields = compared.filter(() => Math.random() < 0.5);
    const s = F({ diffFields, compared, driftCount: Math.random() < 0.5 ? Math.floor(Math.random() * 9) : null, grade: [null, "A", "C", "D", "F", "–"][i % 6] });
    assert.match(s, R46.FREE_EXPLAIN_RE, s); assert.ok(!/\$|%|0x|:/.test(s), s);
  }
  assert.equal(P({ diff: [{ field: "price", listed: "0.02", observed: "0.05" }], compared: ["price"] }), P({ diff: [{ field: "price", listed: "0.02", observed: "0.05" }], compared: ["price"] }), "deterministic");
});

// 0.51.4: bad-params 400 stays JSON (same keys + error text shape) and adds a copyable template, a filled example and the free check.
test("0.51.4: spot-check 400 body: template + filled example + free check link, under 1 KB, no raw echo of bad input", async () => {
  const R = "https://api.402xagent.com/v1/products/endpoint-spot-check";
  const e = spotEnv();
  const cases = [
    [SPOT + "?url=notaurl", "GET"],
    [SPOT + "?url=ftp://files.fixture/x", "GET"],
    [SPOT + "?link=https://a.fixture/x", "GET"],
    [SPOT + "?url=https://a.fixture/x&claimed_price=abc", "GET"],
    [SPOT, "POST", "nope"],
    [SPOT, "POST", JSON.stringify({ target_url: "https://api.example.org/x" })],
  ];
  for (const [path, method, body] of cases) {
    const r = await send(path, { envo: e, method, body, headers: body ? { "content-type": "application/json" } : {} });
    assert.equal(r.status, 400, path);
    assert.match(r.headers.get("content-type") || "", /application\/json/);
    for (const k of ["error", "field", "example", "example_filled", "free_check", "mistake", "hint", "fixed_example", "docs"]) assert.ok(k in r.body, k + " " + path);
    assert.equal(r.body.example, R + "?url=<endpoint>");
    assert.equal(r.body.example_filled, R + "?url=https://api.402rates.com/v1/ping");
    assert.deepEqual(r.body.free_check, { url: R + "?url=<endpoint>", free_per_day: 5 });
    assert.ok(r.body.error.includes("Example: " + R + "?url=https://api.402rates.com/v1/ping"), r.body.error);
    assert.ok(!r.body.error.includes("example.com"), "placeholder sample gone");
    assert.ok(JSON.stringify(r.body).length < (method === "GET" ? 1536 : 1650), path + " " + JSON.stringify(r.body).length);
  }
  // hostile / oversized input: never echoed raw, body stays small
  const evil = "https://a.fixture/" + "A".repeat(1800) + "?k=<script>alert(1)</script>";
  let r = await send(SPOT + "?link=" + encodeURIComponent(evil), { envo: e });
  assert.equal(r.status, 400); assert.equal(r.body.mistake, "wrong_param_name");
  assert.deepEqual(r.body.fixed_example, { method: "GET", url: R + "?url=https://api.402rates.com/v1/ping" }, "long value -> real example");
  let txt = JSON.stringify(r.body); assert.ok(txt.length < 1536, String(txt.length));
  r = await send(SPOT + "?url=" + encodeURIComponent("ftp://" + "abc.".repeat(400)), { envo: e });
  assert.equal(r.status, 400); assert.ok(JSON.stringify(r.body).length < 1650, "worst case: received is capped at ~100 chars"); assert.ok(!txt.includes("<script>") && !txt.includes("AAAAAAAAAA"));
  const wallet = "https://a.fixture/pay?to=0x" + "ab".repeat(20);
  r = await send(SPOT + "?endpoint_link=" + encodeURIComponent(wallet), { envo: e });
  assert.ok(!JSON.stringify(r.body).includes("ab".repeat(20)), "wallet-like value not echoed");
  r = await send(SPOT + "?" + encodeURIComponent('li"nk<b>') + "=" + encodeURIComponent("https://a.fixture/x"), { envo: e });
  assert.equal(r.status, 400); txt = JSON.stringify(r.body); assert.ok(!txt.includes("<b>") && !txt.includes('li\\"nk'), txt);
  r = await send(SPOT, { envo: e, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "url=" + encodeURIComponent("https://a.fixture/\u0000x" + "B".repeat(500)) });
  assert.equal(r.body.mistake, "post_form_body"); assert.deepEqual(r.body.fixed_example.body, { url: "https://api.402rates.com/v1/ping" });
  assert.ok(JSON.stringify(r.body).length < 1650);
  // a short, clean value is still moved to url= (0.22.0 behaviour kept)
  r = await send(SPOT + "?link=" + encodeURIComponent("https://api.example.org/v1/q?a=1"), { envo: e });
  assert.equal(r.body.fixed_example.url, R + "?url=" + encodeURIComponent("https://api.example.org/v1/q?a=1"));
});

// 0.51.4: spot data points carry the status actually answered; MCP drops a malformed pay_to instead of a 400.
test("0.51.4: bare spot call logs 402 spot-discovery (not 400); real 400 keeps spot-bad-params; MCP omits malformed pay_to", async () => {
  const e = spotEnv();
  const last = () => e.points.at(-1);
  let r = await send(SPOT, { envo: e });
  assert.equal(r.status, 402); assert.equal(last().doubles[2], 402); assert.equal(last().blobs[12], "spot-discovery"); assert.equal(last().blobs[16], "no_params");
  r = await send(SPOT, { envo: e, method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 402); assert.equal(last().doubles[2], 402); assert.equal(last().blobs[12], "spot-discovery");
  r = await send(SPOT, { envo: e, headers: { "x-payment": "x" } });
  assert.equal(r.status, 200); assert.equal(last().doubles[2], 200); assert.equal(last().blobs[12], "spot-usage");
  r = await send(SPOT + "?url=notaurl", { envo: e });
  assert.equal(r.status, 400); assert.equal(last().doubles[2], 400); assert.equal(last().blobs[12], "spot-bad-params");
  const { mcpPayTo } = await import("../worker/src/lib.js");
  const evm = "0x" + "aB".repeat(20);
  assert.equal(mcpPayTo(" " + evm + " "), evm);
  assert.equal(mcpPayTo("So11111111111111111111111111111111111111112"), "So11111111111111111111111111111111111111112");
  for (const bad of ["0x123", "0x" + "g".repeat(40), "0x" + "a".repeat(41), "", null, 42, { a: 1 }, "not a wallet"]) assert.equal(mcpPayTo(bad), null, String(bad));
  spotTargetMode = "402";
  const call = (pay_to) => rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: "https://spot.target.fixture/api", mode: "dry-run", ref: "mcp-payto", pay_to } } }, { envo: spotEnv({ RECEIPTS_DB: fakeD1() }) });
  const m = await call("0x123");
  assert.equal(m.body.result.isError, undefined, JSON.stringify(m.body).slice(0, 300));
  assert.ok(["pay", "skip", "recheck"].includes(m.body.result.structuredContent.verdict));
  assert.ok(!m.points.some((p) => p.blobs[16] === "bad_pay_to"), "no bad_pay_to 400 from the MCP");
});

// 0.52.0 spot funnel: free_check -> cap_hit (before the 402) -> paid (after verify+settle and the idempotency check)
test("0.52.0 funnel: free_check, cap_hit before the 402, paid once; digests only, never the raw client key", async () => {
  const e = spotEnv();
  const fpts = [];
  e.env.FUNNEL = { writeDataPoint(p) { fpts.push(p); } };
  spotTargetMode = "402";
  facMode = "ok";
  const target = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=funnel-1";
  const free = await send(target, { envo: e });
  assert.equal(free.status, 200);
  assert.deepEqual(fpts.map((p) => p.blobs[0]), ["free_check"]);
  assert.equal(fpts[0].doubles[0], 0, "credits remaining after the only free check");
  const cap = await send(target, { envo: e });
  assert.equal(cap.status, 402);
  assert.deepEqual(fpts.map((p) => p.blobs[0]), ["free_check", "cap_hit"]);
  assert.equal(cap.body.cap_hit, true);
  assert.ok(Array.isArray(cap.body.paid_adds) && cap.body.paid_adds.length === 6);
  assert.equal(cap.body.price.amount_atomic, "20000");
  assert.equal(cap.body.price.amount_usd, "0.02");
  assert.equal(cap.body.price.pay_to, PAY_TO);
  assert.equal(cap.body.payment_instructions.header, "PAYMENT-SIGNATURE");
  assert.ok(cap.body.paid_adds.some((x) => x.startsWith("reputation: 0-100")));
  const pay = spotPayment({ amount: "20000" });
  const paid = await send(target, { envo: e, headers: { "payment-signature": pay } });
  assert.equal(paid.status, 200);
  const evs = fpts.map((p) => p.blobs[0]);
  assert.deepEqual(evs, ["free_check", "cap_hit", "paid"]);
  const d = fpts[0].blobs[1];
  assert.match(d, /^[0-9a-f]{32}$/);
  assert.ok(fpts.every((p) => p.blobs[1] === d && p.indexes[0] === d), "one per-day digest for the client");
  assert.ok(!JSON.stringify(fpts).includes("funnel-1"), "the raw client key is never written");
  assert.equal(fpts[2].doubles[2], 0, "outside payer is not self-test");
});

test("0.52.0 funnel: a replayed settlement (retry of the same payload) is never counted as a second paid", async () => {
  const rows = new Map();
  const db = { prepare(sql) { let a = []; return { bind(...x) { a = x; return this; },
    async first() { if (/FROM settled_payments/.test(sql)) return rows.get(a[0]) || null; return null; },
    async run() { if (/INTO settled_payments/.test(sql) && !rows.has(a[0])) rows.set(a[0], /'pending'/.test(sql) ? { resource: a[1], amount: a[2], settle: "{}", state: "pending", created_at: a[3], target: a[5], method: a[6] } : { resource: a[1], amount: a[2], settle: a[3], facilitator: a[4] });
      if (/^UPDATE settled_payments SET settle/.test(sql) && rows.has(a[a.length - 1])) Object.assign(rows.get(a[a.length - 1]), { settle: a[0], facilitator: a[1], state: "settled" }); // 0.59.2: pending row, then settled
      if (/^UPDATE settled_payments SET receipt_id/.test(sql) && rows.has(a[3])) Object.assign(rows.get(a[3]), { receipt_id: a[0], response: a[1] }); // 0.59.3: the original answer
      return { meta: { changes: 1 } }; },
    async all() { return { results: [] }; } }; }, async batch(s) { return Promise.all(s.map((x) => x.run())); } };
  const e = spotEnv({ RECEIPTS_DB: db });
  const fpts = [];
  e.env.FUNNEL = { writeDataPoint(p) { fpts.push(p); } };
  spotTargetMode = "402";
  facMode = "ok";
  const target = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=funnel-2";
  await send(target, { envo: e });
  const pay = spotPayment({ amount: "20000" });
  const a = await send(target, { envo: e, headers: { "payment-signature": pay } });
  const b = await send(target, { envo: e, headers: { "payment-signature": pay } });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200, "the retry is answered from the stored settlement");
  assert.equal(fpts.filter((p) => p.blobs[0] === "paid").length, 1);
});

test("0.59.2 replay D: a receipt that cannot be stored (tried twice) is never linked; a paid check answers an honest 503 with a stable payment_ref", async () => {
  const rows = new Map(); let inserts = 0;
  const db = { prepare(sql) { let a = []; return { bind(...x) { a = x; return this; },
    async first() { if (/FROM settled_payments/.test(sql)) return rows.get(a[0]) || null; return null; },
    async run() { if (/INTO spot_receipts/.test(sql)) { inserts++; throw new Error("D1 write failed"); }
      if (/INTO settled_payments/.test(sql) && !rows.has(a[0])) rows.set(a[0], { resource: a[1], amount: a[2], settle: a[3], facilitator: a[4], state: /'pending'/.test(sql) ? "pending" : null });
      if (/^UPDATE settled_payments/.test(sql) && rows.has(a[3])) Object.assign(rows.get(a[3]), { settle: a[0], facilitator: a[1], state: "settled" });
      return { meta: { changes: 1 } }; },
    async all() { return { results: [] }; } }; }, async batch(s) { return Promise.all(s.map((x) => x.run())); } };
  const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402"; facMode = "ok";
  const target = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=store-fail-1";
  const free = await send(target, { envo: e });
  assert.equal(free.status, 200);
  assert.equal(free.body.receipt_url, null, "free answer: no link to a receipt that does not exist");
  assert.equal(free.body.receipt_saved, false);
  assert.equal(inserts, 2, "one retry");
  for (let i = 0; i < 6; i++) await send(target, { envo: e }); // use up the free checks
  const paid = await send(target, { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.equal(paid.status, 503, JSON.stringify(paid.body).slice(0, 300));
  assert.ok(!("receipt_url" in paid.body));
  assert.match(paid.body.payment_ref, /^pay-[0-9a-f]{20}$/);
  assert.equal(paid.body.charged, true); assert.equal(paid.body.retry_same_payment, true);
});

// 0.59.3 regression (statechart replay B): one $0.02 payment must not buy unlimited checks on any URL.
function bindDb(opts) {
  const db = sqliteD1(opts);
  Object.defineProperty(db, "receipts", { get: () => db.raw.prepare("SELECT id, body FROM spot_receipts").all().map((r) => ({ id: r.id, body: JSON.parse(r.body) })) });
  Object.defineProperty(db, "rows", { get: () => new Map(db.raw.prepare("SELECT * FROM settled_payments").all().map((r) => [r.key, r])) });
  return db;
}
async function paidSetup(client, dbOpts) {
  const db = bindDb(dbOpts); const e = spotEnv({ RECEIPTS_DB: db });
  spotTargetMode = "402"; facMode = "ok";
  const t = (u, extra = "") => SPOT + "?url=" + encodeURIComponent(u) + "&client=" + client + extra;
  for (let i = 0; i < 6; i++) await send(t("https://spot.target.fixture/api"), { envo: e }); // free checks used up
  const paidReceipts = () => db.receipts.filter((r) => r.body.payment_received);
  return { db, e, t, paidReceipts, pay: spotPayment({ amount: "20000" }) };
}
test("0.59.3 replay B: the same request retried with the same payment gets the ORIGINAL answer; one paid receipt", async () => {
  const s = await paidSetup("bind-1");
  const a = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  const b = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  const c = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(a.status, 200); assert.equal(b.status, 200); assert.equal(c.status, 200);
  const orig = JSON.parse(JSON.stringify(a.body)); delete orig.access.payer; // 0.59.3 review: payer is not stored with the answer
  assert.deepEqual(b.body, orig, "the original answer (minus access.payer)"); assert.deepEqual(c.body, orig);
  assert.ok(!JSON.stringify(s.db.raw.prepare("SELECT response FROM settled_payments").get().response).includes(String(a.body.access.payer)), "payer not stored");
  assert.equal(b.body.receipt_id, a.body.receipt_id);
  assert.equal(s.paidReceipts().length, 1, "one payment, one paid receipt");
});
test("0.59.3 replay B: the same payment on a different target URL or HTTP method is refused (409), no second paid receipt", async () => {
  const s = await paidSetup("bind-2");
  const a = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(a.status, 200);
  const other = await send(s.t("https://spot.target.fixture/other"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(other.status, 409, JSON.stringify(other.body).slice(0, 200)); assert.equal(other.body.reason_code, "payment_already_used");
  const post = await send(s.t("https://spot.target.fixture/api", "&method=POST"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(post.status, 409); assert.match(post.body.error, /another target URL or HTTP method/);
  assert.equal(s.paidReceipts().length, 1);
});
test("0.59.3 replay B: a retry after the 10-minute window is refused with a clear error", async () => {
  const s = await paidSetup("bind-3");
  const a = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(a.status, 200);
  s.db.raw.prepare("UPDATE settled_payments SET created_at = ?, updated_at = ?").run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), new Date(Date.now() - 11 * 60 * 1000).toISOString());
  const late = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(late.status, 409); assert.match(late.body.error, /10-minute retry window has passed/);
  assert.equal(s.paidReceipts().length, 1);
});

test("0.59.3 review 1: a settled payment WITHOUT a stored answer, retried after 10 min for the same request, is answered (not 409); refusals never say charged:false", async () => {
  const s = await paidSetup("bind-r1");
  // the first paid answer was never stored (e.g. receipt store failed / crash): settled row, no response
  const a = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(a.status, 200);
  s.db.raw.prepare("UPDATE settled_payments SET response = NULL, receipt_id = NULL, created_at = ?, updated_at = ?").run(new Date(Date.now() - 20 * 60000).toISOString(), new Date(Date.now() - 20 * 60000).toISOString());
  s.db.raw.prepare("DELETE FROM spot_receipts").run();
  const late = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(late.status, 200, JSON.stringify(late.body).slice(0, 200));
  assert.equal(s.paidReceipts().length, 1);
  const other = await send(s.t("https://spot.target.fixture/other"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(other.status, 409); assert.notEqual(other.body.charged, false, "a settled payment is never reported as not charged");
});
test("0.59.3 review 1: a PENDING row older than 10 min whose payment settled on chain finishes paid for the same request (not 409)", async () => {
  const s = await paidSetup("bind-r1b");
  const { verifyAndSettle: _v, settlementKey: sk, spotCfg: _c } = await import("../worker/src/lib.js");
  const pl = JSON.parse(atob(s.pay));
  const key = await sk({ network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, pl);
  const old = new Date(Date.now() - 20 * 60000).toISOString();
  s.db.raw.prepare("INSERT INTO settled_payments (key, resource, amount, settle, created_at, updated_at, state, target, method) VALUES (?, ?, '20000', '{}', ?, ?, 'pending', ?, 'GET')").run(key, "https://lookup.fixture" + SPOT, old, old, "https://spot.target.fixture/api");
  s.e.env.PAYSTATUS_PUBLIC_RPC = "https://rpc.chain.fixture"; s.e.env.PAYSTATUS_PUBLIC_RPC2 = "off"; s.e.env.RPC2_BASE_URL = "off";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => { if (String(u) !== "https://rpc.chain.fixture") return realFetch(u, init); const b = JSON.parse(init.body); const res = (result) => Response.json({ jsonrpc: "2.0", id: 1, result });
    if (b.method === "eth_getBlockByNumber") return res({ number: "0x1000", timestamp: "0x6700000" });
    if (b.method === "eth_call") return res("0x" + "0".repeat(63) + "1"); // nonce used: the payment settled
    if (b.method === "eth_getLogs") return res([{ topics: ["0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5", b.params[0].topics[1], b.params[0].topics[2]], transactionHash: "0x" + "cd".repeat(32), blockNumber: "0xff0" }]);
    return res(null); };
  let r; try { r = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } }); } finally { globalThis.fetch = realFetch; }
  assert.equal(r.status, 200, "pending is resolved before any reuse rule: " + JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.access.tx, "0x" + "cd".repeat(32));
  assert.equal(s.paidReceipts().length, 1);
});
test("0.59.3 review 2: when the pending insert failed, the settled row is still bound, so the same-request retry replays (not 409)", async () => {
  const s = await paidSetup("bind-r2");
  const real = s.db.prepare; s.db.prepare = (sql) => (/'pending'/.test(sql) ? { bind: () => ({ run: async () => { throw new Error("D1 busy"); } }) } : real(sql));
  const a = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  const b = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(a.status, 200); assert.equal(b.status, 200, JSON.stringify(b.body).slice(0, 200));
  assert.equal(s.db.raw.prepare("SELECT target FROM settled_payments").get().target, "https://spot.target.fixture/api");
});
test("0.59.3 review: a trivially different spelling of the same target URL is the same request (safeNorm), not a 409", async () => {
  const s = await paidSetup("bind-r4");
  const a = await send(s.t("https://spot.target.fixture/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  const b = await send(s.t("HTTPS://SPOT.target.fixture:443/api"), { envo: s.e, headers: { "payment-signature": s.pay } });
  assert.equal(a.status, 200); assert.equal(b.status, 200, JSON.stringify(b.body).slice(0, 200));
});
test("0.59.4 review: a replayed router payment that is re-probed keeps tier router-pack with credits_added 0 (no second credit)", async () => {
  const db = bindDb(); const e = spotEnv({ RECEIPTS_DB: db, SPOT_ROUTER_CLIENTS: "router-rp-1", SPOT_PARTNER_CLIENTS: "router-rp-1:1" });
  facMode = "ok"; spotTargetMode = "402";
  const T = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=router-rp-1";
  await send(T, { envo: e }); await send(T, { envo: e });
  const pay = spotPayment({ amount: "200000" });
  const paid = await send(T, { envo: e, headers: { "payment-signature": pay } });
  assert.equal(paid.body.access.tier, "router-pack"); assert.equal(paid.body.access.credits_added, 9);
  for (let i = 0; i < 9; i++) assert.equal((await send(T, { envo: e })).body.access.tier, "router-prepaid");
  db.raw.prepare("UPDATE settled_payments SET response = NULL").run(); // no stored answer: the replay is re-probed
  const again = await send(T, { envo: e, headers: { "payment-signature": pay } });
  assert.equal(again.status, 200, JSON.stringify(again.body).slice(0, 200));
  assert.equal(again.body.access.tier, "router-pack"); assert.equal(again.body.access.credits_added, 0);
});
test("0.52.0 funnel: our own wallet's payments are flagged self-test (excluded by the admin query)", async () => {
  const e = spotEnv();
  const fpts = [];
  e.env.FUNNEL = { writeDataPoint(p) { fpts.push(p); } };
  spotTargetMode = "402";
  facMode = "ok";
  const target = SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/api") + "&client=funnel-3";
  await send(target, { envo: e });
  facPayer = PAY_TO;
  try {
    await send(target, { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  } finally { facPayer = "0x" + "11".repeat(20); }
  assert.equal(fpts.filter((p) => p.blobs[0] === "paid").pop().doubles[2], 1);
});


test("0.54.0 terms freshness: lookup last_check carries terms age; quote documented in OpenAPI, MCP and llms.txt; rules list the two recheck codes", async () => {
  const r = await call("/v1/lookup?task=web-search&max_price=0.01&n=5");
  assert.equal(r.status, 200);
  const lc = r.body.results[0].last_check;
  assert.equal(lc.terms_max_age_hours, 24); assert.equal(lc.terms_stale, false); assert.ok(lc.terms_age_hours >= 0.9 && lc.terms_age_hours <= 1.1, String(lc.terms_age_hours));
  const r2 = await call("/v1/lookup?task=web-search&max_price=0.01&n=5", { envo: (() => { const e = mkEnv(); e.env.TERMS_MAX_AGE_HOURS = "0.5"; return e; })() });
  assert.equal(r2.body.results[0].last_check.terms_stale, true);
  const e = meteredEnv();
  const oa = (await send("/openapi.json", { envo: e })).body;
  const params = oa.paths["/v1/products/endpoint-spot-check"].get.parameters.map((x) => x.name);
  assert.ok(params.includes("quote"), params.join(","));
  const tools = (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { envo: e })).body.result.tools;
  assert.ok(tools.find((t) => t.name === "endpoint_spot_check").inputSchema.properties.quote);
  assert.match(tools.find((t) => t.name === "discover").description, /older than 24 h/);
  const rules = (await send("/rules.json", { envo: e })).body;
  for (const c of ["terms_changed_since_quote", "terms_stale"]) assert.ok(rules.reason_codes.some((x) => x.code === c && x.verdict === "recheck"), c);
  const llms = await (await worker.fetch(new Request("https://lookup.fixture/llms.txt"), e.env, { waitUntil() {} })).text();
  assert.match(llms, /older than 24 h comes back as recheck/);
  assert.ok(!/older than 7 days comes back as recheck/.test(llms), "unset env renders the 24 h default");
  assert.match(oa.paths["/v1/discover"].get.summary, /older than 24 h \(TERMS_MAX_AGE_HOURS\)/);
});

test("0.54.0 review fix: production TERMS_MAX_AGE_HOURS is 168 and llms.txt, OpenAPI, MCP discover and discover rules render 7 days from env; README says 7 days", async () => {
  const toml = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  const vars = toml.split(/^\[vars\]\s*$/m)[1].split(/^\[/m)[0];
  assert.match(vars, /^TERMS_MAX_AGE_HOURS = "168"$/m, "set in [vars]");
  assert.match(readFileSync(new URL("../README.md", import.meta.url), "utf8"), /terms are older than 7 days comes back as recheck/);
  const e = meteredEnv(); e.env.TERMS_MAX_AGE_HOURS = "168";
  const llms = await (await worker.fetch(new Request("https://lookup.fixture/llms.txt"), e.env, { waitUntil() {} })).text();
  assert.match(llms, /older than 7 days comes back as recheck/); assert.ok(!/older than 24 h comes back/.test(llms));
  const oa = (await send("/openapi.json", { envo: e })).body;
  assert.match(oa.paths["/v1/discover"].get.summary, /older than 7 days \(TERMS_MAX_AGE_HOURS\)/);
  const tools = (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { envo: e })).body.result.tools;
  assert.match(tools.find((t) => t.name === "discover").description, /older than 7 days \(TERMS_MAX_AGE_HOURS\)/);
  const { termsWindowText } = await import("../worker/src/freshness.js");
  assert.equal(termsWindowText(168), "7 days"); assert.equal(termsWindowText(24), "24 h"); assert.equal(termsWindowText(36), "36 h");
});

test("0.55.0 skip-reason tuning: OpenAPI and MCP endpoint_spot_check text render the fallback window from TRANSIENT_SKIP_AFTER_HOURS; rules.json lists the six codes", async () => {
  const e = meteredEnv();
  let oa = (await send("/openapi.json", { envo: e })).body;
  const d200 = (o) => o.paths["/v1/products/endpoint-spot-check"].get.responses[200].description;
  assert.match(d200(oa), /HTTP 429 \(rate_limited\)/); assert.match(d200(oa), /after 24 h \(TRANSIENT_SKIP_AFTER_HOURS\)/); assert.match(d200(oa), /a plain 403 stays skip\/no_paywall/);
  let tools = (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { envo: e })).body.result.tools;
  assert.match(tools.find((t) => t.name === "endpoint_spot_check").description, /after 24 h \(TRANSIENT_SKIP_AFTER_HOURS\)/);
  const e2 = meteredEnv(); e2.env.TRANSIENT_SKIP_AFTER_HOURS = "48";
  oa = (await send("/openapi.json", { envo: e2 })).body;
  assert.match(d200(oa), /after 2 days \(TRANSIENT_SKIP_AFTER_HOURS\)/);
  tools = (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { envo: e2 })).body.result.tools;
  assert.match(tools.find((t) => t.name === "endpoint_spot_check").description, /after 2 days \(TRANSIENT_SKIP_AFTER_HOURS\)/);
  const rules = (await send("/rules.json", { envo: e })).body;
  const by = Object.fromEntries(rules.reason_codes.map((x) => [x.code, x.verdict]));
  assert.deepEqual(["rate_limited", "waf_challenge", "dns_error"].map((c) => by[c]), ["recheck", "recheck", "recheck"]);
  assert.deepEqual(["rate_limited_persistent", "waf_blocked_persistent", "dns_error_persistent"].map((c) => by[c]), ["skip", "skip", "skip"]);
  assert.equal(by.no_paywall, "skip"); assert.equal(by.ssrf_blocked, "skip");
});

test("0.56.0 per-target timeout + per-host circuit breaker: rules.json lists host_unstable (recheck, low); OpenAPI renders PROBE_TIMEOUT_MS and BREAKER_* from env; MCP text names host_unstable", async () => {
  const e = meteredEnv();
  let oa = (await send("/openapi.json", { envo: e })).body;
  const d200 = (o) => o.paths["/v1/products/endpoint-spot-check"].get.responses[200].description;
  assert.match(d200(oa), /PROBE_TIMEOUT_MS, default 8000 ms; over it: recheck\/timeout/);
  assert.match(d200(oa), /failed 3 times \(5xx, timeout, connection error\) within 10 min answers recheck\/host_unstable for 15 min without fetching the target, no free check used and never charged/);
  const e2 = meteredEnv(); Object.assign(e2.env, { PROBE_TIMEOUT_MS: "5000", BREAKER_FAILS: "5", BREAKER_WINDOW_MIN: "20", BREAKER_COOLDOWN_MIN: "30" });
  oa = (await send("/openapi.json", { envo: e2 })).body;
  assert.match(d200(oa), /default 5000 ms/); assert.match(d200(oa), /failed 5 times .* within 20 min .* for 30 min/);
  const tools = (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { envo: e })).body.result.tools;
  assert.match(tools.find((t) => t.name === "endpoint_spot_check").description, /recheck\/host_unstable/);
  const rules = (await send("/rules.json", { envo: e })).body;
  const hu = rules.reason_codes.find((x) => x.code === "host_unstable");
  assert.equal(hu.verdict, "recheck"); assert.equal(hu.confidence, "low"); assert.ok(hu.text);
  assert.match(rules.rules_version, /^2026-/);
  const { RULES_VERSION } = await import("../worker/src/rules.js");
  assert.equal(rules.rules_version, RULES_VERSION);
  const { decideVerdict } = await import("../worker/src/spotcheck.js");
  assert.deepEqual(decideVerdict({ reachable: false, error: "fetch timeout", timeout_ms: 8000 }), { verdict: "recheck", reason: "timeout" });
  assert.deepEqual(decideVerdict({ reachable: false, host_unstable: true }), { verdict: "recheck", reason: "host_unstable" });
});

test("0.57.0 multi-probe before pay: rules.json lists terms_unstable (recheck, low); OpenAPI renders MULTIPROBE_COUNT / MULTIPROBE_GAP_MS and the worst case from env; MCP text and llms.txt name terms_unstable; MULTIPROBE_COUNT=1 says off", async () => {
  const e = meteredEnv();
  delete e.env.MULTIPROBE_GAP_MS; // the harness sets 0; render the production default here
  const d200 = (o) => o.paths["/v1/products/endpoint-spot-check"].get.responses[200].description;
  let oa = (await send("/openapi.json", { envo: e })).body;
  assert.match(d200(oa), /confirmed by a second probe of the same target 250 ms later within the same budget \(a confirm probe gets at least 1500 ms; worst case 9750 ms\): different 402 terms \(scheme, network, asset or payTo, or an amount more than 1% apart\) are recheck\/terms_unstable \(receipt probe\.multiprobe\.diff_fields names the fields\)/);
  assert.match(d200(oa), /a failed confirm probe \(5xx, timeout, connection error\) is its own recheck \(server_error, timeout, unreachable\), still one free check or one \$0\.02 payment \(MULTIPROBE_COUNT, MULTIPROBE_GAP_MS\)/);
  assert.ok(JSON.stringify(oa).includes('"terms_unstable"'), "paid reason enum");
  const e3 = meteredEnv(); Object.assign(e3.env, { MULTIPROBE_COUNT: "3", MULTIPROBE_GAP_MS: "100", PROBE_TIMEOUT_MS: "5000" });
  oa = (await send("/openapi.json", { envo: e3 })).body;
  assert.match(d200(oa), /a second probe \(and a third as a tie-break\) of the same target 100 ms later .*worst case 8200 ms/);
  const e1 = meteredEnv(); Object.assign(e1.env, { MULTIPROBE_COUNT: "1" });
  assert.match(d200((await send("/openapi.json", { envo: e1 })).body), /multi-probe before pay is off \(MULTIPROBE_COUNT=1\)/);
  const tools = (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { envo: e })).body.result.tools;
  assert.match(tools.find((t) => t.name === "endpoint_spot_check").description, /recheck\/terms_unstable/);
  const llms = async (envo) => { const r = await worker.fetch(new Request("https://lookup.fixture/llms.txt", { headers: { "user-agent": "agent-x/1.0" } }), envo.env, { waitUntil() {} }); return r.text(); };
  assert.match(await llms(e), /0\.57\.0: before a live pay we probe the target a second time \(250 ms later, same PROBE_TIMEOUT_MS budget, at least 1500 ms for the confirm probe\); terms_unstable = /);
  assert.match(await llms(e1), /multi-probe before pay is off \(MULTIPROBE_COUNT=1\)/);
  const rules = (await send("/rules.json", { envo: e })).body;
  const tu = rules.reason_codes.find((x) => x.code === "terms_unstable");
  assert.equal(tu.verdict, "recheck"); assert.equal(tu.confidence, "low"); assert.ok(tu.text);
  const { RULES_VERSION } = await import("../worker/src/rules.js");
  assert.equal(rules.rules_version, RULES_VERSION);
  const { decideVerdict } = await import("../worker/src/spotcheck.js");
  assert.deepEqual(decideVerdict({ reachable: true, http_status: 402, x402_challenge: true, known_answer: true, accepts: [{}], terms_unstable: true }), { verdict: "recheck", reason: "terms_unstable" });
  assert.deepEqual(decideVerdict({ ssrf_blocked: true, terms_unstable: true }), { verdict: "skip", reason: "ssrf_blocked" }, "SSRF wins");
  const fs = await import("node:fs");
  const readme = fs.readFileSync(new URL("../worker/README.md", import.meta.url), "utf8");
  assert.match(readme, /## Multi-probe before pay \(0\.57\.0\)/); assert.match(readme, /`MULTIPROBE_COUNT` \| 2 \| integer 1-3 \(1 = off\)/);
});

test("0.57.0 review: the confirm probe runs only after access is granted: an unpaid over-quota 402 makes ONE probe; a paid check whose confirm turns pay into recheck is verified, settled and charged exactly like a first-probe recheck", async () => {
  const e = spotEnv(); // 1 free check per day
  facMode = "ok"; facCalls.length = 0;
  const U = (k) => SPOT + "?url=" + encodeURIComponent("https://spot.target.fixture/mp-" + k) + "&client=spot-mp-1";
  spotTargetMode = "402"; spotHits = 0;
  const free = await send(U("free"), { envo: e });
  assert.equal(free.body.verdict, "pay"); assert.equal(free.body.access.tier, "free"); assert.equal(spotHits, 2, "free check taken -> probe + confirm");
  // over quota, no payment header: the 402 goes out after ONE probe (no confirm)
  spotHits = 0;
  const unpaid = await send(U("over"), { envo: e });
  assert.equal(unpaid.status, 402); assert.equal(unpaid.body.accepts[0].amount, "20000"); assert.equal(spotHits, 1, "unpaid over-quota: one outbound probe");
  assert.equal(facCalls.length, 0);
  // a rejected payment is also answered before any confirm
  facMode = "invalid"; spotHits = 0;
  assert.equal((await send(U("bad"), { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } })).status, 402);
  assert.equal(spotHits, 1); facMode = "ok";
  const paidShape = (r) => [r.status, r.body.verdict, r.body.access.tier, r.body.access.charged_usd, !!r.headers.get("payment-response"), r.body.payment, r.body.payment_terms_sha256];
  // today's recheck path (first probe 5xx, never confirmed): verify + settle, charged $0.02, recheck answer
  spotTargetMode = "s503"; facCalls.length = 0; spotHits = 0;
  const base = await send(U("s503"), { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.deepEqual(paidShape(base), [200, "recheck", "paid", "0.02", true, null, null]);
  assert.equal(base.body.reason, "server_error"); assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]); assert.equal(spotHits, 1);
  // confirm turns pay into recheck/terms_unstable AFTER the payment: identical settle + charge
  spotTargetMode = "flipwallet"; spotFlipN = 0; facCalls.length = 0; spotHits = 0;
  const flip = await send(U("flip"), { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.deepEqual(paidShape(flip), paidShape(base)); assert.equal(flip.body.reason, "terms_unstable");
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"], "settled once, before the confirm"); assert.equal(spotHits, 2);
  assert.deepEqual(flip.body.probe.multiprobe.diff_fields, ["payTo"]);
  // confirm fails (5xx) after the payment: same as today's server_error recheck
  spotTargetMode = "confirm503"; spotFlipN = 0; facCalls.length = 0; spotHits = 0;
  const c5 = await send(U("c503"), { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.deepEqual(paidShape(c5), paidShape(base)); assert.equal(c5.body.reason, "server_error");
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]); assert.equal(spotHits, 2);
  // confirm matches after payment: pay as before, charged once
  spotTargetMode = "402"; facCalls.length = 0; spotHits = 0;
  const ok = await send(U("ok"), { envo: e, headers: { "payment-signature": spotPayment({ amount: "20000" }) } });
  assert.equal(ok.body.verdict, "pay"); assert.equal(ok.body.access.charged_usd, "0.02"); assert.ok(ok.body.payment); assert.equal(spotHits, 2);
  assert.deepEqual(facCalls.map((x) => x[0]), ["/verify", "/settle"]);
  spotTargetMode = "402";
});

test("0.57.0 /docs says checks read Base and Solana terms, and the 402xAgent check accepts USDC on Base or Solana", async () => {
  const { docsHtml } = await import("../worker/src/pages.js");
  assert.match(docsHtml("https://402xagent.com", "https://api.402xagent.com"), /<p>Checks read target terms on Base and Solana; the 402xAgent check accepts USDC on Base or Solana, and other paid routes are USDC on Base\.<\/p>/);
});

// ---------------------------------------------------------------- 0.57.1: free Try-it box on /docs
const FIX_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "docs_0.57.0");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const TRY_RE = /<section id="try-it" aria-labelledby="try-it-h">[\s\S]*?<\/section>\n/;
const rawGet = async (path, e, host = "https://402xagent.com", headers = {}) => {
  const res = await worker.fetch(new Request(host + path, { headers: { "user-agent": "Mozilla/5.0 test", "cf-connecting-ip": "203.0.113.9", ...headers } }), e.env, { waitUntil() {} });
  return { status: res.status, headers: res.headers, text: await res.text() };
};

test("0.57.1 /docs try-it: section renders once with the prefill, label, output region and the external script; no inline script", async () => {
  const T = await import("../worker/src/tryit.js");
  const e = spotEnv({ SPOT_FREE_PER_DAY: "5" });
  for (const host of ["https://402xagent.com", "https://api.402xagent.com"]) {
    const r = await rawGet("/docs", e, host);
    assert.equal(r.status, 200);
    const m = r.text.match(TRY_RE); assert.ok(m, "section present on " + host);
    assert.equal(r.text.match(/id="try-it"/g).length, 1);
    const sec = m[0];
    assert.equal(T.DOCS_TRYIT_PREFILL, "https://api.402xagent.com/v1/lookup/paid");
    assert.ok(sec.includes('value="https://api.402xagent.com/v1/lookup/paid"'), "prefill");
    assert.ok(sec.includes('placeholder="https://example.com/paid-endpoint"'));
    assert.ok(sec.includes('<label for="tryit-url">') && sec.includes('id="tryit-out" role="status" aria-live="polite"'));
    assert.ok(sec.includes('<script src="/docs/try-it.js" defer></script>'));
    assert.deepEqual((r.text.match(/<script\b[^>]*>/g) || []), ['<script src="/docs/anchors.js">', '<script src="/docs/try-it.js" defer>'], "only the two same-origin external scripts (0.58.6: + the hash forwarder)");
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(r.text), "no inline script");
    assert.ok(!/\son[a-z]+=/i.test(sec), "no inline event handlers");
    assert.ok(sec.indexOf("try-it") < r.text.length && r.text.indexOf(sec) < r.text.indexOf('<h2 id="quick-start">'), "placed before quick start (the 402 message points below)");
    assert.match(sec, /5 a day, then \$0\.02 per check over x402/);
    // strict CSP on /docs: no inline script, same-origin fetch only
    const csp = r.headers.get("content-security-policy");
    assert.equal(csp, T.DOCS_CSP);
    assert.match(csp, /script-src 'self' https:\/\/static\.cloudflareinsights\.com(;|$)/); // 0.58.1: + Cloudflare Web Analytics only assert.ok(!/script-src[^;]*unsafe/.test(csp)); assert.match(csp, /connect-src 'self'/); assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("content-type"), /text\/html/);
  }
});

test("0.57.1 /docs try-it: everything outside the new section is byte-identical to 0.57.0 (all flag combos); homepage unchanged", async () => {
  const { docsHtml } = await import("../worker/src/pages.js");
  const { landingHtml } = await import("../worker/src/landing.js");
  const want = JSON.parse(readFileSync(join(FIX_DIR, "sha256.json"), "utf8"));
  for (const er of [false, true]) for (const wt of [false, true]) {
    const h = docsHtml("https://402xagent.com", "https://api.402xagent.com", { endpointReport: er, watchtower: wt, tryIt: { freePerDay: 5 } });
    assert.ok(TRY_RE.test(h));
    // Copy-only "Base or Solana" docs wording: put the older "USDC on Base only" back before hashing against the 0.57.0 fixture.
    const baseOnly = (t) => t.split("the 402xAgent check accepts USDC on Base or Solana, and other paid routes are USDC on Base.</p>").join("paying 402xAgent itself is USDC on Base only.</p>");
    assert.equal(sha(baseOnly(h.replace(TRY_RE, ""))), want[`docs_er${+er}_wt${+wt}`], `docs er=${er} wt=${wt} outside the section`);
    assert.equal(sha(baseOnly(docsHtml("https://402xagent.com", "https://api.402xagent.com", { endpointReport: er, watchtower: wt, tryIt: false }))), want[`docs_er${+er}_wt${+wt}`], "tryIt:false gives the old page");
  }
  // 0.58.6: /docs is split into product pages (docs.js); the legacy generator above is what they are cut from, and
  // tests/docs_split_test.mjs proves every block of it is re-housed. The served index still carries the legacy intro + quick start.
  const e = spotEnv({ ENDPOINT_REPORT: "1", WATCHTOWER: "1" });
  const served = (await rawGet("/docs", e)).text;
  const old = readFileSync(join(FIX_DIR, "docs_er1_wt1.html"), "utf8");
  const oldQuick = old.slice(old.indexOf('<h2 id="quick-start">'), old.indexOf('<h2 id="endpoint-report">'));
  assert.ok(oldQuick.length > 50 && served.includes(oldQuick), "quick start verbatim on the index");
  { // 0.59.9: the homepage hash no longer depends on crawl data. The crawl-driven parts (the example card, and the hero
    // label / dates from RECEIPTS_META) are taken out: the card is cut with HOME_CARD_RE (exactly one, else fail) and the
    // page is rendered with a fixed meta. Everything else on the page is still byte-guarded. home_0599_static was taken on
    // main 0.59.9, whose full page (with main's 2026-10-27 crawl) is byte-identical to the 0.57.1 `home` hash.
    // Retaken 2026-11-17 when the unused landingHtml aer-badge ("Independently tracked by agenteconomy.report") was removed.
    const { HOME_CARD_RE } = await import("../worker/src/landing.js");
    const FIXED = { crawled_at: "2026-10-27T17:36:57Z", endpoints_covered: 121785 };
    const page = landingHtml("https://402xagent.com", FIXED);
    assert.equal((page.match(new RegExp(HOME_CARD_RE.source, "g")) || []).length, 1, "exactly one example card");
    // 0.61.0: the two X handle meta lines (@402xAgent) are removed before hashing; tests/agentcard_logo_0610_test.mjs checks them
    assert.equal(sha(page.split('<meta name="twitter:site" content="@402xAgent">\n<meta name="twitter:creator" content="@402xAgent">\n').join("").replace(HOME_CARD_RE, "")), want.home_0599_static, "homepage HTML unchanged outside the crawl-driven card");
  }
  const home = await rawGet("/", e, "https://402xagent.com", { accept: "text/html" });
  assert.ok(!home.text.includes("try-it.js") && !home.text.includes('id="try-it"'), "no try-it / badge on the homepage");
});

test("0.57.1 /docs/try-it.js: served as JS, parses, no innerHTML / eval, same-origin GET of the free check with the site ref, every state handled", async () => {
  const T = await import("../worker/src/tryit.js");
  const e = spotEnv();
  const r = await rawGet("/docs/try-it.js", e);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/javascript/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.text, T.DOCS_TRYIT_JS);
  new Function(r.text); // syntax check
  for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) assert.ok(!r.text.includes(bad), bad);
  assert.ok(r.text.includes('fetch("/v1/products/endpoint-spot-check?"'), "relative same-origin URL");
  assert.ok(r.text.includes('credentials: "same-origin"'));
  assert.ok(r.text.includes('"via-402xagent-site"'), "same ref as the homepage try-it box (own-ref list)");
  assert.ok(!/payment-signature|x-payment|client=/i.test(r.text), "never sends a payment header or a client id");
  for (const s of ["x.status === 402", "x.status === 429", "x.status === 400", "timedOut", "Couldn't reach 402xAgent", "You've used today's", "free checks. Agents can keep checking for $0.02 each over x402; see below.", "This endpoint is slow to respond, try again in a moment.", "TIMEOUT_MS = 15000", "ctl.abort()", "btn.disabled = on"]) assert.ok(r.text.includes(s), s);
  assert.equal(T.DOCS_TRYIT_TIMEOUT_MS, 15000);
  // never renders buyer-side data: tx hashes, payer, proofs, IPs
  for (const k of ["access.tx", ".payer", "basescan", "settle", "cf-connecting-ip"]) assert.ok(!r.text.includes(k), k);
  assert.equal((await rawGet("/docs/try-it.js", e, "https://api.402xagent.com")).status, 200);
  const post = await worker.fetch(new Request("https://402xagent.com/docs/try-it.js", { method: "POST" }), e.env, { waitUntil() {} });
  assert.equal(post.status, 405);
});

test("0.57.1 try-it requests are the normal free check: same quota (free, then the $0.02 402), same 400 for a bad url; no pricing change", async () => {
  const e = spotEnv();
  spotTargetMode = "402";
  const U = (u) => "/v1/products/endpoint-spot-check?" + new URLSearchParams({ url: u, ref: "via-402xagent-site" });
  const first = await send(U("https://spot.target.fixture/api"), { envo: e, ua: "Mozilla/5.0", ip: "198.51.100.77" });
  assert.equal(first.status, 200); assert.equal(first.body.access.tier, "free");
  assert.ok(!("payment" in first.body), "free shape unchanged: no exact terms");
  let last = first;
  for (let i = 0; i < 30 && last.status === 200; i++) last = await send(U("https://spot.target.fixture/api"), { envo: e, ua: "Mozilla/5.0", ip: "198.51.100.77" });
  assert.equal(last.status, 402);
  assert.equal(last.body.accepts[0].amount, "20000"); assert.equal(last.body.price_usd, "0.02");
  const bad = await send(U("not a url"), { envo: e, ua: "Mozilla/5.0", ip: "198.51.100.77" });
  assert.equal(bad.status, 400); assert.ok(bad.body.error);
});

test("0.57.1 prefill self-probe: a spot-check of the exact prefill URL is served in-process (no same-zone fetch) and returns the real $0.02 402 terms", async () => {
  const T = await import("../worker/src/tryit.js");
  const e = spotEnv();
  const ofetch = globalThis.fetch; const outer = [];
  // a same-zone subrequest in production does not reach the Worker (522): make any outbound fetch to our hosts fail loudly
  globalThis.fetch = async (u, init) => { const s = String(u && u.url ? u.url : u); let h = ""; try { h = new URL(s).hostname; } catch (_) {} if (/(^|\.)402xagent\.com$/.test(h)) { outer.push(s); return new Response("same-zone", { status: 522 }); } return ofetch(u, init); };
  try {
    const s = await send("/v1/products/endpoint-spot-check?" + new URLSearchParams({ url: T.DOCS_TRYIT_PREFILL, ref: "via-402xagent-site" }), { envo: e, ua: "Mozilla/5.0", ip: "198.51.100.78" });
    assert.equal(s.status, 200, JSON.stringify(s.body).slice(0, 300));
    assert.equal(s.body.verdict, "pay", JSON.stringify(s.body).slice(0, 300));
    assert.notEqual(s.body.reason_code, "server_error");
    // the exact terms the probe read in-process (exempt self-test client gets the paid shape): our real $0.02 USDC-on-Base 402
    const x = await send("/v1/products/endpoint-spot-check?" + new URLSearchParams({ url: T.DOCS_TRYIT_PREFILL, client: "withgrokbot-selftest" }), { envo: e });
    assert.equal(x.body.verdict, "pay", JSON.stringify(x.body).slice(0, 300));
    assert.deepEqual([x.body.payment.network, x.body.payment.amount.atomic, x.body.payment.pay_to.toLowerCase()], ["eip155:8453", "20000", PAY_TO.toLowerCase()]);
    assert.deepEqual(outer, [], "never fetched our own zone over the network");
  } finally { globalThis.fetch = ofetch; }
});

test("0.57.1 review: the try-it UI never shows the claimed_price hint; the API JSON keeps it unchanged", async () => {
  const T = await import("../worker/src/tryit.js");
  const e = spotEnv({ SPOT_FREE_PER_DAY: "5" });
  spotTargetMode = "402";
  // API: an unlisted pay still carries the hint, byte for byte as before
  const api = await send("/v1/products/endpoint-spot-check?" + new URLSearchParams({ url: "https://spot.target.fixture/unlisted-hint", ref: "via-402xagent-site" }), { envo: e, ua: "Mozilla/5.0", ip: "198.51.100.79" });
  assert.equal(api.status, 200); assert.equal(api.body.verdict, "pay");
  assert.equal(api.body.reason, "payment request found (pass claimed_price to compare the price)");
  // UI: the script's uiReason (the only path from reason to the page) drops any claimed_price hint
  const src = T.DOCS_TRYIT_JS.match(/function uiReason[\s\S]*?\n  }\n/);
  assert.ok(src, "uiReason present");
  assert.ok(T.DOCS_TRYIT_JS.includes("document.createTextNode(uiReason(j.reason || j.reason_code || \"\"))"), "reason only reaches the page through uiReason");
  const uiReason = new Function(src[0] + "; return uiReason;")();
  assert.equal(uiReason(api.body.reason), "payment request found");
  for (const r of ["payment request found (pass claimed_price to compare the price)", "payment request found (add &claimed_price=0.01 to compare)", "price unlisted; pass claimed_price to compare", "payment request found (pass Claimed Price to compare)"]) {
    const u = uiReason(r); assert.ok(!/claimed[_ ]price/i.test(u), r + " -> " + u); assert.ok(u.length > 0);
  }
  for (const r of ["listed $0.02, payment request matches the listed price", "price unlisted, the endpoint returned a server error, try again later"]) assert.equal(uiReason(r), r, "other reasons unchanged");
  assert.ok(!/claimed_price/.test(T.docsTryItHtml()), "no hint in the static section either");
});

// 0.62.0 paid-check upsell: every free endpoint-spot-check answer (JSON, MCP, dry run) carries the same paid_check block
test("0.62.0 paid_check: free JSON, MCP and dry-run answers carry the paid_check block; paid-only fields stay out", async () => {
  const { paidCheckBlock, PAID_CHECK_NOTE, PAID_CHECK_AMOUNT_ATOMIC } = await import("../worker/src/paidcheck.js");
  const { SPOT_PAID_ATOMIC } = await import("../worker/src/lib.js");
  assert.equal(PAID_CHECK_AMOUNT_ATOMIC, SPOT_PAID_ATOMIC, "price from the paid path");
  const target = "https://spot.target.fixture/api";
  const e = spotEnv();
  spotTargetMode = "402";
  const r = await send(SPOT + "?url=" + encodeURIComponent(target) + "&claimed_price=0.001&client=paidcheck-0620", { envo: e });
  assert.equal(r.status, 200); assert.equal(r.body.access.tier, "free");
  assert.deepEqual(r.body.paid_check, paidCheckBlock(target));
  assert.equal(r.body.paid_check.note, PAID_CHECK_NOTE);
  assert.equal(r.body.paid_check.price_usd, "0.02");
  assert.ok(r.body.paid_check.how.url.startsWith("https://api.402xagent.com/v1/products/endpoint-spot-check?url=" + encodeURIComponent(target) + "&"));
  for (const k of ["pay_to", "payment", "quoted_price_usd", "network"]) assert.ok(!(k in r.body), "free answer still has no " + k);
  const e2 = spotEnv();
  const m = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "endpoint_spot_check", arguments: { url: target, claimed_price: 0.001 } } }, { envo: e2 });
  assert.deepEqual(m.body.result.structuredContent.paid_check, paidCheckBlock(target), "MCP free answer");
  const d = await send(SPOT + "?url=" + encodeURIComponent(target) + "&mode=dry-run&client=paidcheck-dry", { envo: spotEnv({ RECEIPTS_DB: fakeD1() }) });
  assert.equal(d.status, 200, JSON.stringify(d.body).slice(0, 200)); assert.deepEqual(d.body.paid_check, paidCheckBlock(target), "dry run");
  // a paid / exempt answer does not get it
  const ex = await send(SPOT + "?url=" + encodeURIComponent(target) + "&claimed_price=0.001&client=withgrokbot-selftest", { envo: spotEnv() });
  assert.ok(!("paid_check" in ex.body), "exempt answer unchanged");
});

// 0.62.0 receipt-scrape protection: per-client limit with 429 + Retry-After; payscout.dev never limited; receipts by id edge-cached
test("0.62.0 receipt guard: 429 + Retry-After past the per-client limit, payscout.dev never limited, immutable cache for receipt ids", async () => {
  const { receiptGuard, RECEIPT_RATE_PER_MIN, RECEIPT_IMMUTABLE_CC, RECEIPT_CRAWL_CC, isPayscoutRequest } = await import("../worker/src/receiptguard.js");
  const e = spotEnv(); const env = e.env;
  const now = new Date("2026-11-03T18:00:30Z");
  let calls = 0; const inner = async () => { calls++; return new Response("{}", { status: 200, headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } }); };
  const mk = (u, h = {}) => { const url = new URL(u); return [new Request(url, { headers: { "cf-connecting-ip": "198.51.100.77", ...h } }), url]; };
  const go = async (u, h, cache = null) => { const [req, url] = mk(u, h); return receiptGuard(req, env, null, url, url.pathname, inner, { now, cache }); };
  for (let i = 0; i < RECEIPT_RATE_PER_MIN; i++) assert.equal((await go("https://402xagent.com/v1/receipts/sc-0123456789abcdef")).status, 200, "under the limit " + i);
  const over = await go("https://402xagent.com/v1/receipts/sc-0123456789abcdef");
  assert.equal(over.status, 429); assert.equal(over.headers.get("retry-after"), "30"); assert.equal((await over.json()).code, "rate_limited");
  // payscout.dev: by host, Origin or Referer, and the old-host redirect path, never blocked even past the limit
  for (const [u, h] of [["https://payscout.dev/v1/receipts/sc-0123456789abcdef", {}], ["https://api.payscout.dev/v1/receipts/0123456789", {}],
    ["https://402xagent.com/v1/receipts/sc-0123456789abcdef", { origin: "https://payscout.dev" }], ["https://402xagent.com/v1/receipts/sc-0123456789abcdef", { referer: "https://www.payscout.dev/skips" }]]) {
    assert.equal((await go(u, h)).status, 200, "payscout " + u + JSON.stringify(h));
  }
  assert.equal(isPayscoutRequest(new Request("https://402xagent.com/x", { headers: { referer: "https://notpayscout.dev/" } }), new URL("https://402xagent.com/x")), false, "look-alike host is not exempt");
  const redirect = await worker.fetch(new Request("https://payscout.dev/v1/receipts/sc-0123456789abcdef", { headers: { accept: "text/html", "user-agent": "Mozilla/5.0", "cf-connecting-ip": "198.51.100.77" } }), env, { waitUntil() {} });
  assert.notEqual(redirect.status, 429, "payscout.dev redirect path never blocked"); assert.equal(redirect.status, 301);
  // edge cache: second read of the same id is a cache hit (inner not called), immutable for live ids, 1 h for crawl ids
  const store = new Map(); const cache = { async match(k) { const v = store.get(k); return v ? v.clone() : undefined; }, async put(k, v) { store.set(k, v); } };
  const env2 = spotEnv().env; calls = 0;
  const g2 = async (u, h = {}) => { const [req, url] = mk(u, h); return receiptGuard(req, env2, null, url, url.pathname, inner, { now, cache }); };
  const a = await g2("https://402xagent.com/v1/receipts/sc-0123456789abcdef");
  assert.equal(a.headers.get("cache-control"), RECEIPT_IMMUTABLE_CC); assert.equal(a.headers.get("x-receipt-cache"), "miss");
  const b = await g2("https://402xagent.com/v1/receipts/sc-0123456789abcdef");
  assert.equal(b.headers.get("x-receipt-cache"), "hit"); assert.equal(calls, 1);
  const html = await g2("https://402xagent.com/v1/receipts/sc-0123456789abcdef", { accept: "text/html" });
  assert.equal(html.headers.get("x-receipt-cache"), "miss", "HTML page cached separately from JSON"); assert.equal(calls, 2);
  assert.equal((await g2("https://402xagent.com/v1/receipts/0123456789")).headers.get("cache-control"), RECEIPT_CRAWL_CC);
  const list = await g2("https://402xagent.com/v1/receipts?type=live");
  assert.equal(list.headers.get("cache-control"), "public, max-age=60", "lists are not cached as immutable");
  // kill switch
  const off = { ...spotEnv().env, RECEIPT_GUARD: "off" };
  const [rq, uu] = mk("https://402xagent.com/v1/receipts/sc-0123456789abcdef");
  assert.equal((await receiptGuard(rq, off, null, uu, uu.pathname, inner, { now, cache })).headers.get("cache-control"), "public, max-age=60");
});

let passed = 0, skipped = 0;
const SKIP = Symbol("skip");
test("openapi: every paid (402) operation, free-first /v1/lookup included, carries x-payment-info", async () => {
  const oa = (await send("/openapi.json", {})).body;
  let n = 0;
  for (const [p, item] of Object.entries(oa.paths)) for (const [m, op] of Object.entries(item)) {
    if (!op || !op.responses || !op.responses[402]) continue;
    n++;
    assert.ok(op["x-payment-info"], `${m} ${p} missing x-payment-info`);
  }
  assert.ok(n >= 6, "expected several paid operations, got " + n);
});

test("openapi: /v1/products/pdf-tables declared with 402 + per-page x-payment-info from pdfCfg (PDF_TABLES=1 only)", async () => {
  const { openapi } = await import("../worker/src/lib.js");
  const { pdfCfg, PDF_PATH, PDF_DEFAULT_PRICE_ATOMIC, PDF_DEFAULT_OCR_UNITS } = await import("../worker/src/pdftables.js");
  assert.ok(!(PDF_PATH in openapi("https://api.402xagent.com", {}).paths), "off by default");
  const env = { PDF_TABLES: "1" }, pc = pdfCfg(env);
  const oa = openapi("https://api.402xagent.com", env);
  assert.equal(PDF_DEFAULT_PRICE_ATOMIC, "5000"); assert.equal(PDF_DEFAULT_OCR_UNITS, 3);
  for (const m of ["get", "post"]) {
    const op = oa.paths[PDF_PATH][m];
    assert.ok(op.responses[402], m + " documents 402");
    const p = op["x-payment-info"].price;
    assert.deepEqual([p.unit, p.amount_per_page, p.amount_per_page_atomic, p.scanned_page_units, p.amount_per_scanned_page, p.max_pages], ["page", "0.005", pc.unitAtomic, pc.ocrUnits, "0.015", pc.maxPages]);
    assert.equal(op["x-payment-info"].protocols[0].x402.payTo, pc.payTo);
  }
  const alt = openapi("https://api.402xagent.com", { PDF_TABLES: "1", PDF_PRICE_ATOMIC: "7000" }).paths[PDF_PATH].get["x-payment-info"].price;
  assert.deepEqual([alt.amount_per_page, alt.amount_per_scanned_page], ["0.007", "0.021"], "price follows PDF_PRICE_ATOMIC");
});

test("pdf-tables: OpenAPI, llms.txt and docs all say ocr=auto bills 3 units for EVERY page; use ocr=never for digital PDFs", async () => {
  const { openapi } = await import("../worker/src/lib.js");
  const { pdfCfg, pdfDocs, pdfOcrBillingNote, PDF_PATH } = await import("../worker/src/pdftables.js");
  const env = { PDF_TABLES: "1" }, pc = pdfCfg(env), note = pdfOcrBillingNote(pc);
  assert.match(note, /ocr=auto bills 3 units \(\$0\.015\) for EVERY page/); assert.match(note, /Use ocr=never \(the default, \$0\.005\/page\) for digital PDFs/);
  const op = openapi("https://api.402xagent.com", env).paths[PDF_PATH].get;
  assert.ok(op["x-payment-info"].price.note.includes(note)); assert.ok(op.summary.includes("EVERY page")); assert.ok(op.parameters.find((x) => x.name === "ocr").description.includes(note));
  assert.equal(pdfDocs(pc).price.ocr_billing, note);
  const e = meteredEnv(); e.env.PDF_TABLES = "1";
  const llms = await (await worker.fetch(new Request("https://api.402xagent.com/llms.txt"), e.env, { waitUntil() {} })).text();
  const line = llms.split("\n").find((l) => l.startsWith("- PDF tables"));
  assert.ok(line && line.includes(note) && line.includes("$0.005 USDC per page"), line);
  const off = await (await worker.fetch(new Request("https://api.402xagent.com/llms.txt"), meteredEnv().env, { waitUntil() {} })).text();
  assert.ok(!off.includes("- PDF tables"), "off by default");
});

for (const [name, fn] of T) {
  try {
    await fn({ skip(msg) { throw { [SKIP]: msg }; } });
    passed++;
    console.log("PASS " + name);
  } catch (e) {
    if (e && e[SKIP] !== undefined) { skipped++; console.log("SKIP " + name + ": " + e[SKIP]); continue; }
    console.log("FAIL " + name + "\n  " + (e && e.stack ? e.stack.split("\n").slice(0, 12).join("\n  ") : e));
  }
}
console.log(`${passed}/${T.length - skipped} worker tests passed` + (skipped ? ` (${skipped} skipped)` : ""));
process.exit(passed === T.length ? 0 : 1);

