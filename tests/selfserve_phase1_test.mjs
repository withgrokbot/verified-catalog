// Phase 1 self-serve: POST /v1/keys (+ email verification), POST /v1/credits/topup (x402 $1 = 100 checks, replay-safe),
// prepaid debit on the spot check, POST /v1/checks/batch (cached only), and the self-serve offer on the spot-check 402.
// Local only: in-memory SQLite with every migration; DNS, targets and the facilitator are stubbed. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { QuotaCounter, probeKeyHash } from "../worker/src/lib.js";
import { sqliteD1 } from "./helpers/sqlite_d1.mjs";

const PAY_TO = "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const API = "https://api.402xagent.com";
const SPOT = "/v1/products/endpoint-spot-check";

let targetFetches = 0, settles = 0;
const settled = new Set();
globalThis.fetch = async (url, init = {}) => {
  const u = String(url && url.url ? url.url : url);
  if (u.startsWith("https://cloudflare-dns.com/dns-query")) {
    const type = new URL(u).searchParams.get("type") || "A";
    return Response.json({ Answer: type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [] });
  }
  if (/^https:\/\/t\d*\.target\.fixture\//.test(u) || u.startsWith("https://spot.target.fixture/")) {
    targetFetches++;
    const challenge = { x402Version: 2, error: "Payment required", accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300 }] };
    return new Response(JSON.stringify({ accepts: challenge.accepts }), { status: 402, headers: { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") } });
  }
  if (u.includes("facilitator")) {
    const b = JSON.parse(init.body || "{}");
    if (b.jsonrpc) return Response.json({ jsonrpc: "2.0", id: 1, result: null });
    const n = b.paymentPayload.payload.authorization.nonce;
    if (u.endsWith("/verify")) return Response.json(settled.has(n) ? { isValid: false, invalidReason: "nonce_already_used" } : { isValid: true, payer: "0xb1" });
    if (settled.has(n)) return Response.json({ success: false, errorReason: "nonce_already_used" });
    settled.add(n); settles++;
    return Response.json({ success: true, transaction: "0x" + "cd".repeat(32), network: "eip155:8453", payer: "0xb1" });
  }
  return new Response("not found", { status: 404 });
};

function quotaNs() {
  const objects = new Map();
  return { idFromName(n) { return n; }, get(id) {
    if (!objects.has(id)) { const store = new Map(); const state = { storage: { get: async (k) => store.get(k), put: async (k, v) => void store.set(k, structuredClone(v)) } }; objects.set(id, new QuotaCounter(state, {})); }
    const obj = objects.get(id); return { fetch: (u) => obj.fetch(new Request(u)) };
  } };
}
function mkEnv(extra = {}) {
  const sent = [];
  const env = { CLIENT_SALT: "test-salt", HOSTED_KEY_PEPPER: "pepper-test", SELF_CLIENTS: "withgrokbot", PAY_TO, QUOTA: quotaNs(), MULTIPROBE_GAP_MS: "0",
    SPOT_FREE_PER_DAY: "2", SPOT_FREE_PER_IP_DAY: "50", LOOKUPS: { writeDataPoint() {} }, RECEIPTS_DB: sqliteD1(), SELF_SERVE: "1",
    RENDER_EMAIL_FROM: "keys@402xagent.com", RENDER_EMAIL: { send: async (m) => { sent.push(m); } }, FACILITATOR_URL: "https://facilitator.payai.network", ...extra };
  env._sent = sent;
  return env;
}
const ctx = { waitUntil() {} };
const call = (env, path, init = {}) => worker.fetch(new Request(API + path, init), env, ctx);
const post = (env, path, body, headers = {}) => call(env, path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100." + (Math.floor(Math.random() * 200) + 1), ...headers }, body: JSON.stringify(body) });
const tokenFrom = (m) => new URL(/https?:\/\/\S+/.exec(m.text)[0]).searchParams.get("token");

async function issueKey(env, email = "dev@example.com") {
  const r = await post(env, "/v1/keys", { email });
  assert.equal(r.status, 202, await r.clone().text());
  const token = tokenFrom(env._sent[env._sent.length - 1]);
  const v = await post(env, "/v1/keys/verify", { token }, { accept: "application/json" });
  assert.equal(v.status, 201, await v.clone().text());
  return (await v.json()).api_key;
}
const pay = (amount, nonce, resource) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount, asset: USDC, payTo: PAY_TO },
  payload: { signature: "0xsig" + nonce, authorization: { from: "0x00000000000000000000000000000000000000b1", to: PAY_TO, value: amount, nonce: "0x" + nonce.padStart(64, "0"), validBefore: "9999999999" } } })).toString("base64");
const credits = (env, key) => { const id = key.split("_")[2]; return env.RECEIPTS_DB.raw.prepare("SELECT credits FROM selfserve_keys WHERE id = ?").get(id).credits; };

test("flag off: new routes 404 and the spot-check 402 is unchanged (no self_serve field)", async () => {
  const env = mkEnv({ SELF_SERVE: undefined, SPOT_FREE_PER_DAY: "0" });
  for (const p of ["/v1/keys", "/v1/keys/verify", "/v1/credits/topup", "/v1/checks/batch"]) assert.equal((await call(env, p, { method: "POST", body: "{}" })).status, 404, p);
  const r = await call(env, SPOT + "?url=https://spot.target.fixture/api&client=offflag");
  assert.equal(r.status, 402);
  assert.equal("self_serve" in (await r.json()), false);
});

test("POST /v1/keys: email verification, key shown once, stored hashed, token single-use, bad/disposable emails refused", async () => {
  const env = mkEnv();
  assert.equal((await post(env, "/v1/keys", { email: "nope" })).status, 400);
  assert.equal((await post(env, "/v1/keys", { email: "a@mailinator.com" })).status, 400);
  const r = await post(env, "/v1/keys", { email: "Dev@Example.com" });
  assert.equal(r.status, 202);
  assert.equal((await r.json()).status, "check_your_email");
  assert.equal(env._sent.length, 1);
  assert.equal(env.RECEIPTS_DB.raw.prepare("SELECT COUNT(*) n FROM selfserve_keys").get().n, 0, "no key before verification");
  const token = tokenFrom(env._sent[0]);
  const g = await call(env, "/v1/keys/verify?token=" + token);
  assert.equal(g.status, 200, "GET shows the confirm button");
  assert.equal(env.RECEIPTS_DB.raw.prepare("SELECT COUNT(*) n FROM selfserve_keys").get().n, 0, "GET (mail scanner prefetch) does not redeem");
  const v = await post(env, "/v1/keys/verify", { token }, { accept: "application/json" });
  assert.equal(v.status, 201);
  const j = await v.json();
  assert.match(j.api_key, /^402x_live_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  assert.equal(j.credits, 0);
  const row = env.RECEIPTS_DB.raw.prepare("SELECT * FROM selfserve_keys").get();
  assert.ok(!JSON.stringify(row).includes(j.api_key.slice("402x_live_".length + 9)), "raw secret not stored");
  assert.ok(!JSON.stringify(row).includes("example.com"), "raw email not stored");
  const again = await post(env, "/v1/keys/verify", { token }, { accept: "application/json" });
  assert.equal(again.status, 400, "token is single-use");
  const dup = await post(env, "/v1/keys", { email: "dev@example.com" });
  assert.equal(dup.status, 202, "same answer when a key exists (no account probing)");
  assert.equal(env._sent.length, 1, "no second email for an address that already has a key");
});

test("POST /v1/keys: per-network signup rate limit and 503 when email is not configured", async () => {
  const env = mkEnv();
  const ip = { "cf-connecting-ip": "203.0.113.9" };
  for (let i = 0; i < 3; i++) assert.equal((await post(env, "/v1/keys", { email: "u" + i + "@example.com" }, ip)).status, 202);
  assert.equal((await post(env, "/v1/keys", { email: "u9@example.com" }, ip)).status, 429);
  const noMail = mkEnv({ RENDER_EMAIL: undefined });
  assert.equal((await post(noMail, "/v1/keys", { email: "x@example.com" })).status, 503);
});

test("existing /v1/render/keys and hosted integrator keys keep working unchanged", async () => {
  const env = mkEnv({ RENDER: "1" });
  const r = await post(env, "/v1/render/keys", { email: "render@example.com" });
  assert.equal(r.status, 202);
  const bad = await call(env, SPOT + "?url=https://spot.target.fixture/api", { headers: { "x-402xagent-key": "402x_live_deadbeef_" + "a".repeat(43) } });
  assert.equal(bad.status, 401, "unknown 402x key still refused by the hosted path");
});

test("top-up: 402 quote without payment, $1 credits 100, replay never double-credits, wrong amount rejected, key required", async () => {
  const env = mkEnv();
  const key = await issueKey(env);
  const auth = { authorization: "Bearer " + key };
  assert.equal((await call(env, "/v1/credits/topup", { method: "POST" })).status, 401);
  const q = await call(env, "/v1/credits/topup", { method: "POST", headers: auth });
  assert.equal(q.status, 402);
  const qb = await q.json();
  assert.equal(qb.accepts[0].amount, "1000000");
  assert.ok(q.headers.get("payment-required"));
  const wrong = await call(env, "/v1/credits/topup", { method: "POST", headers: { ...auth, "payment-signature": pay("20000", "a1") } });
  assert.equal(wrong.status, 402);
  assert.equal(credits(env, key), 0);
  const h = { ...auth, "payment-signature": pay("1000000", "b2") };
  const s0 = settles;
  const ok = await call(env, "/v1/credits/topup", { method: "POST", headers: h });
  assert.equal(ok.status, 200, await ok.clone().text());
  const ob = await ok.json();
  assert.equal(ob.credited, true); assert.equal(ob.credits_added, 100); assert.equal(ob.credits_remaining, 100);
  for (let i = 0; i < 3; i++) {
    const rp = await call(env, "/v1/credits/topup", { method: "POST", headers: h });
    const rb = await rp.json();
    assert.ok(rp.status === 200 || rp.status === 409, "replay status " + rp.status);
    if (rp.status === 200) { assert.equal(rb.credited, false); assert.equal(rb.credits_remaining, 100); }
  }
  assert.equal(credits(env, key), 100, "replayed payment credited nothing twice");
  assert.equal(settles - s0, 1, "settled once");
  // same payment presented with a different key: refused, nothing credited
  const key2 = await issueKey(env, "other@example.com");
  const other = await call(env, "/v1/credits/topup", { method: "POST", headers: { authorization: "Bearer " + key2, "payment-signature": pay("1000000", "b2") } });
  assert.notEqual(other.status, 200);
  assert.equal(credits(env, key2), 0);
  const bal = await call(env, "/v1/credits", { headers: auth });
  assert.equal((await bal.json()).credits_remaining, 100);
});

async function topUp(env, key, nonce) {
  const r = await call(env, "/v1/credits/topup", { method: "POST", headers: { authorization: "Bearer " + key, "payment-signature": pay("1000000", nonce) } });
  assert.equal(r.status, 200, await r.clone().text());
}

test("spot check with a prepaid key debits exactly 1 credit per check; at 0 credits falls back to free quota then 402", async () => {
  const env = mkEnv();
  const key = await issueKey(env);
  await topUp(env, key, "c3");
  const auth = { "x-402xagent-key": key };
  for (let i = 1; i <= 3; i++) {
    const r = await call(env, SPOT + "?url=https://spot.target.fixture/api", { headers: auth });
    assert.equal(r.status, 200, await r.clone().text());
    const b = await r.json();
    assert.equal(b.access.tier, "prepaid");
    assert.equal(b.access.credits_remaining, 100 - i);
  }
  assert.equal(credits(env, key), 97);
  env.RECEIPTS_DB.raw.prepare("UPDATE selfserve_keys SET credits = 0").run();
  const f = await call(env, SPOT + "?url=https://spot.target.fixture/api&client=prepaidzero", { headers: auth });
  assert.equal(f.status, 200);
  assert.equal((await f.json()).access.tier, "free", "no credits: normal free allowance");
  await call(env, SPOT + "?url=https://spot.target.fixture/api&client=prepaidzero", { headers: auth });
  const d = await call(env, SPOT + "?url=https://spot.target.fixture/api&client=prepaidzero", { headers: auth });
  assert.equal(d.status, 402);
  assert.equal(credits(env, key), 0, "never negative");
  const badKey = await call(env, SPOT + "?url=https://spot.target.fixture/api", { headers: { "x-402xagent-key": key.slice(0, -1) + (key.endsWith("a") ? "b" : "a") } });
  assert.equal(badKey.status, 401);
});

test("batch: up to 20 URLs, cached receipts only (no live probe), 1 credit per stored result, validation", async () => {
  const env = mkEnv();
  const key = await issueKey(env);
  await topUp(env, key, "d4");
  const auth = { authorization: "Bearer " + key };
  // seed stored results with live single checks (prepaid)
  for (let i = 1; i <= 3; i++) assert.equal((await call(env, SPOT + "?url=https://t" + i + ".target.fixture/api", { headers: auth })).status, 200);
  assert.equal(credits(env, key), 97);
  const urls = [1, 2, 3].map((i) => "https://t" + i + ".target.fixture/api").concat(["https://t9.target.fixture/never-checked"]);
  const before = targetFetches;
  const r = await post(env, "/v1/checks/batch", { urls }, auth);
  assert.equal(r.status, 200, await r.clone().text());
  const b = await r.json();
  assert.equal(targetFetches, before, "batch fired no live probe");
  assert.equal(b.live_probes, 0);
  assert.deepEqual(b.results.map((x) => x.status), ["ok", "ok", "ok", "no_cached_result"]);
  assert.ok(b.results[0].receipt_id && b.results[0].verdict);
  assert.equal(b.results[3].charged, false);
  assert.equal(b.access.credits_debited, 3);
  assert.equal(b.access.credits_remaining, 94);
  assert.equal((await post(env, "/v1/checks/batch", { urls: [] }, auth)).status, 400);
  assert.equal((await post(env, "/v1/checks/batch", { urls: Array.from({ length: 21 }, (_, i) => "https://t" + i + ".target.fixture/api") }, auth)).status, 400);
  assert.equal((await post(env, "/v1/checks/batch", {}, auth)).status, 400);
  const ssrf = await post(env, "/v1/checks/batch", { urls: ["http://127.0.0.1/x", "https://t1.target.fixture/api"] }, auth);
  const sb = await ssrf.json();
  assert.equal(sb.results[0].status, "invalid");
  assert.equal(credits(env, key), 93);
  // not enough credits: 402, nothing debited
  env.RECEIPTS_DB.raw.prepare("UPDATE selfserve_keys SET credits = 2").run();
  const ne = await post(env, "/v1/checks/batch", { urls }, auth);
  assert.equal(ne.status, 402);
  assert.equal(credits(env, key), 2);
  assert.equal((await post(env, "/v1/checks/batch", { urls }, { authorization: "Bearer 402x_live_deadbeef_" + "a".repeat(43) })).status, 401);
});

test("batch without a key uses the free daily allowance (shared with the single check)", async () => {
  const env = mkEnv({ SPOT_FREE_PER_DAY: "5" });
  const key = await issueKey(env);
  await topUp(env, key, "e5");
  for (let i = 1; i <= 2; i++) await call(env, SPOT + "?url=https://t" + i + ".target.fixture/api", { headers: { authorization: "Bearer " + key } });
  const ip = { "cf-connecting-ip": "192.0.2.77" };
  const before = targetFetches;
  const r = await post(env, "/v1/checks/batch", { urls: ["https://t1.target.fixture/api", "https://t2.target.fixture/api"] }, ip);
  assert.equal(r.status, 200, await r.clone().text());
  const b = await r.json();
  assert.equal(b.access.tier, "free");
  assert.equal(b.access.free_remaining_today, 3);
  const r2 = await post(env, "/v1/checks/batch", { urls: ["https://t1.target.fixture/api", "https://t2.target.fixture/api", "https://t1.target.fixture/api", "https://t2.target.fixture/api"] }, ip);
  assert.equal(r2.status, 402);
  assert.equal(targetFetches, before);
});

test("spot-check 402 advertises self-serve key + $1/100 prepaid pack and keeps x402 fields", async () => {
  const env = mkEnv({ SPOT_FREE_PER_DAY: "0" });
  const r = await call(env, SPOT + "?url=https://spot.target.fixture/api&client=ad402");
  assert.equal(r.status, 402);
  const t = await r.text();
  const b = JSON.parse(t);
  assert.equal(b.x402Version, 2);
  assert.equal(b.accepts[0].amount, "20000");
  for (const k of ["x402Version", "error", "resource", "accepts", "price_usd", "how_to_pay"]) assert.ok(k in b, k);
  assert.match(b.self_serve, /key: POST \/v1\/keys/);
  assert.match(b.self_serve, /prepaid: \$1 = 100 checks \(\$0\.01\)/);
  const h = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString());
  assert.deepEqual(h.self_serve, b.self_serve);
  const off = mkEnv({ SPOT_FREE_PER_DAY: "0", SELF_SERVE: undefined });
  const base = (await (await call(off, SPOT + "?url=https://spot.target.fixture/api&client=ad402")).text()).length;
  assert.ok(t.length - base < 200, "offer adds " + (t.length - base) + " bytes");
  const disc = await call(env, SPOT);
  assert.match((await disc.json()).self_serve, /\/v1\/keys/);
});

test("batch max_age_s: stale stored results are status stale, not charged; fresh ones are charged", async () => {
  const env = mkEnv();
  const key = await issueKey(env);
  await topUp(env, key, "f6");
  const auth = { authorization: "Bearer " + key };
  for (let i = 1; i <= 2; i++) assert.equal((await call(env, SPOT + "?url=https://t" + i + ".target.fixture/api", { headers: auth })).status, 200);
  // age t2's stored receipt by 2 hours (local D1 only)
  const old = new Date(Date.now() - 7200 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  env.RECEIPTS_DB.raw.prepare("UPDATE spot_receipts SET probed_at = ?, created_at = ? WHERE norm_key = ?").run(old, old, await probeKeyHash("https://t2.target.fixture/api", "GET"));
  const bal0 = credits(env, key);
  const before = targetFetches;
  const r = await post(env, "/v1/checks/batch", { urls: ["https://t1.target.fixture/api", "https://t2.target.fixture/api"], max_age_s: 3600 }, auth);
  assert.equal(r.status, 200, await r.clone().text());
  const b = await r.json();
  assert.equal(targetFetches, before, "no live probe");
  assert.equal(b.results[0].status, "ok"); assert.equal(b.results[0].charged, true);
  const st = b.results[1];
  assert.equal(st.status, "stale"); assert.equal(st.charged, false);
  assert.ok(st.age_s >= 7100 && st.age_s <= 7300, "age_s " + st.age_s);
  assert.equal(st.live_check, "https://api.402xagent.com/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://t2.target.fixture/api"));
  assert.equal(b.access.credits_debited, 1, "stale entry not debited");
  assert.equal(credits(env, key), bal0 - 1);
  // all stale: nothing debited, balance untouched
  const bal1 = credits(env, key);
  const r2 = await post(env, "/v1/checks/batch", { urls: ["https://t2.target.fixture/api"], max_age_s: 60 }, auth);
  const b2 = await r2.json();
  assert.equal(b2.results[0].status, "stale");
  assert.equal(credits(env, key), bal1, "balance untouched");
  // without max_age_s the old result is still served and charged (existing behaviour)
  const r3 = await post(env, "/v1/checks/batch", { urls: ["https://t2.target.fixture/api"] }, auth);
  const b3 = await r3.json();
  assert.equal(b3.results[0].status, "ok"); assert.equal(b3.results[0].charged, true);
  assert.equal(credits(env, key), bal1 - 1);
  // free-allowance batch: stale entries use no free slot
  const ip = { "cf-connecting-ip": "192.0.2.99" };
  const f = await post(env, "/v1/checks/batch", { urls: ["https://t1.target.fixture/api", "https://t2.target.fixture/api"], max_age_s: 3600 }, ip);
  const fb = await f.json();
  assert.equal(f.status, 200, JSON.stringify(fb));
  assert.equal(fb.results[1].status, "stale");
  assert.equal(fb.access.free_used_for_batch, 1);
});

test("batch max_age_s: invalid values are HTTP 400", async () => {
  const env = mkEnv();
  for (const v of [0, -5, "abc", 1.5, "60", true]) {
    const r = await post(env, "/v1/checks/batch", { urls: ["https://t1.target.fixture/api"], max_age_s: v });
    assert.equal(r.status, 400, "max_age_s=" + JSON.stringify(v));
    assert.equal((await r.json()).code, "bad_max_age_s");
  }
});
