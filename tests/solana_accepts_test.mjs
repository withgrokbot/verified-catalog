// Solana USDC as a second x402 accepts option (worker/src/solana.js). OFF by default; devnet/mainnet only when
// SOLANA_PAY + SOLANA_PAY_TO are set. Real SQLite (node:sqlite) behind the D1 adapter; DNS, seller, quota and the
// PayAI facilitator are stubbed. Synthetic addresses only; nothing leaves the process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";
import { sqliteD1 } from "./helpers/sqlite_d1.mjs";
import { cfg, spotPaymentRequired, paymentRequirements, checkPayload, verifyAndSettle, settlementKey, svmAccepts,
  SOLANA_DEVNET_CAIP2, SOLANA_MAINNET_CAIP2, USDC_SOLANA_DEVNET, USDC_SOLANA_MAINNET } from "../worker/src/lib.js";
import { solanaCfg, solanaFor, solanaView, SVM_NETWORKS, SVM_USDC, PAYAI_SVM_FEE_PAYER, PAYAI_URL } from "../worker/src/solana.js";

const SPOT = "https://api.402xagent.com/v1/products/endpoint-spot-check";
const LOOKUP = "https://api.402xagent.com/v1/lookup/paid";
const SOL_PAY_TO = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"; // synthetic base58 test address
const BUYER = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs"; // synthetic
const FX = JSON.parse(readFileSync(new URL("./fixtures/svm/devnet_txs.json", import.meta.url), "utf8")); // public devnet transactions, throwaway keys
const TX_B64 = FX.client_tx_unsettled;
const SIG = "5" + "h".repeat(86); // synthetic base58 signature
const ON = { SOLANA_PAY: "devnet", SOLANA_PAY_TO: SOL_PAY_TO };
const svmPayload = (over = {}, acc = {}) => ({ x402Version: 2, accepted: { scheme: "exact", network: SVM_NETWORKS.devnet, amount: "20000", asset: SVM_USDC.devnet, payTo: SOL_PAY_TO, maxTimeoutSeconds: 300, extra: { feePayer: PAYAI_SVM_FEE_PAYER.devnet }, ...acc }, payload: { transaction: TX_B64 }, ...over });
const baseEnv = { PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674" };

test("constants match the pinned Solana CAIP-2 ids / USDC mints and PayAI /supported fee payers", () => {
  assert.equal(SVM_NETWORKS.devnet, SOLANA_DEVNET_CAIP2); assert.equal(SVM_NETWORKS.mainnet, SOLANA_MAINNET_CAIP2);
  assert.equal(SVM_USDC.devnet, USDC_SOLANA_DEVNET); assert.equal(SVM_USDC.mainnet, USDC_SOLANA_MAINNET);
  assert.equal(PAYAI_URL, "https://facilitator.payai.network");
  assert.deepEqual({ ...PAYAI_SVM_FEE_PAYER }, { devnet: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4", mainnet: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww" });
});

test("off by default: no Solana config, the spot-check 402 is byte-identical with or without the feature code path", () => {
  assert.equal(solanaCfg({}), null);
  assert.equal(cfg(baseEnv).solana(), null);
  const off = spotPaymentRequired(cfg(baseEnv), SPOT, "Free checks used up.", 5);
  assert.equal(off.accepts.length, 1);
  assert.equal(off.accepts[0].network, "eip155:8453");
  assert.equal(off.also_accepts, undefined);
  assert.deepEqual(svmAccepts(cfg(baseEnv), SPOT), []);
  // JSON of the default cfg is unchanged (the solana accessor is a function: never serialised)
  assert.equal(JSON.stringify(cfg(baseEnv)).includes("solana"), false);
  // wrangler.toml ships it off: no SOLANA_* var is set there
  const toml = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
  assert.doesNotMatch(toml, /^\s*SOLANA_PAY\s*=/m); assert.doesNotMatch(toml, /^\s*SOLANA_PAY_TO\s*=/m);
});

test("fail closed: bad mode, missing/malformed payTo, non-PayAI facilitator without a fee payer, non-https facilitator", () => {
  for (const env of [
    { SOLANA_PAY: "on", SOLANA_PAY_TO: SOL_PAY_TO }, { SOLANA_PAY: "1", SOLANA_PAY_TO: SOL_PAY_TO }, { SOLANA_PAY: "devnet" },
    { SOLANA_PAY: "devnet", SOLANA_PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674" }, { SOLANA_PAY: "devnet", SOLANA_PAY_TO: "not-base58-0OIl" },
    { ...ON, SOLANA_FACILITATOR_URL: "https://facilitator.example.org" }, { ...ON, SOLANA_FACILITATOR_URL: "http://facilitator.payai.network" },
  ]) assert.equal(solanaCfg(env), null, JSON.stringify(env));
  const other = solanaCfg({ ...ON, SOLANA_FACILITATOR_URL: "https://facilitator.example.org/", SOLANA_FEE_PAYER: BUYER });
  assert.equal(other.facilitator, "https://facilitator.example.org"); assert.equal(other.feePayer, BUYER);
});

test("devnet on: the spot-check 402 keeps Base first (unchanged) and adds the exact SVM requirements", () => {
  const offBody = spotPaymentRequired(cfg(baseEnv), SPOT, "x", 5);
  const on = spotPaymentRequired(cfg({ ...baseEnv, ...ON }), SPOT, "x", 5);
  assert.equal(on.accepts.length, 2);
  assert.deepEqual(on.accepts[0], offBody.accepts[0], "Base option byte-identical (no Base pricing change)");
  assert.deepEqual(on.accepts[1], { scheme: "exact", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", amount: "20000", asset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", payTo: SOL_PAY_TO, maxTimeoutSeconds: 300, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } });
  assert.equal(on.also_accepts, "USDC on Solana Devnet (solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1)");
  assert.equal(on.asset, offBody.asset);
  // amount follows the route price (router pack / price race guard reuse the same cfg)
  const pack = spotPaymentRequired({ ...cfg({ ...baseEnv, ...ON }), priceAtomic: "200000", priceUsd: "0.2" }, SPOT, "x", 5);
  assert.equal(pack.accepts[1].amount, "200000"); assert.equal(pack.accepts[0].amount, "200000");
});

test("mainnet only when SOLANA_PAY=mainnet: mainnet network, USDC mint and PayAI mainnet fee payer", () => {
  const s = solanaCfg({ SOLANA_PAY: "MAINNET", SOLANA_PAY_TO: SOL_PAY_TO });
  assert.equal(s.network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"); assert.equal(s.asset, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(s.feePayer, "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww"); assert.equal(s.label, "Solana");
  assert.equal(s.explorerTx("abc"), "https://explorer.solana.com/tx/abc");
  assert.equal(solanaCfg(ON).explorerTx("abc"), "https://explorer.solana.com/tx/abc?cluster=devnet");
});

test("route gating: default = the paid spot-check only; SOLANA_PAY_ROUTES widens it", () => {
  const c = cfg({ ...baseEnv, ...ON });
  assert.ok(solanaFor(c, SPOT)); assert.equal(solanaFor(c, LOOKUP), null); assert.deepEqual(svmAccepts(c, LOOKUP), []);
  const c2 = cfg({ ...baseEnv, ...ON, SOLANA_PAY_ROUTES: "/v1/lookup/paid, /v1/products/endpoint-spot-check" });
  assert.ok(solanaFor(c2, LOOKUP)); assert.ok(solanaFor(c2, SPOT));
});

test("checkPayload: Solana payloads refused while off; strict match while on; Base payloads unchanged", () => {
  const off = cfg(baseEnv), on = cfg({ ...baseEnv, ...ON });
  assert.equal(checkPayload(svmPayload(), off), "unsupported scheme or network (exact on eip155:8453 only)");
  assert.equal(checkPayload(svmPayload(), on), "");
  assert.equal(checkPayload(svmPayload({ x402Version: 1 }), on), "unsupported x402Version (Solana needs x402 v2)");
  assert.equal(checkPayload(svmPayload({}, { network: SVM_NETWORKS.mainnet }), on), "unsupported scheme or network (exact on eip155:8453 or solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1 only)");
  assert.equal(checkPayload(svmPayload({}, { scheme: "upto" }), on).startsWith("unsupported scheme"), true);
  assert.equal(checkPayload(svmPayload({}, { amount: "19999" }), on), "amount does not match the price");
  assert.equal(checkPayload(svmPayload({}, { payTo: SOL_PAY_TO.toLowerCase() }), on), "payTo does not match", "base58 is case-sensitive");
  assert.equal(checkPayload(svmPayload({}, { asset: SVM_USDC.mainnet }), on), "asset is not USDC on Solana Devnet");
  assert.equal(checkPayload(svmPayload({ payload: {} }), on), "payload.transaction is not a base64 Solana transaction");
  const base = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "20000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: baseEnv.PAY_TO }, payload: { authorization: { to: baseEnv.PAY_TO, value: "20000" } } };
  assert.equal(checkPayload(base, on), ""); assert.equal(checkPayload(base, off), "");
});

function stubFetch(script) {
  const calls = []; const real = globalThis.fetch;
  globalThis.fetch = async (u, init = {}) => {
    const s = String(u);
    calls.push({ url: s, body: init.body ? JSON.parse(init.body) : null });
    const k = s.startsWith(PAYAI_URL) ? "payai" + s.slice(s.lastIndexOf("/")) : s.includes("api.cdp.coinbase.com") ? "cdp" : "other";
    const next = script(k, s, init);
    if (!next) throw new Error("unexpected fetch " + s);
    return next;
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}
const OKV = () => Response.json({ isValid: true, payer: BUYER });
const OKS = () => Response.json({ success: true, transaction: SIG, network: SVM_NETWORKS.devnet, payer: BUYER });

test("verifyAndSettle: a Solana payment goes to PayAI with the SVM requirements (never CDP), settles once, replays by tx", async () => {
  const db = sqliteD1();
  const c = { ...cfg({ ...baseEnv, ...ON, FACILITATOR_PRIMARY: "cdp", CDP_API_KEY_ID: "x", CDP_API_KEY_SECRET: "x" }), settleStore: () => db };
  const st = stubFetch((k) => (k === "payai/verify" ? OKV() : k === "payai/settle" ? OKS() : null));
  try {
    const r = await verifyAndSettle(c, svmPayload(), new URL(SPOT), { paidPath: false, bind: { target: "https://api.healthyb.dev/v1/q", method: "GET" } });
    assert.equal(r.ok, true, r.reason); assert.equal(r.settle.transaction, SIG); assert.equal(r.facilitator, "payai");
    assert.deepEqual(st.calls.map((x) => x.url), [PAYAI_URL + "/verify", PAYAI_URL + "/settle"]);
    const sent = st.calls[0].body;
    assert.equal(sent.x402Version, 2);
    assert.deepEqual(sent.paymentRequirements, { scheme: "exact", network: SVM_NETWORKS.devnet, amount: "20000", asset: SVM_USDC.devnet, payTo: SOL_PAY_TO, maxTimeoutSeconds: 300, extra: { feePayer: PAYAI_SVM_FEE_PAYER.devnet } });
    assert.equal(sent.paymentPayload.payload.transaction, TX_B64);
    const key = await settlementKey(solanaView(c, solanaCfg(ON)), svmPayload());
    assert.match(key, /^st-[0-9a-f]{64}$/); assert.equal(r.key, key);
    const row = db.raw.prepare("SELECT state, amount, target, facilitator FROM settled_payments WHERE key = ?").get(key);
    assert.deepEqual({ ...row }, { state: "settled", amount: "20000", target: "https://api.healthyb.dev/v1/q", facilitator: "payai" });
    st.calls.length = 0;
    const again = await verifyAndSettle(c, svmPayload(), new URL(SPOT), { paidPath: false, bind: { target: "https://api.healthyb.dev/v1/q", method: "GET" } });
    assert.equal(again.ok, true); assert.equal(again.replayed, true); assert.equal(st.calls.length, 0, "a retry never settles twice");
  } finally { st.restore(); }
});

test("verifyAndSettle: refused without any facilitator call when off, on another route, or the payload is off-terms", async () => {
  const st = stubFetch(() => null);
  try {
    let r = await verifyAndSettle(cfg(baseEnv), svmPayload(), new URL(SPOT));
    assert.equal(r.ok, false); assert.equal(r.reason, "unsupported scheme or network (exact on eip155:8453 only)");
    r = await verifyAndSettle(cfg({ ...baseEnv, ...ON }), svmPayload(), new URL(LOOKUP), true);
    assert.equal(r.ok, false); assert.match(r.reason, /unsupported scheme or network/);
    r = await verifyAndSettle(cfg({ ...baseEnv, ...ON }), svmPayload({}, { payTo: BUYER }), new URL(SPOT));
    assert.equal(r.ok, false); assert.equal(r.reason, "payTo does not match");
    assert.equal(st.calls.length, 0);
  } finally { st.restore(); }
});

test("paymentRequirements on a Solana view is the SVM shape; on the Base cfg it is unchanged", () => {
  const c = cfg({ ...baseEnv, ...ON });
  assert.equal(paymentRequirements(solanaView(c, solanaCfg(ON)), SPOT, 2).network, SVM_NETWORKS.devnet);
  assert.deepEqual(paymentRequirements(c, SPOT, 2), paymentRequirements(cfg(baseEnv), SPOT, 2));
});

// ---- end to end through worker.fetch (spot-check route): 402 -> Solana payment -> receipt in (local SQLite) D1
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
function seller402() {
  const body = { x402Version: 2, error: "Payment required", accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: USDC, payTo: "0x" + "bb".repeat(20), maxTimeoutSeconds: 300 }] };
  return new Response(JSON.stringify(body), { status: 402, headers: { "content-type": "application/json", "payment-required": btoa(JSON.stringify(body)) } });
}
function fakeQuota() {
  const n = new Map();
  return { idFromName: (k) => k, get: (k) => ({ fetch: async (u) => {
    const x = new URL(u); const op = x.pathname.slice(1), limit = Number(x.searchParams.get("limit")), key = k + "|" + x.searchParams.get("counter") + "|" + x.searchParams.get("day");
    const used = n.get(key) || 0;
    if (op === "take" && used < limit) { n.set(key, used + 1); return Response.json({ free: true, used: used + 1 }); }
    return Response.json({ free: used < limit, used });
  } }) };
}
const noKv = { get: async () => null, put: async () => {}, delete: async () => {} };
async function call(env, headers = {}) {
  const r = await worker.fetch(new Request(SPOT + "?url=" + encodeURIComponent("https://api.solseller.dev/v1/q") + "&client=sol-e2e", { headers: { accept: "application/json", "user-agent": "agent-x/1.0", "cf-connecting-ip": "198.18.40.1", ...headers } }), env, { waitUntil() {} });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
}

test("e2e (spot-check): 402 lists Base + Solana; a Solana payment settles via PayAI, the receipt is written, a retry replays", async () => {
  const db = sqliteD1();
  const env = { ...baseEnv, ...ON, RECEIPTS_DB: db, QUOTA: fakeQuota(), CLIENT_SALT: "salt", SPOT_FREE_PER_DAY: "0", SPOT_PROBE_CACHE_S: "0", CRAWL_KV: noKv, SPOT_KV: noKv, BREAKER_CACHE: null, MULTIPROBE_COUNT: "1" };
  const st = stubFetch((k, s) => {
    const u = new URL(s);
    if (u.hostname === "cloudflare-dns.com") return Response.json(u.searchParams.get("type") === "A" ? { Answer: [{ type: 1, data: "93.184.216.34" }] } : { Answer: [] });
    if (u.hostname === "api.solseller.dev") return seller402();
    if (k === "payai/verify") return OKV();
    if (k === "payai/settle") return OKS();
    return new Response("not stubbed", { status: 599 });
  });
  try {
    const p = await call(env);
    assert.equal(p.status, 402);
    assert.deepEqual(p.body.accepts.map((a) => a.network), ["eip155:8453", SVM_NETWORKS.devnet]);
    const hdr = JSON.parse(atob(p.headers.get("payment-required")));
    assert.deepEqual(hdr.accepts, p.body.accepts, "PAYMENT-REQUIRED header carries the same accepts");
    const paid = await call(env, { "payment-signature": btoa(JSON.stringify(svmPayload())) });
    assert.equal(paid.status, 200, JSON.stringify(paid.body).slice(0, 400));
    assert.equal(paid.body.access.tier, "paid"); assert.equal(paid.body.access.asset, "USDC on Solana Devnet");
    assert.equal(paid.body.access.tx, SIG); assert.equal(paid.body.access.basescan_url, null);
    assert.equal(paid.body.access.explorer_url, "https://explorer.solana.com/tx/" + SIG + "?cluster=devnet");
    assert.equal(paid.body.access.network, SVM_NETWORKS.devnet);
    assert.ok(paid.headers.get("payment-response"));
    const rid = paid.body.receipt_id; assert.match(String(rid), /^sc-[0-9a-f]{16}$/);
    const row = db.raw.prepare("SELECT id, verdict, check_type, body FROM spot_receipts WHERE id = ?").get(rid);
    assert.ok(row, "receipt row written"); assert.equal(JSON.parse(row.body).access_tier, "paid"); assert.deepEqual(JSON.parse(row.body).payment_received, { tier: "paid", payer: BUYER, amount_atomic: "20000", amount_usd: "0.02", asset: SVM_USDC.devnet, network: SVM_NETWORKS.devnet, settle_tx: SIG, basescan_url: null, explorer_url: "https://explorer.solana.com/tx/" + SIG + "?cluster=devnet" });
    assert.match(row.body, new RegExp(SIG));
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settled_payments WHERE state = 'settled'").get().n, 1);
    const n = st.calls.filter((x) => x.url.startsWith(PAYAI_URL)).length;
    const again = await call(env, { "payment-signature": btoa(JSON.stringify(svmPayload())) });
    assert.equal(again.status, 200); assert.equal(again.headers.get("x-402-replayed"), "1");
    assert.equal(st.calls.filter((x) => x.url.startsWith(PAYAI_URL)).length, n, "replayed without a facilitator call");
  } finally { st.restore(); }
});

// ------------------------------------------------------------------ review fixes
import { isBase58Addr, base58Decode, parseSvmTransaction, svmTxIdentity, svmChainCheck, svmMatchesTerms, deriveAta, SVM_PENDING_WINDOW_S, SVM_RECHECK } from "../worker/src/solana.js";
import { SVM_PENDING_EXPIRED, SVM_TX_FAILED } from "../worker/src/lib.js";
const b64url = (s) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

test("review 2: isBase58Addr accepts only base58 that decodes to exactly 32 bytes", () => {
  for (const ok of ["1".repeat(32), SOL_PAY_TO, BUYER, "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]) assert.equal(isBase58Addr(ok), true, ok);
  for (const bad of ["1".repeat(31), "1".repeat(33), "1".repeat(44), "z".repeat(31), "z".repeat(33), "z".repeat(32), "z".repeat(45)]) assert.equal(isBase58Addr(bad), false, bad);
  for (const bad of ["0" + SOL_PAY_TO.slice(1), "O" + SOL_PAY_TO.slice(1), "I" + SOL_PAY_TO.slice(1), "l" + SOL_PAY_TO.slice(1), SOL_PAY_TO + " ", "", null, undefined]) assert.equal(isBase58Addr(bad), false, String(bad));
  assert.equal(base58Decode("0OIl"), null);
  // config fails closed on a payTo that is not 32 bytes
  assert.equal(solanaCfg({ SOLANA_PAY: "devnet", SOLANA_PAY_TO: "1".repeat(33) }), null);
  assert.ok(solanaCfg({ SOLANA_PAY: "devnet", SOLANA_PAY_TO: "1".repeat(32) }));
});

test("review 1: parse real devnet transactions: fee-payer slot empty in the client copy, filled on chain; buyer signature shared", () => {
  const c = parseSvmTransaction(FX.client_tx_unsettled), o = parseSvmTransaction(FX.settled_tx_onchain_b64);
  assert.equal(c.signatures[0], null); assert.ok(c.signatures[1]);
  assert.equal(o.signatures[0], FX.settled_tx_signature);
  assert.equal(c.signers[1].address, FX.payer); assert.equal(o.signers[1].address, FX.payer);
  assert.equal(parseSvmTransaction("not base64!!"), null);
});

test("review 1: dedupe on the tx identity: re-encoded copies (base64url, no padding, whitespace) and the on-chain copy share one key", async () => {
  const c = { ...cfg({ ...baseEnv, ...ON }), settleStore: () => null };
  const tx = FX.client_tx_unsettled;
  const k0 = await settlementKey({ ...c, svm: solanaCfg(ON) }, svmPayload({ payload: { transaction: tx } }));
  for (const v of [b64url(tx), tx.replace(/=+$/, ""), "\n" + tx + "\n"]) assert.equal(await settlementKey({ ...c, svm: solanaCfg(ON) }, svmPayload({ payload: { transaction: v } })), k0, "re-encoded");
  // same signed transaction after the facilitator co-signed (only the fee-payer signature slot differs)
  const onchainAsClient = Buffer.from(FX.settled_tx_onchain_b64, "base64"); onchainAsClient.fill(0, 1, 65);
  assert.equal(await svmTxIdentity(c, onchainAsClient.toString("base64")), await svmTxIdentity(c, FX.settled_tx_onchain_b64));
  // a different transaction has a different key
  const other = Buffer.from(tx, "base64"); other[other.length - 1] ^= 1;
  assert.notEqual(await settlementKey({ ...c, svm: solanaCfg(ON) }, svmPayload({ payload: { transaction: other.toString("base64") } })), k0);
});

test("review 1: a re-encoded copy of a settled Solana payment replays the stored answer and never settles again", async () => {
  const db = sqliteD1();
  const c = { ...cfg({ ...baseEnv, ...ON }), settleStore: () => db };
  const tx = FX.client_tx_unsettled;
  const st = stubFetch((k) => (k === "payai/verify" ? OKV() : k === "payai/settle" ? OKS() : null));
  try {
    const bind = { target: "https://api.healthyb.dev/v1/q", method: "GET" };
    const r1 = await verifyAndSettle(c, svmPayload({ payload: { transaction: tx } }), new URL(SPOT), { paidPath: false, bind });
    assert.equal(r1.ok, true, r1.reason); assert.equal(st.calls.length, 2);
    for (const v of [b64url(tx), tx.replace(/=+$/, "")]) {
      const r2 = await verifyAndSettle(c, svmPayload({ payload: { transaction: v } }), new URL(SPOT), { paidPath: false, bind });
      assert.equal(r2.ok, true, r2.reason); assert.equal(r2.replayed, true); assert.equal(r2.settle.transaction, r1.settle.transaction);
    }
    assert.equal(st.calls.length, 2, "no second verify/settle");
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settled_payments").get().n, 1);
  } finally { st.restore(); }
});

// ---- review fixes 2 -------------------------------------------------------------------------------------------
const ON2 = { SOLANA_PAY: "devnet", SOLANA_PAY_TO: FX.payto }; // the devnet payTo the fixtures paid
const FEE_PAYER = PAYAI_SVM_FEE_PAYER.devnet;
const clientOf = (b64) => { const b = Buffer.from(b64, "base64"); b.fill(0, 1, 65); return b.toString("base64"); }; // fee-payer slot empty, as the buyer sends it
const CLIENT_TX = clientOf(FX.settled_tx_onchain_b64);
const withTrailing = (b64, ...extra) => Buffer.concat([Buffer.from(b64, "base64"), Buffer.from(extra.length ? extra : [0])]).toString("base64");
const NOW_S = () => Math.floor(Date.now() / 1000);

test("review 1: trailing bytes are rejected by the parser and by checkSvmPayload (real devnet fixture + one 0x00 byte)", () => {
  assert.ok(parseSvmTransaction(FX.settled_tx_onchain_b64)); assert.ok(parseSvmTransaction(FX.client_tx_unsettled));
  for (const good of [FX.settled_tx_onchain_b64, FX.client_tx_unsettled]) {
    assert.equal(parseSvmTransaction(withTrailing(good)), null, "one 0x00 byte appended");
    assert.equal(parseSvmTransaction(withTrailing(good, 1, 2, 3)), null);
    assert.equal(parseSvmTransaction(Buffer.from(good, "base64").subarray(0, -1).toString("base64")), null, "truncated");
  }
  const on = cfg({ ...baseEnv, ...ON2 });
  assert.equal(checkPayload(svmPayload({ payload: { transaction: FX.client_tx_unsettled } }, { payTo: FX.payto }), on), "");
  assert.match(checkPayload(svmPayload({ payload: { transaction: withTrailing(FX.client_tx_unsettled) } }, { payTo: FX.payto }), on), /not a well-formed Solana transaction/);
  // version 1 / unknown version prefixes and a signature count that differs from the header are not parsed either
  const v1 = Buffer.from(FX.client_tx_unsettled, "base64"); v1[1 + 64 * 2] = 0x81;
  assert.equal(parseSvmTransaction(v1.toString("base64")), null);
  const sigs = Buffer.from(FX.client_tx_unsettled, "base64"); sigs[0] = 1;
  assert.equal(parseSvmTransaction(sigs.toString("base64")), null);
});

test("review 3: ATA derivation matches the real devnet token accounts; terms matching is exact", async () => {
  assert.equal(await deriveAta(FX.payto, SVM_USDC.devnet), "DJipD4RETtBHUY6cv8riTxJcPSFkUuBwP5XtArRw2aWr");
  assert.equal(await deriveAta(FX.payer, SVM_USDC.devnet), "GqB1F2yfbaNHwy1ut699vQP2xSyaAXp18ACFkbMQwzEB");
  assert.equal(await deriveAta("not-an-address", SVM_USDC.devnet), null);
  const terms = { feePayer: FEE_PAYER, mint: SVM_USDC.devnet, amount: "20000", payTo: FX.payto };
  for (const raw of [FX.client_tx_unsettled, FX.settled_tx_onchain_b64]) {
    const p = parseSvmTransaction(raw);
    assert.equal(await svmMatchesTerms(p, terms), true);
    assert.equal(await svmMatchesTerms(p, { ...terms, feePayer: PAYAI_SVM_FEE_PAYER.mainnet }), false, "another fee payer");
    assert.equal(await svmMatchesTerms(p, { ...terms, feePayer: FX.payer }), false);
    assert.equal(await svmMatchesTerms(p, { ...terms, amount: "20001" }), false, "amount");
    assert.equal(await svmMatchesTerms(p, { ...terms, mint: SVM_USDC.mainnet }), false, "mint");
    assert.equal(await svmMatchesTerms(p, { ...terms, payTo: FX.payer }), false, "payTo's ATA");
  }
  const p = parseSvmTransaction(FX.client_tx_unsettled);
  const tix = p.instructions.findIndex((ix) => ix.data.length === 10 && ix.data[0] === 12); assert.ok(tix >= 0);
  const clone = (f) => { const q = { ...p, instructions: p.instructions.map((ix) => ({ ...ix, data: Uint8Array.from(ix.data), accounts: [...ix.accounts] })) }; f(q); return q; };
  assert.equal(await svmMatchesTerms(clone((q) => q.instructions.push({ ...q.instructions[tix] })), terms), false, "two TransferChecked");
  assert.equal(await svmMatchesTerms(clone((q) => q.instructions.splice(tix, 1)), terms), false, "no TransferChecked");
  assert.equal(await svmMatchesTerms(clone((q) => { q.instructions[tix].data[1] ^= 1; }), terms), false, "amount bytes changed");
  assert.equal(await svmMatchesTerms(clone((q) => { q.instructions[tix].accounts[2] = q.instructions[tix].accounts[0]; }), terms), false, "destination is not payTo's ATA");
  assert.equal(await svmMatchesTerms(clone((q) => { q.instructions[tix].data[9] = 9; }), terms), false, "decimals");
  assert.equal(await svmMatchesTerms(clone((q) => q.instructions.push({ programIdIndex: 0, accounts: [], data: new Uint8Array(4) })), terms), false, "an unknown instruction");
  assert.equal(await svmMatchesTerms(clone((q) => { q.lookups = 1; }), terms), false, "address-table lookups");
});

// RPC stub: history entries {sig, raw, err, t (blockTime, s)}; honours limit/before; counts calls; optional fake clock
function rpcStub({ history = [], valid = true, fail = false, clock = null, tickMs = 0 } = {}) {
  const calls = [];
  const impl = async (u, init) => {
    const b = JSON.parse(init.body); calls.push(b.method);
    if (clock) clock.t += tickMs;
    if (fail) throw new TypeError("fetch failed");
    if (b.method === "getSignaturesForAddress") {
      const o = b.params[1] || {}; let list = history;
      if (o.before) list = list.slice(list.findIndex((h) => h.sig === o.before) + 1);
      return Response.json({ result: list.slice(0, o.limit || 1000).map((h) => ({ signature: h.sig, err: h.err ?? null, blockTime: h.t ?? null })) });
    }
    if (b.method === "getTransaction") { const h = history.find((x) => x.sig === b.params[0]); return Response.json({ result: h && h.raw ? { transaction: [h.raw, "base64"], meta: { err: h.err ?? null } } : null }); }
    if (b.method === "isBlockhashValid") return Response.json({ result: { value: valid } });
    throw new Error("unexpected rpc " + b.method);
  };
  return { impl, calls };
}
const svmC = () => ({ svm: solanaCfg(ON2), priceAtomic: "20000" });
const filler = (n, t, from = 0) => Array.from({ length: n }, (_, i) => ({ sig: "fill" + (from + i), raw: null, t }));
const OURS = (t, over = {}) => ({ sig: FX.settled_tx_signature, raw: FX.settled_tx_onchain_b64, t, ...over });
const created = (ageS) => new Date(Date.now() - ageS * 1000).toISOString();
const Q = (ageS, tx = CLIENT_TX) => ({ tx, pending_since: created(ageS) });
const calls = (r, m) => r.calls.filter((x) => x === m).length;

test("review 2: paging: a busy payer's newer traffic is skipped and the payment is found on a later page", async () => {
  const t0 = NOW_S() - 100; // pending row created ~100 s ago; the payment landed 5 s after it
  const history = [...filler(100, t0 + 600), ...filler(100, t0 + 500, 100), OURS(t0 + 5), ...filler(30, t0 - 5000, 300)];
  const r = rpcStub({ history });
  const out = await svmChainCheck(svmC(), Q(100), { fetchImpl: r.impl });
  assert.deepEqual([out.settled, out.tx, out.payer], [true, FX.settled_tx_signature, FX.payer]);
  assert.equal(calls(r, "getSignaturesForAddress"), 3, "paged with before");
  assert.equal(calls(r, "getTransaction"), 1, "newer entries are not fetched");
});

test("review 2: not found: a busy payer pushing past the page cap, or too many candidates, is never expired", async () => {
  const t0 = NOW_S() - 400;
  const age = SVM_PENDING_WINDOW_S + 300;
  // 4 full pages of recent traffic: the history never reaches back past the pending row
  let r = rpcStub({ history: filler(500, t0 + 10_000), valid: false });
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).unknown, true);
  assert.equal(calls(r, "getSignaturesForAddress"), SVM_RECHECK.maxPages); assert.equal(calls(r, "isBlockhashValid"), 0, "absence not proven: no expiry check");
  // more in-window candidates than the fetch cap: truncated, so pending
  r = rpcStub({ history: [...filler(SVM_RECHECK.maxTxFetch + 5, t0 + 5), ...filler(3, t0 - 9000, 100)], valid: false });
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).unknown, true);
  assert.ok(calls(r, "getTransaction") <= SVM_RECHECK.maxTxFetch); assert.equal(calls(r, "isBlockhashValid"), 0);
  // an entry with no block time cannot prove we read past the pending row
  r = rpcStub({ history: filler(100, null), valid: false });
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).unknown, true);
});

test("review 2: absence proven (history read back past the row + window passed + dead blockhash) = expired; any gap = pending", async () => {
  const t0 = NOW_S() - 600, age = 600;
  const old = filler(10, t0 - 5000);
  let r = rpcStub({ history: [...filler(3, t0 + 20), ...old], valid: false });
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).expired, true);
  assert.equal(calls(r, "isBlockhashValid"), 1);
  r = rpcStub({ history: old, valid: false }); // inside the window: not expired
  assert.equal((await svmChainCheck(svmC(), Q(SVM_PENDING_WINDOW_S - 30), { fetchImpl: r.impl })).unknown, true); assert.equal(calls(r, "isBlockhashValid"), 0);
  r = rpcStub({ history: old, valid: true }); // blockhash still alive
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).unknown, true);
  r = rpcStub({ fail: true });
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).unknown, true);
  // landed but failed on chain
  r = rpcStub({ history: [OURS(t0 + 5, { err: { InstructionError: [1, "x"] } })] });
  assert.equal((await svmChainCheck(svmC(), Q(age), { fetchImpl: r.impl })).failed, true);
});

test("review 2: wall-time budget: calls stop when the budget is spent and the answer is unknown (pending)", async () => {
  const clock = { t: 1_000_000 };
  const t0 = NOW_S() - 100;
  const r = rpcStub({ history: [...filler(100, t0 + 600), ...filler(100, t0 + 500, 100), ...filler(100, t0 + 400, 200), OURS(t0 + 5)], clock, tickMs: 2500 });
  const out = await svmChainCheck(svmC(), Q(100), { fetchImpl: r.impl, clock: () => clock.t });
  assert.equal(out.unknown, true);
  assert.equal(r.calls.length, Math.ceil(SVM_RECHECK.budgetMs / 2500), "no call starts after the 6 s budget is spent");
  assert.ok(r.calls.length < SVM_RECHECK.maxPages + 1);
  assert.deepEqual([SVM_RECHECK.maxPages, SVM_RECHECK.budgetMs], [4, 6000]);
});

test("review 3: recovery needs the payload itself to match our terms: wrong fee payer / amount / payTo / trailing bytes = unknown, no RPC", async () => {
  const t0 = NOW_S() - 100, history = [OURS(t0 + 5)];
  const run = async (c, tx = CLIENT_TX) => { const r = rpcStub({ history }); const out = await svmChainCheck(c, Q(100, tx), { fetchImpl: r.impl }); return { out, n: r.calls.length }; };
  let x = await run(svmC()); assert.equal(x.out.settled, true);
  x = await run({ ...svmC(), svm: { ...svmC().svm, feePayer: PAYAI_SVM_FEE_PAYER.mainnet } }); assert.deepEqual([x.out.unknown, x.n], [true, 0]);
  x = await run({ ...svmC(), priceAtomic: "20001" }); assert.deepEqual([x.out.unknown, x.n], [true, 0]);
  x = await run({ ...svmC(), svm: { ...svmC().svm, payTo: FX.payer } }); assert.deepEqual([x.out.unknown, x.n], [true, 0]);
  x = await run(svmC(), withTrailing(CLIENT_TX)); assert.deepEqual([x.out.unknown, x.n], [true, 0]);
  // the on-chain copy must have the facilitator's signature as its id, and the same message
  const r = rpcStub({ history: [OURS(t0 + 5, { sig: "someOtherSig" })] });
  assert.equal((await svmChainCheck(svmC(), Q(100), { fetchImpl: r.impl })).unknown, true);
});

// ---- through verifyAndSettle -----------------------------------------------------------------------------------
function settleHarness({ ageS = 0, seed = false, history = [], valid = true, rpcFail = false, settle = "ok", tx = CLIENT_TX } = {}) {
  const db = sqliteD1(); const env = { ...baseEnv, ...ON2 };
  const s = solanaCfg(env); const c = { ...cfg(env), settleStore: () => db, solana: () => s };
  const payload = svmPayload({ payload: { transaction: tx } }, { payTo: FX.payto });
  const bind = { target: "https://api.healthyb.dev/v1/q", method: "GET" };
  const rpcS = rpcStub({ history, valid, fail: rpcFail }); const fac = [];
  return { db, c, payload, bind, rpcS, fac, async run() {
    let key = null;
    if (seed) {
      key = await settlementKey(solanaView(c, s), payload); const t = created(ageS);
      db.raw.prepare("INSERT INTO settled_payments (key, resource, amount, settle, facilitator, created_at, state, updated_at, target, method) VALUES (?, ?, '20000', '{}', NULL, ?, 'pending', ?, ?, 'GET')").run(key, SPOT, t, t, bind.target);
    }
    const real = globalThis.fetch;
    globalThis.fetch = async (u, init = {}) => {
      const url = String(u);
      if (url.startsWith("https://api.devnet.solana.com")) return rpcS.impl(u, init);
      if (url.startsWith(PAYAI_URL)) { fac.push(url.slice(PAYAI_URL.length)); if (url.endsWith("/settle") && settle === "timeout") throw new TypeError("fetch failed"); return url.endsWith("/verify") ? Response.json({ isValid: true, payer: FX.payer }) : Response.json({ success: true, transaction: FX.settled_tx_signature, network: SVM_NETWORKS.devnet, payer: FX.payer }); }
      throw new Error("unexpected " + url);
    };
    try { const r = await verifyAndSettle(c, payload, new URL(SPOT), { paidPath: false, bind }); return { r, key: key || (await settlementKey(solanaView(c, s), payload)) }; } finally { globalThis.fetch = real; }
  } };
}
const rowCount = (h, key) => h.db.raw.prepare("SELECT COUNT(*) AS n FROM settled_payments WHERE key = ?").get(key).n;

test("review 2/3: pending row + payment on chain after a busy history: recovered as settled; not on chain after the window: expired; unproven: pending", async () => {
  let t0 = NOW_S() - 100;
  let h = settleHarness({ seed: true, ageS: 100, history: [...filler(100, t0 + 700), OURS(t0 + 5)] });
  let { r, key } = await h.run();
  assert.equal(r.ok, true, r.reason); assert.equal(r.settle.transaction, FX.settled_tx_signature); assert.equal(r.settle.payer, FX.payer);
  assert.equal(h.db.raw.prepare("SELECT state FROM settled_payments WHERE key = ?").get(key).state, "settled"); assert.equal(h.fac.length, 0, "no facilitator call: recovered from chain");
  t0 = NOW_S() - 700;
  h = settleHarness({ seed: true, ageS: 700, history: filler(5, t0 - 5000), valid: false }); ({ r, key } = await h.run());
  assert.equal(r.expired, true); assert.equal(r.reason, SVM_PENDING_EXPIRED); assert.equal(rowCount(h, key), 0);
  h = settleHarness({ seed: true, ageS: 700, history: filler(500, NOW_S() + 5), valid: false }); ({ r, key } = await h.run());
  assert.equal(r.pending, true, "busy payer past the page cap stays pending, never expired"); assert.equal(rowCount(h, key), 1);
  h = settleHarness({ seed: true, ageS: 700, rpcFail: true }); ({ r, key } = await h.run());
  assert.equal(r.pending, true); assert.equal(rowCount(h, key), 1);
});

test("review 4: uncertain settle + the transaction landed but FAILED on chain: released with 'nothing was charged', never pending", async () => {
  const h = settleHarness({ settle: "timeout", history: [OURS(NOW_S() + 2, { err: { InstructionError: [2, { Custom: 1 }] } })] });
  const { r, key } = await h.run();
  assert.deepEqual(h.fac, ["/verify", "/settle"]);
  assert.equal(r.ok, false); assert.equal(r.pending, undefined); assert.equal(r.reason, SVM_TX_FAILED); assert.match(r.reason, /nothing was charged/);
  assert.equal(rowCount(h, key), 0, "the pending row is released");
  // sanity: the same uncertain settle where the tx landed fine is recovered as paid; unknown stays pending
  let h2 = settleHarness({ settle: "timeout", history: [OURS(NOW_S() + 2)] }); let o = await h2.run();
  assert.equal(o.r.ok, true); assert.equal(o.r.recovered, true); assert.equal(o.r.settle.transaction, FX.settled_tx_signature);
  h2 = settleHarness({ settle: "timeout", history: [] }); o = await h2.run();
  assert.equal(o.r.pending, true); assert.equal(rowCount(h2, o.key), 1);
});
