// Copy-only: our own spot-check text says "USDC on Base or Solana" (Solana USDC is a second accepts option on the
// spot-check 402). Text only: no pricing, logic, API-shape or payment change. The older byte-snapshot fixtures are kept
// by restoreBaseOnlyCopy in tests/helpers/machine_snapshot.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { docsHtml } from "../worker/src/pages.js";
import { restoreBaseOnlyCopy } from "./helpers/machine_snapshot.mjs";

const H = "https://api.402xagent.com";
const get = async (path, headers = {}) => {
  const r = await worker.fetch(new Request(H + path, { headers: { "cf-connecting-ip": "203.0.113.9", ...headers } }), {}, { waitUntil() {} });
  return { status: r.status, text: await r.text() };
};

test("402 resource.description: USDC on Base or Solana after the free checks", async () => {
  const r = await get("/v1/products/endpoint-spot-check");
  assert.equal(r.status, 402);
  assert.match(JSON.parse(r.text).resource.description, /\$0\.02 USDC on Base or Solana after 5 free checks per UTC day\.$/);
});

test("free result access.then and its OpenAPI example: USDC on Base or Solana", async () => {
  const r = await get("/v1/products/endpoint-spot-check?url=" + encodeURIComponent("https://example.com/paid"));
  const b = JSON.parse(r.text);
  if (b.access && b.access.tier === "free") assert.equal(b.access.then, "$0.02 USDC on Base or Solana for the full check of this endpoint via x402 (HTTP 402)");
  const oa = JSON.parse((await get("/openapi.json")).text);
  assert.equal(oa.paths["/v1/products/endpoint-spot-check"].get.responses["200"].content["application/json"].examples.free.value.access.then,
    "$0.02 USDC on Base or Solana for the full check of this endpoint via x402 (HTTP 402)");
});

test("/docs line: the 402xAgent check accepts USDC on Base or Solana, and other paid routes are USDC on Base", () => {
  const h = docsHtml("https://402xagent.com", H);
  assert.ok(h.includes("<p>Checks read target terms on Base and Solana; the 402xAgent check accepts USDC on Base or Solana, and other paid routes are USDC on Base.</p>"));
  assert.ok(!h.includes("paying 402xAgent itself is USDC on Base only"));
});

test("/.well-known/x402: spot-check entry says USDC on Base or Solana; networks list unchanged", async () => {
  const wk = JSON.parse((await get("/.well-known/x402")).text);
  const spot = wk.resourceCatalog.find((x) => x.url === H + "/v1/products/endpoint-spot-check");
  assert.match(spot.description, /then \$0\.02 USDC on Base or Solana a check$/);
  assert.deepEqual(wk.payment.x402.networks, ["eip155:8453"], "machine-readable networks list is not changed by this copy PR");
});

test("MCP endpoint_spot_check description: USDC on Base or Solana via x402", async () => {
  const r = await worker.fetch(new Request(H + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) }), {}, { waitUntil() {} });
  const t = await r.text();
  const j = JSON.parse(t.startsWith("{") ? t : t.split("\n").find((l) => l.startsWith("data:")).slice(5));
  const tool = j.result.tools.find((x) => x.name === "endpoint_spot_check");
  assert.ok(tool.description.includes("then $0.02 USDC a check on Base or Solana via x402."));
});

test("snapshot restore puts back exactly the older Base-only wording", () => {
  assert.equal(restoreBaseOnlyCopy("x $0.02 USDC on Base or Solana after 5"), "x $0.02 USDC on Base after 5");
  assert.equal(restoreBaseOnlyCopy("its receiver check looks for USDC on Base or Solana (blog)"), "its receiver check looks for USDC on Base or Solana (blog)");
});
