// OpenAPI info["x-guidance"] adds one self-serve prepaid clause only when SELF_SERVE = "1"; otherwise it is the legacy text.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { cfg, openapi } from "../worker/src/lib.js";

const ctx = { waitUntil() {}, passThroughOnException() {} };
const ORIGINS = ["https://api.402xagent.com", "https://402xagent.com"];
const CLAUSE = "; self-serve prepaid checks: free API key from POST /v1/keys, then $1.00 USDC = 100 checks ($0.01/check)";
const ANCHOR = "link-local addresses on every redirect hop). Free MCP: POST /mcp.";
const legacy = (env = {}) => {
  const c = cfg(env);
  return `Ask GET /v1/lookup?task=<task>&max_price=<usd> (task names: /v1/tasks). ${c.freePerDay} free calls per client per UTC day, then the same path answers 402; /v1/lookup/paid is the always-paid twin ($${c.priceUsd} USDC on Base via x402) with identical results. Products: GET /v1/products/overnight-cos-pack ($9 USDC); GET /v1/products/endpoint-spot-check (5 free/day (25 per network) then $0.02 USDC a check, x402 probe that blocks private, loopback and link-local addresses on every redirect hop). Free MCP: POST /mcp.`;
};
const getGuidance = async (env, origin) => {
  const r = await worker.fetch(new Request(origin + "/openapi.json", { headers: { accept: "application/json", "user-agent": "agent-x/1.0" } }), env, ctx);
  assert.equal(r.status, 200);
  return (await r.json()).info["x-guidance"];
};

test("openapi x-guidance adds one self-serve prepaid clause when SELF_SERVE = 1", async () => {
  for (const origin of ORIGINS) {
    for (const env of [{ SELF_SERVE: "1" }, { SELF_SERVE: "1", SCORE_BAND: "on" }, { SELF_SERVE: "1", OPENAPI_XPI: "off" }]) {
      const g = await getGuidance(env, origin);
      for (const s of ["POST /v1/keys", "$1.00 USDC = 100", "$0.01/check"]) assert.ok(g.includes(s), "missing " + s);
      assert.equal(g.split(CLAUSE).length - 1, 1);
      assert.equal(g, legacy(env).replace(ANCHOR, "link-local addresses on every redirect hop" + CLAUSE + "). Free MCP: POST /mcp."));
      assert.equal(g.replace(CLAUSE, ""), legacy(env));
    }
  }
});

test("openapi x-guidance is byte-identical to the legacy text when SELF_SERVE is off", async () => {
  const expected = "Ask GET /v1/lookup?task=<task>&max_price=<usd> (task names: /v1/tasks). 5 free calls per client per UTC day, then the same path answers 402; /v1/lookup/paid is the always-paid twin ($0.02 USDC on Base via x402) with identical results. Products: GET /v1/products/overnight-cos-pack ($9 USDC); GET /v1/products/endpoint-spot-check (5 free/day (25 per network) then $0.02 USDC a check, x402 probe that blocks private, loopback and link-local addresses on every redirect hop). Free MCP: POST /mcp.";
  for (const origin of ORIGINS) {
    for (const v of [undefined, "0", "true", "yes", "", "on"]) {
      const env = v === undefined ? {} : { SELF_SERVE: v };
      const g = await getGuidance(env, origin);
      assert.ok(Buffer.from(g, "utf8").equals(Buffer.from(expected, "utf8")), "SELF_SERVE=" + v);
      assert.equal(openapi(origin, env).info["x-guidance"], expected);
    }
  }
  assert.equal(openapi("https://api.402xagent.com").info["x-guidance"], expected);
});
