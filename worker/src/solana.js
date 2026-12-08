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
  if (!parseSvmTransaction(tx)) return "payload.transaction is not a well-formed Solana transaction (legacy or v0, no trailing bytes)";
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
    chainCheck: (q) => svmChainCheck({ svm: s, priceAtomic: c.priceAtomic }, q), // read-only RPC recheck of the buyer signature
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
// Parse a base64 Solana wire transaction (legacy or v0 only): signature slots, static account keys, recent blockhash,
// instructions, and the message bytes. The WHOLE buffer must be consumed: a message with bytes left over, a signature
// count that differs from the header, or an index out of range is not a transaction (null). Returns null on any of these.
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
  if (version !== "legacy" && version !== 0) return null; // v1 and later layouts are not parsed (this option advertises none)
  if (mo + 3 > message.length) return null;
  const numSigners = message[mo];
  if (numSigners !== n.val) return null;
  mo += 3;
  const k = readShortVec(message, mo);
  if (!k || k.val < numSigners || k.val > 64) return null;
  mo = k.next;
  if (mo + 32 * k.val + 32 > message.length) return null;
  const keys = [];
  for (let i = 0; i < k.val; i++) keys.push(bytesToB58(message.slice(mo + 32 * i, mo + 32 * (i + 1))));
  mo += 32 * k.val;
  const blockhash = bytesToB58(message.slice(mo, mo + 32));
  mo += 32;
  const ni = readShortVec(message, mo);
  if (!ni || ni.val > 64) return null;
  mo = ni.next;
  const instructions = [];
  for (let i = 0; i < ni.val; i++) {
    if (mo >= message.length) return null;
    const programIdIndex = message[mo++];
    const na = readShortVec(message, mo); if (!na) return null; mo = na.next;
    if (mo + na.val > message.length) return null;
    const accounts = [...message.slice(mo, mo + na.val)]; mo += na.val;
    const nd = readShortVec(message, mo); if (!nd) return null; mo = nd.next;
    if (mo + nd.val > message.length) return null;
    const data = message.slice(mo, mo + nd.val); mo += nd.val;
    instructions.push({ programIdIndex, accounts, data });
  }
  let lookups = 0;
  if (version === 0) {
    const nl = readShortVec(message, mo); if (!nl || nl.val > 16) return null; mo = nl.next;
    for (let i = 0; i < nl.val; i++) {
      if (mo + 32 > message.length) return null; mo += 32;
      for (let j = 0; j < 2; j++) { const x = readShortVec(message, mo); if (!x) return null; mo = x.next; if (mo + x.val > message.length) return null; mo += x.val; }
    }
    lookups = nl.val;
  }
  if (mo !== message.length) return null; // trailing bytes
  const isZero = (x) => x.every((y) => y === 0);
  // signer i's signature is signatures[i]; signer 0 is the fee payer (the facilitator), empty until it co-signs.
  const signers = keys.slice(0, numSigners).map((address, i) => ({ address, signature: signatures[i] && !isZero(signatures[i]) ? bytesToB58(signatures[i]) : null }));
  return { version, signatures: signatures.map((x) => (isZero(x) ? null : bytesToB58(x))), signers, feePayer: keys[0], keys, blockhash, instructions, lookups, messageB64: bytesToB64(message) };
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
// ---------------------------------------------------------------- pending recheck (read-only RPC)
// Solana pending window: a Solana payment whose settle answer was lost stays "pending" (503) for at least this long after
// its pending row was written. A blockhash lives ~60-90 s, so after 180 s a transaction that is not on chain can never land.
export const SVM_PENDING_WINDOW_S = 180;
// Caps per retry (all RPC is read-only): at most `maxPages` history pages of `pageLimit` signatures, at most `maxTxFetch`
// getTransaction calls (batches of `batch`), one isBlockhashValid, and `budgetMs` of wall time in total (each call is
// also cut at `callTimeoutMs`). Worst case 4 + 16 + 1 = 21 calls but never more than the budget. Hitting any cap before the
// history has been read back past the pending row means "unknown" (stay pending), never "expired".
export const SVM_RECHECK = Object.freeze({ maxPages: 4, pageLimit: 100, maxTxFetch: 16, batch: 4, budgetMs: 6000, callTimeoutMs: 3000, slackS: 60 });
const SVM_RPC = Object.freeze({ devnet: "https://api.devnet.solana.com", mainnet: "https://api.mainnet-beta.solana.com" });
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

// ed25519 curve membership (for PDA derivation): y from the 32 bytes (sign bit cleared), x^2 = (y^2-1)/(d*y^2+1) must be a square.
const P25519 = (1n << 255n) - 19n;
const modpow = (b, e, m) => { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; };
const D25519 = ((P25519 - 121665n) * modpow(121666n, P25519 - 2n, P25519)) % P25519;
function onCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y %= P25519;
  const y2 = (y * y) % P25519;
  const u = (y2 - 1n + P25519) % P25519, v = (D25519 * y2 + 1n) % P25519;
  if (v === 0n) return false;
  const x2 = (u * modpow(v, P25519 - 2n, P25519)) % P25519;
  if (x2 === 0n) return true;
  return modpow(x2, (P25519 - 1n) / 2n, P25519) === 1n;
}
// The classic-Token associated token account address of (owner, mint): findProgramAddress([owner, TOKEN, mint], ATA_PROGRAM).
export async function deriveAta(ownerB58, mintB58) {
  const seeds = [base58Decode(ownerB58), base58Decode(TOKEN_PROGRAM), base58Decode(mintB58)];
  const prog = base58Decode(ATA_PROGRAM), tail = new TextEncoder().encode("ProgramDerivedAddress");
  if (seeds.some((x) => !x || x.length !== 32) || !prog) return null;
  for (let bump = 255; bump >= 0; bump--) {
    const buf = new Uint8Array(96 + 1 + 32 + tail.length);
    buf.set(seeds[0], 0); buf.set(seeds[1], 32); buf.set(seeds[2], 64); buf[96] = bump; buf.set(prog, 97); buf.set(tail, 129);
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    if (!onCurve(h)) return bytesToB58(h);
  }
  return null;
}
const u64le = (u8, o) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(u8[o + i]); return v; };
// Does this parsed transaction pay exactly our terms? Fee payer = the facilitator's fee payer; exactly one SPL
// TransferChecked (classic Token program, 6 decimals) of `amount` of `mint` from the buyer's own authority to payTo's
// associated token account; every other instruction is compute-budget, memo or create-ATA. Static account keys only.
export async function svmMatchesTerms(p, { feePayer, mint, amount, payTo }) {
  if (!p || p.lookups > 0 || p.feePayer !== feePayer) return false;
  const buyer = p.signers[1] && p.signers[1].address;
  const dest = await deriveAta(payTo, mint);
  if (!buyer || !dest) return false;
  let transfers = 0;
  for (const ix of p.instructions) {
    const prog = p.keys[ix.programIdIndex];
    if (prog === COMPUTE_BUDGET_PROGRAM || prog === MEMO_PROGRAM || prog === ATA_PROGRAM) continue;
    if (prog !== TOKEN_PROGRAM || ix.data.length !== 10 || ix.data[0] !== 12 || ix.accounts.length < 4) return false;
    const [src, m, dst, auth] = ix.accounts.map((i) => p.keys[i]);
    if (m !== mint || dst !== dest || auth !== buyer || !src || ix.data[9] !== 6 || u64le(ix.data, 1) !== BigInt(amount)) return false;
    transfers++;
  }
  return transfers === 1;
}

// Read-only recheck of a Solana payment after its settle answer was lost.
//  - The on-chain transaction id is the fee payer's signature, which the buyer's copy does not carry, so the buyer signer's
//    history is read (getSignaturesForAddress, newest first, paged back with `before` until it is older than the pending
//    row minus slackS). Only entries timed between that point and 300 s after the pending row can be this payment (a
//    blockhash lives ~90 s), so a busy payer's newer traffic is skipped without a fetch. Each candidate is fetched and
//    compared: same message, same buyer signature, a fee-payer signature.
//  - The payload must itself match our terms (fee payer, single TransferChecked of the mint/amount to payTo's ATA);
//    otherwise nothing is concluded (unknown).
//  - Found and succeeded -> settled. Found and failed on chain -> failed (nothing moved). Not found -> `expired` ONLY when
//    absence is proven: the history was read back past the pending row without hitting a cap or error, the pending window
//    has passed, and the blockhash is no longer valid. Anything else is unknown (the row stays pending).
export async function svmChainCheck(c, q, { fetchImpl = globalThis.fetch, now = Date.now(), clock = () => Date.now() } = {}) {
  const s = c && c.svm;
  if (!s || !q || !q.tx) return { unknown: true };
  const p = parseSvmTransaction(q.tx);
  const buyer = p && p.signers.slice(1).find((x) => x.signature);
  if (!buyer) return { unknown: true };
  if (!(await svmMatchesTerms(p, { feePayer: s.feePayer, mint: s.asset, amount: c.priceAtomic, payTo: s.payTo }))) return { unknown: true };
  const K = SVM_RECHECK, url = String(s.rpcUrl || SVM_RPC[s.mode] || SVM_RPC.mainnet);
  const deadline = clock() + K.budgetMs;
  const call = async (method, params) => {
    const left = deadline - clock();
    if (left <= 0) throw new Error("budget");
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(Math.min(K.callTimeoutMs, left)) });
    if (!r.ok) throw new Error("rpc " + r.status);
    const j = await r.json();
    if (j.error) throw new Error("rpc error");
    return j.result;
  };
  const createdMs = Date.parse(q.pending_since || "");
  const horizonMs = createdMs - K.slackS * 1000; // a payment can't land before its pending row existed (minus clock skew)
  const ceilingMs = createdMs + 300 * 1000; // ...nor later than its blockhash lives (~90 s; 300 s is generous)
  let complete = false;
  try {
    // 1. page the buyer's history back past the pending row
    const cands = [];
    let before;
    for (let page = 0; page < K.maxPages && !complete; page++) {
      const res = await call("getSignaturesForAddress", [buyer.address, { limit: K.pageLimit, commitment: "confirmed", ...(before ? { before } : {}) }]);
      const list = Array.isArray(res) ? res : [];
      for (const e of list) if (e.blockTime == null || !Number.isFinite(horizonMs) || (e.blockTime * 1000 >= horizonMs && e.blockTime * 1000 <= ceilingMs)) cands.push(e);
      const last = list[list.length - 1];
      if (!last || list.length < K.pageLimit) complete = true; // history exhausted
      else if (Number.isFinite(horizonMs) && last.blockTime != null && last.blockTime * 1000 < horizonMs) complete = true; // read back past the pending row
      else before = last.signature;
    }
    // 2. fetch candidates (newest first), bounded
    let truncated = cands.length > K.maxTxFetch;
    const todo = cands.slice(0, K.maxTxFetch);
    for (let i = 0; i < todo.length; i += K.batch) {
      const got = await Promise.all(todo.slice(i, i + K.batch).map(async (e) => ({ e, t: await call("getTransaction", [e.signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]) })));
      for (const { e, t } of got) {
        const raw = t && Array.isArray(t.transaction) ? t.transaction[0] : null;
        const on = raw ? parseSvmTransaction(raw) : null;
        // the buyer signature must match AND the message must be the same (a signature is over the message); the
        // transaction id is the fee payer's signature and must be present and equal to the listed signature
        if (!on || on.messageB64 !== p.messageB64 || !on.signatures.slice(1).includes(buyer.signature) || !on.signatures[0] || on.signatures[0] !== e.signature) continue;
        if (e.err == null && (!t.meta || t.meta.err == null)) return { settled: true, tx: e.signature, payer: buyer.address };
        return { failed: true }; // landed but failed: nothing was transferred
      }
    }
    if (!complete || truncated) return { unknown: true };
    // 3. absence proven? the pending window passed AND the blockhash is dead
    const ageS = (now - createdMs) / 1000;
    if (!Number.isFinite(ageS) || ageS < SVM_PENDING_WINDOW_S) return { unknown: true };
    const v = await call("isBlockhashValid", [p.blockhash, { commitment: "confirmed" }]);
    if (v && v.value === false) return { expired: true };
  } catch (_) { /* rpc error, timeout or budget: stay pending */ }
  return { unknown: true };
}
