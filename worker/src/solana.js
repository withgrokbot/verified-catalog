// Solana USDC as a second x402 `accepts` option (SVM "exact" scheme, x402 v2), next to Base USDC.
// OFF unless configured. With SOLANA_PAY unset (the default) nothing here runs and every 402 is byte-identical to 0.80.0.
//   SOLANA_PAY            "devnet" | "mainnet"; anything else = off. Mainnet enable needs owner approval.
//   SOLANA_PAY_TO         the brand Solana wallet (base58 public address). Set as a var or secret; never hardcoded here.
//                         Missing or malformed = off (fail closed). Its USDC token account must already exist.
//   SOLANA_FACILITATOR_URL optional; default PayAI (https://facilitator.payai.network, /supported lists
//                         solana:5eykt4... and solana:EtWTRA... with scheme exact).
//   SOLANA_FEE_PAYER      optional; the facilitator's fee-payer address (extra.feePayer). Default = PayAI's published fee
//                         payer for the network. A non-PayAI facilitator without SOLANA_FEE_PAYER = off.
//   SOLANA_PAY_ROUTES     optional comma list of paths that advertise the option; default the paid spot-check only.
// The buyer signs a partially-signed SPL TransferChecked; the facilitator co-signs as fee payer and broadcasts it, so
// the brand wallet needs no SOL for fees. Amount = the route's USDC price (USDC has 6 decimals on both chains).
export const SVM_NETWORKS = Object.freeze({ devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
export const SVM_USDC = Object.freeze({ devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" });
export const PAYAI_URL = "https://facilitator.payai.network";
// PayAI /supported (2026-12-08): extra.feePayer per network (also listed under signers["solana:*"]).
export const PAYAI_SVM_FEE_PAYER = Object.freeze({ devnet: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4", mainnet: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww" });
export const SVM_DEFAULT_ROUTES = Object.freeze(["/v1/products/endpoint-spot-check"]);
// A Solana address is base58 of exactly 32 bytes ("1" is a leading zero byte, so 32-44 characters is not enough).
export const isBase58Addr = (v) => { const d = base58Decode(String(v ?? "")); return !!d && d.length === 32; };
const isPayai = (u) => { try { return /(^|\.)payai\.network$/.test(new URL(u).hostname); } catch (_) { return false; } };

// The Solana config, or null when off / incomplete. Pure: reads env only.
export function solanaCfg(env = {}) {
  const mode = String(env.SOLANA_PAY || "").trim().toLowerCase();
  if (mode !== "devnet" && mode !== "mainnet") return null;
  const payTo = String(env.SOLANA_PAY_TO || "").trim();
  if (!isBase58Addr(payTo)) return null;
  const facilitator = String(env.SOLANA_FACILITATOR_URL || PAYAI_URL).trim().replace(/\/+$/, "");
  if (!/^https:\/\//.test(facilitator)) return null;
  const fpEnv = String(env.SOLANA_FEE_PAYER || "").trim();
  const feePayer = isBase58Addr(fpEnv) ? fpEnv : isPayai(facilitator) ? PAYAI_SVM_FEE_PAYER[mode] : "";
  if (!feePayer) return null;
  const routes = String(env.SOLANA_PAY_ROUTES || "").split(",").map((s) => s.trim()).filter((s) => s.startsWith("/"));
  return Object.freeze({
    mode,
    network: SVM_NETWORKS[mode],
    asset: SVM_USDC[mode],
    payTo,
    feePayer,
    facilitator,
    rpcUrl: /^https:\/\//.test(String(env.SOLANA_RPC_URL || "").trim()) ? String(env.SOLANA_RPC_URL).trim() : SVM_RPC[mode],
    routes: Object.freeze(routes.length ? routes : [...SVM_DEFAULT_ROUTES]),
    label: mode === "mainnet" ? "Solana" : "Solana Devnet",
    explorerTx: (sig) => "https://explorer.solana.com/tx/" + encodeURIComponent(String(sig || "")) + (mode === "devnet" ? "?cluster=devnet" : ""),
  });
}
const pathOf = (u) => { try { return new URL(String(u)).pathname; } catch (_) { return ""; } };
// The Solana config when this resource advertises/accepts it, else null.
export function solanaFor(c, resourceUrl) {
  const s = c && typeof c.solana === "function" ? c.solana() : null;
  if (!s) return null;
  return s.routes.includes(pathOf(resourceUrl)) ? s : null;
}
// x402 v2 PaymentRequirements for the SVM exact scheme (same amount as the Base option).
export function svmRequirements(c, s) {
  return { scheme: "exact", network: s.network, amount: String(c.priceAtomic), asset: s.asset, payTo: s.payTo, maxTimeoutSeconds: 300, extra: { feePayer: s.feePayer } };
}
// Is this payload aimed at the Solana option (by its accepted network)?
export const isSvmPayload = (payload) => /^solana:/i.test(String((payload && payload.accepted && payload.accepted.network) || (payload && payload.network) || ""));
// "" when the SVM payload matches our terms exactly; otherwise a refusal reason. Strict: v2, exact, network, amount,
// asset (mint) and payTo all case-sensitive; a base64 transaction must be present. The facilitator then checks the
// transaction itself (single TransferChecked of that mint/amount to payTo's token account, fee payer not a signer of funds).
export function checkSvmPayload(payload, c, s) {
  if (!s) return `unsupported scheme or network (exact on ${c.network} only)`;
  if (Number(payload.x402Version || 1) !== 2) return "unsupported x402Version (Solana needs x402 v2)";
  const a = payload.accepted || {};
  if (a.scheme !== "exact" || a.network !== s.network) return `unsupported scheme or network (exact on ${c.network} or ${s.network} only)`;
  if (String(a.amount) !== String(c.priceAtomic)) return "amount does not match the price";
  if (String(a.payTo || "") !== s.payTo) return "payTo does not match";
  if (String(a.asset || "") !== s.asset) return `asset is not USDC on ${s.label}`;
  const tx = payload.payload && payload.payload.transaction;
  if (typeof tx !== "string" || !/^[A-Za-z0-9+/_-]{40,}={0,2}$/.test(tx.replace(/\s+/g, "")) || tx.length > 4096) return "payload.transaction is not a base64 Solana transaction";
  return "";
}
// The route config re-pointed at the Solana option: same price, Solana network/asset/payTo, its own facilitator,
// no CDP chain (CDP is Base-only here), and no EVM nonce lookup (chain state unknown = pending, never a 402).
export function solanaView(c, s) {
  return {
    ...c,
    network: s.network,
    asset: s.asset,
    payTo: s.payTo,
    v1Network: null,
    label: s.label,
    explorer: "https://explorer.solana.com",
    facilitator: s.facilitator,
    facilitatorChain: () => [],
    chainCheck: (q) => svmChainCheck({ svm: s }, q), // review fix: read-only devnet/mainnet RPC recheck of the buyer signature
    svm: s,
  };
}

// ---------------------------------------------------------------- review fixes: addresses, tx parsing, pending recheck
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
// Decode base58 to bytes, or null if a character is not in the alphabet.
export function base58Decode(str) {
  const s = String(str ?? "");
  if (!s) return null;
  const bytes = [0];
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch);
    if (v < 0) return null;
    let carry = v;
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 0xff; carry >>= 8; }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const out = new Uint8Array(zeros + (bytes.length === 1 && bytes[0] === 0 ? 0 : bytes.length));
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i];
  return out;
}
const b64ToBytes = (b64) => {
  const norm = String(b64 ?? "").replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  const bin = atob(norm + "=".repeat((4 - (norm.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
};
const bytesToB64 = (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const bytesToB58 = (u8) => {
  let zeros = 0; while (zeros < u8.length && u8[zeros] === 0) zeros++;
  const digits = [0];
  for (const b of u8) {
    let carry = b;
    for (let i = 0; i < digits.length; i++) { carry += digits[i] << 8; digits[i] = carry % 58; carry = Math.floor(carry / 58); }
    while (carry > 0) { digits.push(carry % 58); carry = Math.floor(carry / 58); }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) { if (i === digits.length - 1 && digits[i] === 0 && digits.length > 1) continue; out += B58_ALPHABET[digits[i]]; }
  return out;
};
// shortvec (compact-u16) length prefix
function readShortVec(b, o) {
  let val = 0, shift = 0;
  for (let i = 0; i < 3; i++) {
    if (o >= b.length) return null;
    const x = b[o++];
    val |= (x & 0x7f) << shift;
    if ((x & 0x80) === 0) return { val, next: o };
    shift += 7;
  }
  return null;
}
// Parse a base64 Solana wire transaction: signature slots, static account keys, recent blockhash, message bytes.
// Returns null if it is not a well-formed transaction.
export function parseSvmTransaction(b64) {
  let b;
  try { b = b64ToBytes(b64); } catch (_) { return null; }
  const n = readShortVec(b, 0);
  if (!n || n.val < 1 || n.val > 16) return null;
  let o = n.next;
  if (o + 64 * n.val >= b.length) return null;
  const signatures = [];
  for (let i = 0; i < n.val; i++) signatures.push(b.slice(o + 64 * i, o + 64 * (i + 1)));
  o += 64 * n.val;
  const message = b.slice(o);
  let mo = 0, version = "legacy";
  if (message[0] & 0x80) { version = message[0] & 0x7f; mo = 1; }
  if (mo + 3 > message.length) return null;
  const numSigners = message[mo];
  mo += 3;
  const k = readShortVec(message, mo);
  if (!k || k.val < 1) return null;
  mo = k.next;
  if (mo + 32 * k.val + 32 > message.length) return null;
  const keys = [];
  for (let i = 0; i < k.val; i++) keys.push(bytesToB58(message.slice(mo + 32 * i, mo + 32 * (i + 1))));
  mo += 32 * k.val;
  const blockhash = bytesToB58(message.slice(mo, mo + 32));
  const isZero = (s) => s.every((x) => x === 0);
  // signer i's signature is signatures[i]; signer 0 is the fee payer (the facilitator), empty until it co-signs.
  const signers = keys.slice(0, numSigners).map((address, i) => ({ address, signature: signatures[i] && !isZero(signatures[i]) ? bytesToB58(signatures[i]) : null }));
  return { version, signatures: signatures.map((s) => (isZero(s) ? null : bytesToB58(s))), signers, feePayer: keys[0], keys, blockhash, messageB64: bytesToB64(message) };
}
const sha256Hex = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
// Identity of a Solana payment for idempotency. Two encodings of the same signed transaction (base64 vs base64url,
// padding, whitespace) and a copy whose bytes differ only in the fee-payer signature slot share one identity: the message
// plus the non-fee-payer signatures (the buyer's signature over that message). Unparseable = the raw string.
export async function svmTxIdentity(c, txB64) {
  const p = parseSvmTransaction(txB64);
  if (!p) return "raw:" + String(txB64 ?? "");
  const buyerSigs = p.signatures.slice(1).filter(Boolean);
  const allSigs = p.signatures.filter(Boolean);
  const sigPart = buyerSigs.length ? buyerSigs.join(",") : "nosig:" + allSigs.join(",");
  return "tx:" + (await sha256Hex(p.messageB64)) + "|" + sigPart;
}
// Solana pending window: a Solana payment whose settle answer was lost stays "pending" (503) for at most this long after
// its pending row was written. A blockhash lives ~60-90 s, so after 180 s a transaction that is not on chain can never land.
export const SVM_PENDING_WINDOW_S = 180;
const SVM_RPC = Object.freeze({ devnet: "https://api.devnet.solana.com", mainnet: "https://api.mainnet-beta.solana.com" });
async function rpc(url, method, params, fetchImpl) {
  const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("rpc " + r.status);
  const j = await r.json();
  if (j.error) throw new Error("rpc error");
  return j.result;
}
// Read-only recheck of a Solana payment after its settle answer was lost. The on-chain transaction id is the fee payer's
// signature, which the buyer's copy does not carry, so look up the buyer's recent transactions (getSignaturesForAddress on
// the buyer signer) and compare each one's non-fee-payer signatures with the buyer's signature in this payload.
// Then, only once the pending window has passed: if the transaction's blockhash is no longer valid it can never land, so
// the payment expired (nothing was charged) -> retryable. Otherwise unknown (stay pending).
export async function svmChainCheck(c, q, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const s = c && c.svm;
  if (!s || !q || !q.tx) return { unknown: true };
  const p = parseSvmTransaction(q.tx);
  const buyer = p && p.signers.slice(1).find((x) => x.signature);
  if (!buyer) return { unknown: true };
  const url = String(s.rpcUrl || SVM_RPC[s.mode] || SVM_RPC.mainnet);
  try {
    const sigs = await rpc(url, "getSignaturesForAddress", [buyer.address, { limit: 25 }], fetchImpl);
    for (const e of Array.isArray(sigs) ? sigs : []) {
      const t = await rpc(url, "getTransaction", [e.signature, { encoding: "base64", maxSupportedTransactionVersion: 1 }], fetchImpl);
      const raw = t && Array.isArray(t.transaction) ? t.transaction[0] : null;
      const on = raw ? parseSvmTransaction(raw) : null;
      // the buyer signature must match AND the message must be the same (a signature is over the message)
      if (!on || !on.signatures.slice(1).includes(buyer.signature) || on.messageB64 !== p.messageB64) continue;
      if (!on.signatures[0]) continue; // no fee-payer signature: not a landed transaction
      if (e.err == null && (!t.meta || t.meta.err == null)) return { settled: true, tx: e.signature, payer: buyer.address };
      return { failed: true }; // landed but failed: nothing was transferred
    }
  } catch (_) { return { unknown: true }; }
  const ageS = (now - Date.parse(q.pending_since || "")) / 1000;
  if (!Number.isFinite(ageS) || ageS < SVM_PENDING_WINDOW_S) return { unknown: true };
  try {
    const v = await rpc(url, "isBlockhashValid", [p.blockhash, { commitment: "confirmed" }], fetchImpl);
    if (v && v.value === false) return { expired: true };
  } catch (_) { /* stay unknown */ }
  return { unknown: true };
}
