// Phase 1 self-serve: API keys (POST /v1/keys, email-verified like /v1/render/keys) and prepaid check credits
// (POST /v1/credits/topup: one x402 USDC payment of $1 = 100 checks, $0.01/check), plus POST /v1/checks/batch
// (up to 20 URLs, answered only from stored probes/receipts, never a live probe).
// OFF by default: every route here is 404 and the spot-check 402 body is unchanged unless SELF_SERVE = "1".
// Needs migration 0037 (local only in this PR; needs owner deploy OK).
// Keys reuse the hosted.js key format and hash: 402x_live_<8 hex id>_<43 char secret>, sha256(pepper ":" secret),
// sent as Authorization: Bearer <key> or x-402xagent-key. Self-serve keys live in selfserve_keys, NOT in integrators,
// so the invoice-billed hosted path (1,000 free, then invoiced) never picks them up.
import { hostedKeyFrom, keyHash, KEY_RE } from "./hosted.js";
import { checkEmail, emailOn } from "./render.js";
import { cfg, takeFree, decodePaymentHeader, checkPayload, verifyAndSettle, paymentRequirements, probeKeyHash, publicReceipt, quotaKey, spotCfg } from "./lib.js";
import { assertSafeUrl, API_ORIGIN, CANON_ORIGIN, SPOT_QUOTA_COUNTER } from "./spotcheck.js";

export const KEYS_PATH = "/v1/keys";
export const KEYS_VERIFY_PATH = "/v1/keys/verify";
export const TOPUP_PATH = "/v1/credits/topup";
export const CREDITS_PATH = "/v1/credits";
export const BATCH_PATH = "/v1/checks/batch";
export const PACK_PRICE_ATOMIC = "1000000"; // $1.00 USDC
export const PACK_CREDITS = 100;
export const BATCH_MAX = 20;
export const VERIFY_TTL_S = 30 * 60;
export const SIGNUPS_PER_NET_DAY = 3;
export const KEY_PER_MIN = 120;

export const selfServeOn = (env) => String((env && env.SELF_SERVE) || "") === "1";
const pepper = (env) => String((env && (env.HOSTED_KEY_PEPPER || env.CLIENT_SALT)) || "");
const DOCS = CANON_ORIGIN + "/docs#self-serve";

const J = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE", "cache-control": "no-store", ...extra } });
const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const H = (body, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>402xAgent API key</title><body style="font:16px system-ui;max-width:640px;margin:3em auto">${body}</body>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const rand = (n) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return b; };
const emailHash = (env, email) => sha(pepper(env) + "|ss-email|" + email);
const tokenHash = (env, t) => sha(pepper(env) + "|ss-verify|" + t);
const changes = (r) => Number((r && r.meta && r.meta.changes) || 0);
const secs = (now) => Math.floor(now.getTime() / 1000);

async function readBody(req, max) {
  if (Number(req.headers.get("content-length") || 0) > max) return { error: "too_large" };
  if (!req.body) return { text: "" };
  const rd = req.body.getReader(); const chunks = []; let n = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.byteLength; if (n > max) { try { rd.cancel(); } catch (_) {} return { error: "too_large" }; } chunks.push(value); }
  const u8 = new Uint8Array(n); let o = 0; for (const c of chunks) { u8.set(c, o); o += c.length; }
  return { text: new TextDecoder().decode(u8) };
}
async function netKey(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "";
  const pre = ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip.split(".").slice(0, 3).join(".");
  return (await sha(`${env.CLIENT_SALT || "unsalted-dev"}|selfserve|${pre}`)).slice(0, 32);
}
const storeReady = (env) => !!(env.RECEIPTS_DB && pepper(env));

// ---------- keys ----------
/** null: no key header. Otherwise {ok:true, key} | {ok:false, status, body}. Only self-serve keys are looked up here. */
export async function loadSelfServeKey(env, req) {
  const raw = hostedKeyFrom(req);
  if (raw == null) return null;
  const m = KEY_RE.exec(raw);
  if (!m || !storeReady(env)) return { ok: false, status: 401, body: { error: "API key not recognised", code: "bad_key" }, unknown: true };
  let row;
  try {
    row = await env.RECEIPTS_DB.prepare("SELECT id, key_hash, status, credits FROM selfserve_keys WHERE id = ?").bind(m[1]).first();
  } catch (_) {
    return { ok: false, status: 503, body: { error: "key store unavailable; retry shortly", code: "keys_unavailable" }, unknown: true };
  }
  if (!row) return { ok: false, status: 401, body: { error: "API key not recognised", code: "bad_key" }, unknown: true };
  const h = await keyHash(pepper(env), m[2]);
  let diff = h.length === String(row.key_hash).length ? 0 : 1;
  for (let i = 0; i < h.length && i < String(row.key_hash).length; i++) diff |= h.charCodeAt(i) ^ String(row.key_hash).charCodeAt(i);
  if (diff) return { ok: false, status: 401, body: { error: "API key not recognised", code: "bad_key" } };
  if (row.status !== "active") return { ok: false, status: 401, body: { error: "this API key is " + String(row.status), code: "key_" + String(row.status) } };
  return { ok: true, key: { id: row.id, credits: Number(row.credits || 0) } };
}

export async function balanceOf(env, id) {
  const r = await env.RECEIPTS_DB.prepare("SELECT credits FROM selfserve_keys WHERE id = ?").bind(id).first();
  return Number((r && r.credits) || 0);
}

/** Atomic debit of n credits: succeeds only if the balance covers n (guarded UPDATE). Returns the new balance or null. */
export async function debitCredits(env, id, n, product, now = new Date()) {
  if (!(n > 0)) return balanceOf(env, id);
  const r = await env.RECEIPTS_DB.prepare("UPDATE selfserve_keys SET credits = credits - ?1, updated_at = ?2 WHERE id = ?3 AND credits >= ?1 AND status = 'active'").bind(n, secs(now), id).run();
  if (!changes(r)) return null;
  try { await env.RECEIPTS_DB.prepare("INSERT INTO prepaid_debits (id, key_id, credits, product, created_at) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id, n, product, now.toISOString()).run(); } catch (_) {}
  return balanceOf(env, id);
}

const SENT = { status: "check_your_email", note: "If this address can get a key, a one-time link is on its way. It expires in 30 minutes. The key is issued only when the link is confirmed." };

function signupMail(to, from, link) {
  return { to, from: { email: from, name: "402xAgent" }, subject: "Confirm your 402xAgent API key",
    text: `Someone (hopefully you) asked for a 402xAgent API key for this address.\n\nTo confirm, open this link within 30 minutes and press the button:\n${link}\n\nIf you didn't ask for this, ignore this email. No key is created unless the link is confirmed.\n\n402xAgent - https://402xagent.com` };
}

/** POST /v1/keys {email}: stores a pending signup and emails a one-time link. Same answer whether or not a key exists. */
export async function handleKeysSignup(req, env, url, opts = {}) {
  if (req.method !== "POST") return J({ error: "method not allowed", usage: 'POST {"email": "you@example.com"}' }, 405, { allow: "POST" });
  if (!storeReady(env)) return J({ error: "key signup is not configured on this deployment", code: "signup_not_configured" }, 503);
  if (!emailOn(env)) return J({ error: "key signup is not configured on this deployment", code: "signup_not_configured" }, 503);
  const raw = await readBody(req, 4096);
  if (raw.error) return J({ error: "body too large" }, 413);
  let b = {}; try { b = raw.text ? JSON.parse(raw.text) : {}; } catch (_) { return J({ error: "body must be JSON {\"email\": ...}", code: "bad_json" }, 400); }
  const e = checkEmail(b && b.email);
  if (!e.ok) return J({ error: e.reason === "disposable_email" ? "disposable email addresses can't get a key; use a permanent address" : "a valid email is required", code: e.reason }, 400);
  const now = opts.now || new Date();
  if (!(await takeFree(env, "ss-signup:" + (await netKey(req, env)), SIGNUPS_PER_NET_DAY, now, "take", "ss-signup")).free) return J({ error: `at most ${SIGNUPS_PER_NET_DAY} key signups per network per day`, code: "signup_rate_limited" }, 429, { "retry-after": "3600" });
  const eh = await emailHash(env, e.email);
  if (await env.RECEIPTS_DB.prepare("SELECT 1 AS x FROM selfserve_keys WHERE email_hash = ?").bind(eh).first()) return J(SENT, 202);
  const t = secs(now); const token = b64u(rand(32));
  await env.RECEIPTS_DB.prepare("DELETE FROM selfserve_signups WHERE email_hash = ? OR expires_at <= ?").bind(eh, t).run();
  await env.RECEIPTS_DB.prepare("INSERT INTO selfserve_signups (token_hash, email_hash, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(await tokenHash(env, token), eh, t, t + VERIFY_TTL_S).run();
  const link = url.origin + KEYS_VERIFY_PATH + "?token=" + encodeURIComponent(token);
  if (emailOn(env)) {
    try { await env.RENDER_EMAIL.send(signupMail(e.email, String(env.RENDER_EMAIL_FROM), link)); }
    catch (_) {
      await env.RECEIPTS_DB.prepare("DELETE FROM selfserve_signups WHERE email_hash = ?").bind(eh).run();
      return J({ error: "could not send the verification email, try again later", code: "email_send_failed" }, 502);
    }
  }
  return J(SENT, 202);
}

/** GET shows a confirm button (mail scanners that prefetch links don't redeem); POST redeems once and issues the key. */
export async function handleKeysVerify(req, env, url, opts = {}) {
  if (!storeReady(env)) return J({ error: "key signup is not configured on this deployment", code: "signup_not_configured" }, 503);
  let token = url.searchParams.get("token") || "";
  if (req.method === "GET" || req.method === "HEAD") {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return H("<p>This link is not valid.</p>", 400);
    return H(`<h1>Get your 402xAgent API key</h1><form method="post" action="${KEYS_VERIFY_PATH}"><input type="hidden" name="token" value="${esc(token)}"><button type="submit">Confirm my email and show my key</button></form>`);
  }
  if (req.method !== "POST") return J({ error: "method not allowed" }, 405, { allow: "GET, POST" });
  const raw = await readBody(req, 4096);
  if (!token) { const ct = req.headers.get("content-type") || ""; try { token = ct.includes("json") ? String(JSON.parse(raw.text).token || "") : new URLSearchParams(raw.text).get("token") || ""; } catch (_) { token = ""; } }
  const wantJson = /json/.test(req.headers.get("accept") || "") || /json/.test(req.headers.get("content-type") || "");
  const bad = (msg) => wantJson ? J({ error: msg, code: "invalid_or_expired_token" }, 400) : H(`<p>${esc(msg)}</p>`, 400);
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return bad("This link is not valid.");
  const now = opts.now || new Date(); const t = secs(now);
  const th = await tokenHash(env, token);
  const used = await env.RECEIPTS_DB.prepare("UPDATE selfserve_signups SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(t, th, t).run();
  if (!changes(used)) return bad("This link has expired or was already used. Ask for a new one.");
  const row = await env.RECEIPTS_DB.prepare("SELECT email_hash FROM selfserve_signups WHERE token_hash = ?").bind(th).first();
  await env.RECEIPTS_DB.prepare("DELETE FROM selfserve_signups WHERE token_hash = ?").bind(th).run();
  if (!row) return bad("This link is not valid.");
  if (await env.RECEIPTS_DB.prepare("SELECT 1 AS x FROM selfserve_keys WHERE email_hash = ?").bind(row.email_hash).first()) return bad("A key already exists for this email.");
  const id = hex(rand(4)); const secret = b64u(rand(32));
  const key = `402x_live_${id}_${secret}`;
  try {
    await env.RECEIPTS_DB.prepare("INSERT INTO selfserve_keys (id, key_hash, email_hash, status, credits, created_at, updated_at) VALUES (?, ?, ?, 'active', 0, ?, ?)").bind(id, await keyHash(pepper(env), secret), row.email_hash, t, t).run();
  } catch (_) {
    return bad("A key already exists for this email.");
  }
  const body = { api_key: key, key_id: id, credits: 0, shown_once: true,
    how_to_use: "Send it as Authorization: Bearer <api_key> or x-402xagent-key.",
    top_up: { endpoint: "POST " + API_ORIGIN + TOPUP_PATH, price: "$1.00 USDC via x402 for 100 prepaid checks ($0.01/check)" },
    batch: "POST " + API_ORIGIN + BATCH_PATH + ' {"urls": [...]} (up to 20, cached results, 1 credit each)',
    note: "Shown once; we store only a hash." };
  if (wantJson) return J(body, 201);
  return H(`<h1>Your 402xAgent API key</h1><p><code style="font-size:1.1em;user-select:all">${esc(key)}</code></p><p>Shown once; we store only a hash.</p>`, 201);
}

// ---------- prepaid credits ----------
function topupCfg(env) {
  const c = cfg(env);
  return { ...c, priceAtomic: PACK_PRICE_ATOMIC, priceUsd: "1" };
}
function topup402(env, resourceUrl, error) {
  const c = topupCfg(env);
  return {
    x402Version: 2, error,
    resource: { url: resourceUrl, description: "402xAgent prepaid check credits: $1.00 USDC for 100 checks ($0.01/check), credited to your API key.", mimeType: "application/json" },
    accepts: [paymentRequirements(c, resourceUrl, 2, { paidPath: true, description: "402xAgent prepaid pack: 100 checks for $1.00 USDC." })],
    price_usd: "1", product: "prepaid-check-credits", credits: PACK_CREDITS,
    how_to_pay: "Retry the same request with your API key and a PAYMENT-SIGNATURE header (x402 v2; X-PAYMENT is also accepted) holding a signed USDC authorization for 1000000 atomic ($1.00) to payTo.",
  };
}
const payHeader = (req) => req.headers.get("payment-signature") || req.headers.get("x-payment") || "";

async function requireKey(env, req, now) {
  const k = await loadSelfServeKey(env, req);
  if (!k) return { res: J({ error: "send your API key as Authorization: Bearer 402x_live_... (get one: POST " + API_ORIGIN + KEYS_PATH + ")", code: "no_key" }, 401) };
  if (!k.ok) return { res: J(k.body, k.status) };
  const rl = await takeFree(env, "ss-key:" + k.key.id, KEY_PER_MIN, now, "take", "ss-min", now.toISOString().slice(0, 16));
  if (rl && rl.free === false) return { res: J({ error: `rate limit: ${KEY_PER_MIN} requests per minute per key`, code: "rate_limited" }, 429, { "retry-after": String(60 - now.getUTCSeconds()) }) };
  return { key: k.key };
}

/** POST /v1/credits/topup (API key). No payment: 402 quote for $1. With payment: verify + settle, then credit once. */
export async function handleTopup(req, env, url, opts = {}) {
  if (!["GET", "POST"].includes(req.method)) return J({ error: "method not allowed" }, 405, { allow: "GET, POST" });
  if (!storeReady(env)) return J({ error: "prepaid credits are not configured on this deployment", code: "credits_unavailable" }, 503);
  const now = opts.now || new Date();
  const a = await requireKey(env, req, now);
  if (a.res) return a.res;
  const resourceUrl = url.origin + TOPUP_PATH;
  const hdr = payHeader(req);
  if (!hdr) {
    const body = topup402(env, resourceUrl, "$1.00 USDC buys 100 prepaid checks ($0.01/check) for this API key.");
    return J({ ...body, key_id: a.key.id, credits_remaining: await balanceOf(env, a.key.id) }, 402, { "payment-required": b64e(body) });
  }
  const payload = decodePaymentHeader(hdr);
  const c = topupCfg(env);
  const fail = (msg) => { const body = topup402(env, resourceUrl, "payment rejected: " + msg); return J(body, 402, { "payment-required": b64e(body) }); };
  if (!payload) return fail("payment header is not valid base64 JSON x402 payload");
  const bad = checkPayload(payload, c);
  if (bad) return fail(bad);
  const r = await verifyAndSettle(c, payload, new URL(resourceUrl), { paidPath: true, description: "402xAgent prepaid pack: 100 checks", bind: { target: "prepaid-topup:" + a.key.id, method: "POST" } });
  if (!r.ok && r.reuse_refused) return J({ error: r.reason, code: "payment_already_used", credited: false }, 409);
  if (!r.ok && r.pending) return J({ error: r.reason, code: "payment_pending", credited: false }, 503, { "retry-after": "15" });
  if (!r.ok) return fail(r.reason);
  // Replay guard: the settlement key is unique per payment. Only the insert that creates the row credits the key.
  const payKey = r.key || (await sha("topup|" + String(((payload.payload || {}).authorization || {}).nonce || "") + "|" + String((payload.payload || {}).signature || "")));
  const ins = await env.RECEIPTS_DB.prepare("INSERT OR IGNORE INTO prepaid_topups (pay_key, key_id, credits, amount_atomic, created_at) VALUES (?, ?, ?, ?, ?)").bind(payKey, a.key.id, PACK_CREDITS, PACK_PRICE_ATOMIC, now.toISOString()).run();
  const credited = changes(ins) > 0;
  if (credited) await env.RECEIPTS_DB.prepare("UPDATE selfserve_keys SET credits = credits + ?, updated_at = ? WHERE id = ?").bind(PACK_CREDITS, secs(now), a.key.id).run();
  const enc = b64e(r.settle || {});
  return J({ credited, credits_added: credited ? PACK_CREDITS : 0, credits_remaining: await balanceOf(env, a.key.id), key_id: a.key.id,
    ...(credited ? {} : { note: "this payment was already credited; nothing was added again" }),
    paid: { amount_usd: "1", tx: (r.settle && r.settle.transaction) || null } }, 200, { "payment-response": enc, "x-payment-response": enc, ...(credited ? {} : { "x-402-replayed": "1" }) });
}
function b64e(o) { const bytes = new TextEncoder().encode(JSON.stringify(o)); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }

/** GET /v1/credits: balance for the API key. */
export async function handleCredits(req, env, now = new Date()) {
  if (!storeReady(env)) return J({ error: "prepaid credits are not configured on this deployment", code: "credits_unavailable" }, 503);
  const a = await requireKey(env, req, now);
  if (a.res) return a.res;
  return J({ key_id: a.key.id, credits_remaining: await balanceOf(env, a.key.id), top_up: "POST " + API_ORIGIN + TOPUP_PATH + " ($1.00 USDC = 100 checks)" });
}

// ---------- spot check with a prepaid key ----------
/** Called from the spot check before resolveHosted. null = not a self-serve key (existing behaviour unchanged). */
export async function prepaidSpot(env, req, now = new Date()) {
  if (!selfServeOn(env) || !env.RECEIPTS_DB) return null;
  const raw = hostedKeyFrom(req);
  if (raw == null) return null;
  const m = KEY_RE.exec(raw);
  if (!m) return null;
  let row = null;
  try { row = await env.RECEIPTS_DB.prepare("SELECT id FROM selfserve_keys WHERE id = ?").bind(m[1]).first(); } catch (_) { return null; }
  if (!row) return null; // a hosted integrator key or an unknown key: resolveHosted answers exactly as before
  const k = await loadSelfServeKey(env, req);
  if (!k.ok) return { response: J(k.body, k.status) };
  const rl = await takeFree(env, "ss-key:" + k.key.id, KEY_PER_MIN, now, "take", "ss-min", now.toISOString().slice(0, 16));
  if (rl && rl.free === false) return { response: J({ error: `rate limit: ${KEY_PER_MIN} checks per minute per key`, code: "rate_limited" }, 429, { "retry-after": String(60 - now.getUTCSeconds()) }) };
  return { key_id: k.key.id }; // the debit happens later, once the check is actually served (DNS/breaker answers stay free)
}
async function refundCreditUnused(env, id, now = new Date()) {
  try { await env.RECEIPTS_DB.prepare("UPDATE selfserve_keys SET credits = credits + 1, updated_at = ? WHERE id = ?").bind(secs(now), id).run(); } catch (_) {}
}

/** Extra field on the spot-check 402 body (only when SELF_SERVE = "1"). Small on purpose: the body stays under 4 KB. */
export function selfServeOffer() {
  return { self_serve: "key: POST /v1/keys {email}; prepaid: $1 = 100 checks ($0.01), POST /v1/credits/topup; batch: POST /v1/checks/batch" };
}

// ---------- batch ----------
/** POST /v1/checks/batch {urls:[..<=20]}. Stored probes/receipts only; never fetches a target. */
export async function handleBatch(req, env, opts = {}) {
  if (req.method !== "POST") return J({ error: 'method not allowed; POST {"urls": ["https://...", ...]}' }, 405, { allow: "POST" });
  if (!env.RECEIPTS_DB) return J({ error: "receipt store unavailable, try again shortly" }, 503);
  const raw = await readBody(req, 64 * 1024);
  if (raw.error) return J({ error: "body too large" }, 413);
  let b = null; try { b = JSON.parse(raw.text || "null"); } catch (_) { return J({ error: "body must be JSON {\"urls\": [...]}", code: "bad_json" }, 400); }
  const urls = b && Array.isArray(b.urls) ? b.urls : null;
  if (!urls) return J({ error: 'send {"urls": [1-' + BATCH_MAX + ' endpoint URLs]}', code: "urls_required" }, 400);
  if (urls.length === 0) return J({ error: "urls is empty; send 1-" + BATCH_MAX + " URLs", code: "urls_empty" }, 400);
  if (urls.length > BATCH_MAX) return J({ error: `at most ${BATCH_MAX} URLs per batch (got ${urls.length})`, code: "too_many_urls", max: BATCH_MAX }, 400);
  // optional max_age_s: stored results older than this are returned as stale and never charged
  let maxAge = null;
  if (b.max_age_s !== undefined && b.max_age_s !== null) {
    if (!(typeof b.max_age_s === "number" && Number.isInteger(b.max_age_s) && b.max_age_s > 0)) return J({ error: "max_age_s must be a positive integer (seconds)", code: "bad_max_age_s", field: "max_age_s" }, 400);
    maxAge = b.max_age_s;
  }
  const now = opts.now || new Date();

  // auth: prepaid API key, else the free daily allowance (1 free check per URL)
  let key = null;
  if (hostedKeyFrom(req) != null) {
    const a = await requireKey(env, req, now);
    if (a.res) {
      // not a self-serve key: maybe a hosted integrator key -> not supported on batch yet
      return a.res;
    }
    key = a.key;
  }
  const results = [];
  for (const u of urls) {
    const s = typeof u === "string" ? u.trim() : "";
    if (!s || s.length > 2000) { results.push({ url: u, status: "invalid", error: "url must be a string" }); continue; }
    const safe = await assertSafeUrl(s, opts.probeOpts || {});
    if (!safe.ok && !safe.dns_failed) { results.push({ url: s, status: "invalid", error: "ssrf_blocked", reason: safe.reason || null }); continue; }
    let row = null;
    try {
      const k = await probeKeyHash(s, "GET");
      // newest stored live/self-checked receipt for this URL (dry runs are never a result); no network call
      row = await env.RECEIPTS_DB.prepare("SELECT id, body, probed_at, created_at, check_type FROM spot_receipts WHERE norm_key = ? AND check_type != 'dry-run' ORDER BY COALESCE(probed_at, created_at) DESC LIMIT 1").bind(k).first();
    } catch (_) { row = null; }
    if (!row) { results.push({ url: s, status: "no_cached_result", charged: false, live_check: API_ORIGIN + "/v1/products/endpoint-spot-check?url=" + encodeURIComponent(s) }); continue; }
    let body = {}; try { body = await publicReceipt(env, JSON.parse(row.body)); } catch (_) { body = {}; }
    const probedAt = row.probed_at || (body.probe && body.probe.probed_at) || row.created_at;
    const ageS = Math.max(0, Math.round((now.getTime() - Date.parse(probedAt)) / 1000));
    if (maxAge !== null && !(Number.isFinite(ageS) && ageS <= maxAge)) {
      results.push({ url: s, status: "stale", charged: false, age_s: Number.isFinite(ageS) ? ageS : null, max_age_s: maxAge, receipt_id: row.id,
        live_check: API_ORIGIN + "/v1/products/endpoint-spot-check?url=" + encodeURIComponent(s) });
      continue;
    }
    results.push({ url: s, status: "ok", verdict: body.verdict ?? null, reason: body.reason ?? null, reason_code: body.reason_code ?? null,
      quoted_price_usd: body.quoted_price_usd ?? null, pay_to: body.pay_to ?? null, network: body.network ?? null,
      receipt_id: row.id, receipt_url: CANON_ORIGIN + "/v1/receipts/" + row.id, probed_at: probedAt, age_s: Number.isFinite(ageS) ? ageS : null,
      fresh: Number.isFinite(ageS) ? ageS <= 300 : false, source: "stored_receipt", charged: true });
  }
  const billable = results.filter((x) => x.charged).length;
  let access;
  if (key) {
    const left = await debitCredits(env, key.id, billable, "batch", now);
    if (left === null) {
      const body = topup402(env, API_ORIGIN + TOPUP_PATH, `this batch needs ${billable} prepaid credits and the key has ${await balanceOf(env, key.id)}; top up $1.00 USDC for 100 checks`);
      return J({ ...body, credits_needed: billable, credits_remaining: await balanceOf(env, key.id) }, 402, { "payment-required": b64e(body) });
    }
    access = { tier: "prepaid", key_id: key.id, credits_debited: billable, credits_remaining: left };
  } else {
    // free daily allowance: 1 free check per URL with a stored result (same counters as the single check)
    const spotFree = spotCfg(env).freePerDay;
    const qk = await quotaKey(req, { client: null }, env);
    const pk = await takeFree(env, qk, spotFree, now, "peek", SPOT_QUOTA_COUNTER);
    const remaining = pk.used === null || pk.used === undefined ? spotFree : Math.max(0, spotFree - pk.used);
    if (remaining < billable) {
      return J({ error: "this batch needs " + billable + " free checks and " + remaining + " remain today (" + spotFree + " per UTC day)", code: "free_quota_exhausted", free_remaining_today: remaining,
        ...selfServeOffer(), per_call: "$0.02 USDC per check via x402 on /v1/products/endpoint-spot-check" }, 402);
    }
    let used = pk.used;
    for (let i = 0; i < billable; i++) { const t = await takeFree(env, qk, spotFree, now, "take", SPOT_QUOTA_COUNTER); used = t.used; }
    access = { tier: "free", free_per_day: spotFree, free_used_for_batch: billable, free_remaining_today: used === null || used === undefined ? null : Math.max(0, spotFree - used) };
  }
  return J({ results, count: results.length, billable, live_probes: 0, access });
}
