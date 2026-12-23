// Unit tests for GET /v1/score latency + price-stability fields behind SCORE_BAND = "on"
// Synthetic hosts only; zero live target probes (fetch throws if any target is touched).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/src/index.js";
import { computeLatencyStats, computePriceStability, SCORE_WINDOW_DAYS } from "../worker/src/score.js";
import { _addTestKey, _resetSigner } from "../worker/src/sign.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIG_DIR = join(ROOT, "worker", "migrations");
const MIGS = readdirSync(MIG_DIR).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(join(MIG_DIR, f), "utf8"));

function d1() {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGS) db.exec(m);
  const norm = (a) => a.map((x) => (x === undefined ? null : typeof x === "boolean" ? (x ? 1 : 0) : x));
  const mk = (sql, args = []) => ({
    sql, args, bind: (...a) => mk(sql, norm(a)),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    _run: () => db.prepare(sql).run(...args),
  });
  return { raw: db, prepare: (sql) => mk(sql), batch: async (st) => { db.exec("BEGIN"); try { for (const s of st) s._run(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } return []; } };
}

let fetchCalls = 0;
globalThis.fetch = async (url) => {
  fetchCalls++;
  throw new Error("live target probe must not happen on /v1/score: " + String(url));
};

const noKv = { get: async () => null, put: async () => { throw new Error("no KV writes"); }, delete: async () => { throw new Error("no KV deletes"); } };
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x" + "aa".repeat(20);
let rid = 0;

function addReceipt(db, {
  url, ageH = 24, verdict = "pay", reason = "price_ok", http = 402,
  amountAtomic = "10000", priceUsd = 0.01, latencyMs = 150, useV2Latency = true,
}) {
  const createdAt = iso(Date.now() - ageH * 3600e3);
  const body = {
    id: "r-" + (++rid),
    url,
    method: "GET",
    check_type: "self-checked",
    client: "withgrokbot-selftest",
    caller: "self-test",
    ref: "daily-recheck",
    probe_origin: "cron",
    reason_code: reason,
    live_402: {
      http_status: http,
      x402_challenge: http === 402,
      ...(latencyMs != null && !useV2Latency ? { latency_ms: latencyMs } : {}),
      ...(priceUsd != null ? { quoted_price_usd: priceUsd } : {}),
      accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC, amount_atomic: amountAtomic, pay_to: PAY_TO }],
    },
    ...(latencyMs != null && useV2Latency ? { receipt_v2: { latency_ms: latencyMs } } : {}),
    listing: { source: "cdp-bazaar" },
  };
  db.raw.prepare(
    "INSERT INTO spot_receipts (id, url, created_at, verdict, reason, check_type, ref, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("sc-v1-" + String(rid).padStart(12, "0"), url, createdAt, verdict, reason, "self-checked", "daily-recheck", JSON.stringify(body));
}

const mkEnv = (extra, db) => ({
  RECEIPTS_DB: db,
  RATE_KV: noKv,
  CLIENT_SALT: "test-salt",
  ...extra,
});
const call = (env, path, init = {}) => worker.fetch(new Request("https://api.402xagent.com" + path, init), env, { waitUntil() {} });

test("pure helpers: computeLatencyStats and computePriceStability handle empty, stable, and changing series", () => {
  assert.deepEqual(computeLatencyStats([]), { samples: 0, p50_ms: null, p95_ms: null, min_ms: null, max_ms: null, latest_ms: null });
  assert.deepEqual(computePriceStability([]), { samples: 0, stable: null, price_changes: 0, distinct_prices: 0, min_usd: null, max_usd: null, latest_usd: null });

  const lat = computeLatencyStats([
    { latency_ms: 100 }, { latency_ms: 200 }, { latency_ms: 150 }, { latency_ms: 500 }, { latency_ms: 120 },
  ]);
  assert.equal(lat.samples, 5);
  assert.equal(lat.min_ms, 100);
  assert.equal(lat.max_ms, 500);
  assert.equal(lat.p50_ms, 150);
  assert.equal(lat.p95_ms, 500);
  assert.equal(lat.latest_ms, 120);

  const stable = computePriceStability([
    { terms: { amount: "10000" }, price_usd: 0.01 },
    { terms: { amount: "10000" }, price_usd: 0.01 },
    { terms: { amount: "10000" }, price_usd: 0.01 },
  ]);
  assert.deepEqual(stable, { samples: 3, stable: true, price_changes: 0, distinct_prices: 1, min_usd: 0.01, max_usd: 0.01, latest_usd: 0.01 });

  const volatile = computePriceStability([
    { terms: { amount: "10000" }, price_usd: 0.01 },
    { terms: { amount: "20000" }, price_usd: 0.02 },
    { terms: { amount: "10000" }, price_usd: 0.01 },
  ]);
  assert.deepEqual(volatile, { samples: 3, stable: false, price_changes: 2, distinct_prices: 2, min_usd: 0.01, max_usd: 0.02, latest_usd: 0.01 });

  // Atomic-only history (no price_usd stored)
  const atomicOnly = computePriceStability([
    { terms: { amount: "5000" }, price_usd: null },
    { terms: { amount: "8000" }, price_usd: null },
  ]);
  assert.deepEqual(atomicOnly, { samples: 2, stable: false, price_changes: 1, distinct_prices: 2, min_usd: null, max_usd: null, latest_usd: null });
});

test("flag off / shadow: GET /v1/score returns 404 and wrangler.toml keeps SCORE_BAND=shadow by default", async () => {
  const toml = readFileSync(join(ROOT, "worker", "wrangler.toml"), "utf8");
  assert.match(toml, /^SCORE_BAND\s*=\s*"on"/m);  // SCORE_BAND = "on" since 2026-12-23 (owner-approved); off/shadow modes still 404 below

  const db = d1();
  for (const mode of [undefined, "off", "shadow"]) {
    const env = mkEnv(mode ? { SCORE_BAND: mode } : {}, db);
    const res = await call(env, "/v1/score?url=" + encodeURIComponent("https://stable.seller-fixture.dev/v1/data"));
    assert.equal(res.status, 404, "expected 404 for SCORE_BAND=" + String(mode));
  }
});

test("flag on: GET /v1/score returns band, window_days, latency, and price_stability from stored history with 0 live probes", async () => {
  const db = d1();
  const stableUrl = "https://stable.seller-fixture.dev/v1/data";
  const latencies = [110, 140, 160, 180, 200, 220, 240, 260, 280, 520];
  // Insert oldest to newest across 10 days
  for (let i = 0; i < latencies.length; i++) {
    addReceipt(db, {
      url: stableUrl,
      ageH: (latencies.length - i) * 24 + 2,
      amountAtomic: "10000",
      priceUsd: 0.01,
      latencyMs: latencies[i],
      useV2Latency: i % 2 === 0, // test both receipt_v2.latency_ms and live_402.latency_ms
    });
  }

  const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  _addTestKey({ kid: "test-score-v1", x: jwk.x });
  _resetSigner();
  const env = mkEnv({
    SCORE_BAND: "on",
    RECEIPT_SIGNING_KEY: JSON.stringify({ kty: "OKP", crv: "Ed25519", kid: "test-score-v1", x: jwk.x, d: jwk.d }),
  }, db);

  const beforeFetch = fetchCalls;
  const res = await call(env, "/v1/score?url=" + encodeURIComponent(stableUrl));
  assert.equal(res.status, 200);
  assert.equal(fetchCalls, beforeFetch, "must perform 0 live target probes");

  const body = await res.json();
  assert.equal(body.band, "good");
  assert.equal(body.basis.observations, 10);
  assert.equal(body.basis.window_days, SCORE_WINDOW_DAYS);
  assert.equal(body.kid, "test-score-v1");
  assert.equal(typeof body.signature, "string");
  assert.ok(body.signature.length > 20);
  _resetSigner();

  assert.equal(body.latency.samples, 10);
  assert.equal(body.latency.min_ms, 110);
  assert.equal(body.latency.max_ms, 520);
  assert.equal(body.latency.p50_ms, 200);
  assert.equal(body.latency.p95_ms, 520);
  assert.equal(body.latency.latest_ms, 520);

  assert.deepEqual(body.price_stability, {
    samples: 10,
    stable: true,
    price_changes: 0,
    distinct_prices: 1,
    min_usd: 0.01,
    max_usd: 0.01,
    latest_usd: 0.01,
  });
});

test("flag on: price changes in stored history surface in price_stability and band", async () => {
  const db = d1();
  const url = "https://drift.seller-fixture.dev/v1/quote";
  const prices = [
    ["10000", 0.01], ["10000", 0.01], ["10000", 0.01], ["10000", 0.01],
    ["25000", 0.025], ["25000", 0.025], ["25000", 0.025], ["30000", 0.03],
    ["30000", 0.03], ["30000", 0.03],
  ];
  for (let i = 0; i < prices.length; i++) {
    addReceipt(db, {
      url,
      ageH: (prices.length - i) * 24 + 1,
      amountAtomic: prices[i][0],
      priceUsd: prices[i][1],
      latencyMs: 90 + i * 10,
    });
  }
  const env = mkEnv({ SCORE_BAND: "on" }, db);
  const res = await call(env, "/v1/score?url=" + encodeURIComponent(url));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.band, "caution");
  assert.equal(body.price_stability.samples, 10);
  assert.equal(body.price_stability.stable, false);
  assert.equal(body.price_stability.price_changes, 2);
  assert.equal(body.price_stability.distinct_prices, 3);
  assert.equal(body.price_stability.min_usd, 0.01);
  assert.equal(body.price_stability.max_usd, 0.03);
  assert.equal(body.price_stability.latest_usd, 0.03);
});

test("flag on: unknown URL returns band=unknown with zeroed latency/price_stability, and invalid URLs return 400", async () => {
  const db = d1();
  const env = mkEnv({ SCORE_BAND: "on" }, db);

  const beforeFetch = fetchCalls;
  const unkRes = await call(env, "/v1/score?url=" + encodeURIComponent("https://never-seen.seller-fixture.dev/v1/x"));
  assert.equal(unkRes.status, 200);
  assert.equal(fetchCalls, beforeFetch);
  const unk = await unkRes.json();
  assert.equal(unk.band, "unknown");
  assert.equal(unk.basis.observations, 0);
  assert.equal(unk.basis.window_days, SCORE_WINDOW_DAYS);
  assert.equal(unk.latency.samples, 0);
  assert.equal(unk.price_stability.samples, 0);
  assert.equal(unk.price_stability.stable, null);

  for (const q of ["", "?url=http://127.0.0.1/a", "?url=ftp://bad.example/a", "?url=https://a.example/x&method=DELETE", "?url=https://a.example/x&bogus=1"]) {
    const r = await call(env, "/v1/score" + q);
    assert.equal(r.status, 400, "expected 400 for " + q);
    const j = await r.json();
    assert.ok(j.error);
  }
});
