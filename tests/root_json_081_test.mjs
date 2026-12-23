// 0.81.0: machine-readable root JSON (GET / for non-browser clients) on 402xagent.com and api.402xagent.com:
// version 0.81.0, guard note names x402-spotcheck@1.7.0, self-serve routes + pricing (SELF_SERVE = "1"),
// free /v1/score (SCORE_BAND = on), and Solana only when solanaCfg(env) is active. Local only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { VERSION } from "../worker/src/lib.js";

const SOL_PAY_TO = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"; // synthetic base58 test address
const root = async (env = {}, origin = "https://api.402xagent.com", accept = "application/json") => {
  const r = await worker.fetch(new Request(origin + "/", { headers: { accept, "user-agent": "agent-x/1.0" } }), env, { waitUntil() {} });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") || "", /application\/json/);
  return r.json();
};
const LIVE = { SELF_SERVE: "1", SCORE_BAND: "on" };

test("version is 0.81.0 and the guard note names x402-spotcheck@1.7.0 with its features", async () => {
  assert.equal(VERSION, "0.81.0");
  for (const origin of ["https://api.402xagent.com", "https://402xagent.com"]) {
    for (const accept of ["application/json", "*/*"]) {
      const j = await root(LIVE, origin, accept);
      assert.equal(j.version, "0.81.0", origin + " " + accept);
      assert.match(j.guard.note, /x402-spotcheck@1\.7\.0/);
      for (const s of ["API key headers", "Authorization: Bearer", "x-402xagent-key", "batch checks", "spotCheckBatch", "TTL cache", "createSpotCheckCache", "guardrails", "maxPriceUsd", "expectedPayTo", "expectedAsset", "expectedNetwork"])
        assert.ok(j.guard.note.includes(s), "guard note missing " + s);
      assert.equal(j.guard.repo, "https://github.com/withgrokbot/x402-spotcheck");
    }
  }
});

test("SELF_SERVE = 1: root lists self-serve keys, prepaid credits, batch checks and a pricing summary", async () => {
  const j = await root(LIVE);
  const ss = j.self_serve;
  assert.ok(ss, "self_serve block");
  assert.match(ss.api_keys.signup, /^POST https:\/\/api\.402xagent\.com\/v1\/keys /);
  assert.match(ss.api_keys.verify, /^GET\|POST https:\/\/api\.402xagent\.com\/v1\/keys\/verify /);
  assert.deepEqual(ss.api_keys.send_key_as, ["Authorization: Bearer <key>", "x-402xagent-key: <key>"]);
  assert.match(ss.prepaid_credits.topup, /^GET\|POST https:\/\/api\.402xagent\.com\/v1\/credits\/topup /);
  assert.match(ss.prepaid_credits.topup, /\$1\.00 USDC via x402 = 100 checks/);
  assert.match(ss.prepaid_credits.balance, /^GET https:\/\/api\.402xagent\.com\/v1\/credits /);
  assert.match(ss.batch_checks, /^POST https:\/\/api\.402xagent\.com\/v1\/checks\/batch /);
  assert.match(ss.batch_checks, /1-20 URLs/);
  assert.match(ss.batch_checks, /max_age_s/);
  assert.match(ss.batch_checks, /"stale", charged false/);
  assert.match(j.pricing.self_serve, /POST \/v1\/keys/);
  assert.match(j.pricing.self_serve, /GET\|POST \/v1\/credits\/topup, \$1\.00 USDC = 100 checks/);
  assert.match(j.pricing.self_serve, /GET \/v1\/credits/);
  assert.match(j.pricing.self_serve, /POST \/v1\/checks\/batch, 1-20 URLs, optional max_age_s/);
  // existing pricing fields unchanged
  assert.equal(j.pricing.free_per_day, 5);
  assert.match(j.pricing.then, /\$0\.02 USDC on Base \(eip155:8453\)/);
});

test("SELF_SERVE off (unset, 0, true, yes): no self-serve routes or pricing advertised", async () => {
  for (const v of [undefined, "0", "true", "yes", ""]) {
    const env = { SCORE_BAND: "on", ...(v === undefined ? {} : { SELF_SERVE: v }) };
    const j = await root(env);
    assert.equal(j.self_serve, undefined, "SELF_SERVE=" + v);
    assert.equal(j.pricing.self_serve, undefined, "SELF_SERVE=" + v);
    assert.ok(!JSON.stringify(j).includes("/v1/checks/batch"), "SELF_SERVE=" + v);
    assert.ok(!JSON.stringify(j).includes("/v1/credits"), "SELF_SERVE=" + v);
  }
});

test("SCORE_BAND = on (case-insensitive, as scoreMode): root lists the free GET /v1/score", async () => {
  for (const v of ["on", "ON", "On"]) {
    const j = await root({ SELF_SERVE: "1", SCORE_BAND: v });
    assert.match(j.score, /^GET https:\/\/api\.402xagent\.com\/v1\/score\?url=<endpoint> \(free;/, v);
    assert.match(j.score, /latency and price-stability/);
  }
});

test("SCORE_BAND off/shadow/unset/bogus: /v1/score is not advertised", async () => {
  for (const v of [undefined, "off", "shadow", "SHADOW", "bogus"]) {
    const env = { SELF_SERVE: "1", ...(v === undefined ? {} : { SCORE_BAND: v }) };
    const j = await root(env);
    assert.equal(j.score, undefined, "SCORE_BAND=" + v);
    assert.ok(!JSON.stringify(j).includes("/v1/score"), "SCORE_BAND=" + v);
  }
});

test("Solana is advertised in the root only when solanaCfg(env) is active", async () => {
  const off = [
    {},
    { SOLANA_PAY: "devnet" }, // no pay-to wallet: fail closed
    { SOLANA_PAY: "on", SOLANA_PAY_TO: SOL_PAY_TO },
    { SOLANA_PAY: "devnet", SOLANA_PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674" },
  ];
  for (const extra of off) {
    const j = await root({ ...LIVE, ...extra });
    assert.equal(j.payment_networks, undefined, JSON.stringify(extra));
    assert.ok(!/solana/i.test(JSON.stringify(j)), "no Solana mention: " + JSON.stringify(extra));
  }
  const on = await root({ ...LIVE, SOLANA_PAY: "devnet", SOLANA_PAY_TO: SOL_PAY_TO });
  assert.ok(on.payment_networks, "payment_networks when active");
  assert.match(on.payment_networks.default, /Base/);
  assert.equal(on.payment_networks.also_accepts.length, 1);
  const a = on.payment_networks.also_accepts[0];
  assert.equal(a.label, "Solana Devnet");
  assert.match(a.network, /^solana:/);
  assert.equal(a.pay_to, SOL_PAY_TO);
  assert.deepEqual(a.routes, ["/v1/products/endpoint-spot-check"]);
});

test("all flags off: root keeps its pre-0.81.0 shape apart from version and the guard note", async () => {
  const j = await root({});
  assert.deepEqual(Object.keys(j), ["name", "version", "hosts", "usage", "paid", "products", "mcp", "guard", "skips", "receipts", "tasks", "openapi", "catalog", "pricing", "payment_policy", "privacy"]);
  assert.equal(j.version, "0.81.0");
});
