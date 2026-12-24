// OpenAPI info.description and root JSON (GET /) pricing.then / pricing.metered name the self-serve prepaid
// credits ($0.01/check) next to the 5 free/day and the $0.02 per-call x402 option, only when SELF_SERVE = "1";
// Solana is named in the root pricing only when solanaCfg(env) is active for the spot-check route. Local only.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { pricingDoc, cfg, rootPricing, openapi, OPENAPI_SELFSERVE_LEAD } from "../worker/src/lib.js";

const ctx = { waitUntil() {}, passThroughOnException() {} };
const SOL_PAY_TO = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"; // synthetic base58 test address
const LIVE = { SELF_SERVE: "1", SCORE_BAND: "on" };
const SOL_ON = { SOLANA_PAY: "devnet", SOLANA_PAY_TO: SOL_PAY_TO };
const SOL_MAINNET = { SOLANA_PAY: "mainnet", SOLANA_PAY_TO: SOL_PAY_TO };
const getJson = async (path, env, origin = "https://api.402xagent.com", accept = "application/json") => {
  const r = await worker.fetch(new Request(origin + path, { headers: { accept, "user-agent": "agent-x/1.0" } }), env, ctx);
  assert.equal(r.status, 200, path);
  return r.json();
};
const OFF_VALUES = [undefined, "0", "true", "yes", ""];

test("openapi info.description opens with self-serve keys, $1.00 = 100 prepaid checks and batch checks when SELF_SERVE = 1", async () => {
  for (const origin of ["https://api.402xagent.com", "https://402xagent.com"]) {
    const d = await getJson("/openapi.json", LIVE, origin);
    const desc = d.info.description;
    assert.ok(desc.startsWith(OPENAPI_SELFSERVE_LEAD), origin);
    const lead = desc.slice(0, OPENAPI_SELFSERVE_LEAD.length);
    for (const s of ["POST /v1/keys", "GET|POST /v1/credits/topup", "$1.00 USDC = 100 checks", "$0.01/check", "POST /v1/checks/batch", "1-20 URLs", "5 free checks per client per UTC day", "$0.02 USDC per-call x402"])
      assert.ok(lead.includes(s), "lead missing " + s);
    // the existing free-first guidance follows unchanged
    assert.ok(desc.slice(lead.length).startsWith("Start free: GET "), origin);
    assert.ok(d.paths["/v1/keys"] && d.paths["/v1/checks/batch"], "self-serve paths listed");
  }
});

test("openapi info.description is unchanged (no self-serve lead) when SELF_SERVE is off", async () => {
  const ref = (await getJson("/openapi.json", { SCORE_BAND: "on" })).info.description;
  assert.ok(ref.startsWith("Start free: GET "));
  assert.ok(!ref.includes("Self-serve prepaid checks"));
  for (const v of OFF_VALUES) {
    const env = { SCORE_BAND: "on", ...(v === undefined ? {} : { SELF_SERVE: v }) };
    const d = await getJson("/openapi.json", env);
    assert.equal(d.info.description, ref, "SELF_SERVE=" + v);
    assert.ok(!d.info.description.includes("/v1/credits"), "SELF_SERVE=" + v);
  }
  assert.equal(openapi("https://api.402xagent.com", {}).info.description, openapi("https://api.402xagent.com").info.description);
});

test("openapi info.description does not depend on Solana (no Solana wording added by the lead)", async () => {
  for (const ss of [{}, { SELF_SERVE: "1" }]) {
    const a = (await getJson("/openapi.json", { SCORE_BAND: "on", ...ss })).info.description;
    const b = (await getJson("/openapi.json", { SCORE_BAND: "on", ...ss, ...SOL_ON })).info.description;
    assert.equal(a, b);
  }
});

test("root pricing.then and pricing.metered name prepaid $0.01/check and per-call $0.02 x402 when SELF_SERVE = 1 (Solana off)", async () => {
  for (const origin of ["https://api.402xagent.com", "https://402xagent.com"]) {
    for (const accept of ["application/json", "*/*"]) {
      const j = await getJson("/", LIVE, origin, accept);
      const base = pricingDoc(cfg(LIVE));
      assert.ok(j.pricing.then.startsWith("After the free quota, either self-serve prepaid credits at $0.01/check (POST /v1/keys"));
      assert.ok(j.pricing.then.includes("GET|POST /v1/credits/topup, $1.00 USDC = 100 checks"));
      assert.ok(j.pricing.then.includes("per-call x402 paywall: " + base.then), "legacy then text kept");
      assert.match(j.pricing.then, /\$0\.02 USDC on Base \(eip155:8453\)/);
      assert.ok(j.pricing.metered.includes("then either $0.02 USDC a check via x402 on Base, or self-serve prepaid credits at $0.01/check (POST /v1/keys"));
      assert.equal(j.pricing.metered, base.metered.replace("then $0.02 USDC a check.", "then either $0.02 USDC a check via x402 on Base, or self-serve prepaid credits at $0.01/check (POST /v1/keys for a free email-verified API key, then GET|POST /v1/credits/topup, $1.00 USDC = 100 checks)."));
      assert.ok(!/solana/i.test(JSON.stringify(j.pricing)), "no Solana when inactive");
      assert.equal(j.pricing.free_per_day, 5);
      assert.ok(j.pricing.self_serve, "pricing.self_serve kept");
    }
  }
});

test("root pricing names Solana for the $0.02 x402 option only when solanaCfg(env) is active", async () => {
  const dev = await getJson("/", { ...LIVE, ...SOL_ON });
  assert.ok(dev.payment_networks, "solana active");
  assert.match(dev.pricing.then, /\$0\.02 USDC on Base \(eip155:8453\) or Solana Devnet, scheme exact/);
  assert.ok(dev.pricing.metered.includes("then either $0.02 USDC a check via x402 on Base or Solana Devnet, or self-serve prepaid credits at $0.01/check"));
  const main = await getJson("/", { ...LIVE, ...SOL_MAINNET });
  assert.match(main.pricing.then, /\$0\.02 USDC on Base \(eip155:8453\) or Solana, scheme exact/);
  assert.ok(main.pricing.metered.includes("via x402 on Base or Solana, or self-serve prepaid credits"));
  // Solana on, but not offered on the spot-check route: not named
  const other = await getJson("/", { ...LIVE, ...SOL_ON, SOLANA_PAY_ROUTES: "/v1/lookup" });
  assert.ok(!/solana/i.test(JSON.stringify(other.pricing)), "Solana not on the spot-check route");
  // incomplete Solana config fails closed: no Solana mention
  for (const extra of [{ SOLANA_PAY: "devnet" }, { SOLANA_PAY: "on", SOLANA_PAY_TO: SOL_PAY_TO }, { SOLANA_PAY: "devnet", SOLANA_PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674" }]) {
    const j = await getJson("/", { ...LIVE, ...extra });
    assert.ok(!/solana/i.test(JSON.stringify(j)), JSON.stringify(extra));
  }
});

test("root pricing is the legacy pricingDoc when SELF_SERVE is off, with or without Solana", async () => {
  for (const v of OFF_VALUES) {
    for (const sol of [{}, SOL_ON, SOL_MAINNET]) {
      const env = { SCORE_BAND: "on", ...(v === undefined ? {} : { SELF_SERVE: v }), ...sol };
      const j = await getJson("/", env);
      assert.deepEqual(j.pricing, pricingDoc(cfg(env)), "SELF_SERVE=" + v + " " + JSON.stringify(sol));
      assert.deepEqual(rootPricing(env), pricingDoc(cfg(env)));
      assert.ok(!JSON.stringify(j.pricing).includes("/v1/credits"));
    }
  }
});
