// Docs for the live self-serve routes, /v1/score stats and x402-spotcheck 1.7.0: OpenAPI lists the Phase 1 paths
// (only when SELF_SERVE = "1"), /v1/score documents latency + price_stability, and the homepage, /docs, /pricing and
// llms.txt carry the self-serve section (only when SELF_SERVE = "1"). Local only, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";

const ctx = { waitUntil() {}, passThroughOnException() {} };
const get = async (path, env, accept) => { const r = await worker.fetch(new Request("https://402xagent.com" + path, accept ? { headers: { accept } } : {}), env, ctx); return { status: r.status, text: await r.text() }; };
const ON = { SELF_SERVE: "1", SCORE_BAND: "on" };
const PHASE1 = ["/v1/keys", "/v1/keys/verify", "/v1/credits/topup", "/v1/credits", "/v1/checks/batch"];

test("openapi.json lists the Phase 1 self-serve paths with methods, key security and responses", async () => {
  const r = await get("/openapi.json", ON);
  assert.equal(r.status, 200);
  const d = JSON.parse(r.text);
  assert.equal(d.openapi, "3.1.0");
  for (const p of PHASE1) assert.ok(d.paths[p], "missing " + p);
  assert.ok(d.paths["/v1/keys"].post);
  assert.ok(d.paths["/v1/keys/verify"].get && d.paths["/v1/keys/verify"].post);
  assert.ok(d.paths["/v1/credits/topup"].post && d.paths["/v1/credits"].get && d.paths["/v1/checks/batch"].post);
  assert.ok(d.paths["/v1/keys"].post.responses["202"]);
  assert.ok(d.paths["/v1/keys/verify"].post.responses["201"]);
  assert.ok(d.paths["/v1/credits/topup"].post.responses["402"] && d.paths["/v1/credits/topup"].post.responses["409"]);
  const batch = d.paths["/v1/checks/batch"].post;
  assert.ok(batch.requestBody.content["application/json"].schema.properties.max_age_s);
  assert.equal(batch.requestBody.content["application/json"].schema.properties.urls.maxItems, 20);
  assert.ok(d.components.securitySchemes.selfServeBearer && d.components.securitySchemes.selfServeKeyHeader);
  assert.equal(d.components.securitySchemes.selfServeKeyHeader.name, "x-402xagent-key");
  // every $ref resolves
  const refs = [...r.text.matchAll(/"\$ref":"(#\/[^"]+)"/g)].map((m) => m[1]);
  for (const ref of refs) assert.ok(ref.split("/").slice(1).reduce((o, k) => o && o[k], d), "unresolved " + ref);
});

test("openapi.json /v1/score documents signed band, confidence, latency and price_stability", async () => {
  const d = JSON.parse((await get("/openapi.json", ON)).text);
  const props = d.paths["/v1/score"].get.responses["200"].content["application/json"].schema.properties;
  for (const k of ["band", "confidence", "kid", "signature"]) assert.ok(props[k], k);
  for (const k of ["samples", "p50_ms", "p95_ms", "min_ms", "max_ms", "latest_ms"]) assert.ok(props.latency.properties[k], "latency." + k);
  for (const k of ["samples", "stable", "price_changes", "distinct_prices", "min_usd", "max_usd", "latest_usd"]) assert.ok(props.price_stability.properties[k], "price_stability." + k);
});

test("openapi.json hides the self-serve paths when SELF_SERVE is off", async () => {
  const d = JSON.parse((await get("/openapi.json", { SCORE_BAND: "on" })).text);
  for (const p of PHASE1) assert.equal(d.paths[p], undefined, p);
});

test("homepage, /docs, /pricing and llms.txt document self-serve, score and x402-spotcheck 1.7.0", async () => {
  const home = await get("/", ON, "text/html");
  assert.equal(home.status, 200);
  assert.match(home.text, /id="self-serve"/);
  const docs = await get("/docs", ON);
  assert.match(docs.text, /<h2 id="self-serve">/);
  const pricing = await get("/pricing", ON);
  assert.match(pricing.text, /<tr id="self-serve">/);
  assert.match(pricing.text, /<tr id="score">/);
  const llms = await get("/llms.txt", ON);
  for (const s of ["POST https://api.402xagent.com/v1/keys", "POST https://api.402xagent.com/v1/credits/topup", "GET https://api.402xagent.com/v1/credits", "POST https://api.402xagent.com/v1/checks/batch", "GET https://api.402xagent.com/v1/score", "x402-spotcheck 1.7.0", "createSpotCheckCache", "spotCheckBatch"]) {
    assert.ok(llms.text.includes(s), "llms missing " + s);
assert.ok(docs.text.includes(s) || docs.text.includes(s.replace("https://api.402xagent.com", "").replace("GET /v1/credits", "/v1/credits")), "docs missing " + s);
  }
  for (const page of [home.text, docs.text, pricing.text]) { assert.ok(page.includes("/v1/checks/batch")); assert.ok(page.includes("$0.01")); }
});

test("pages are unchanged in shape when SELF_SERVE is off (no self-serve section)", async () => {
  for (const [p, a] of [["/", "text/html"], ["/docs"], ["/pricing"], ["/llms.txt"]]) {
    const r = await get(p, { SCORE_BAND: "on" }, a);
    assert.ok(!r.text.includes('id="self-serve"') && !r.text.includes("/v1/checks/batch"), p);
  }
});
