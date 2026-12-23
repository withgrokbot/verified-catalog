// 0.58.0: snapshot of every machine surface (what non-browser clients get), used by tests/machine_surfaces_test.mjs.
// Run: node tests/helpers/machine_snapshot.mjs <path-to-worker/src/index.js>  -> prints JSON {key: {status, headers, sha256}}.
// Deterministic: frozen clock, seeded randomness, stubbed outbound fetch, no bindings. The Worker VERSION string is
// replaced by "<VERSION>" before hashing, so a version bump is the only difference this snapshot tolerates.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

import { CRAWLED_AT, CRAWL_RECEIPT_ID, SNAP_NOW, readFixture } from "./crawl_fixtures.mjs";
import { HISTORY_SPAN_CLAUSE, RULES_SPAN_SUFFIX, MCP_HISTORY_NEW, MCP_HISTORY_OLD, SKIPS_SUMMARY_SUFFIX, LLMS_HISTORY_LINE, SKILL_HISTORY_LINE } from "../../worker/src/history.js";
import { RECEIPTS_META } from "../../worker/src/receipts-data.js";
import { sourceLine } from "../../worker/src/skips-html.js";
export { CRAWLED_AT, CRAWL_RECEIPT_ID, readFixture };
// 0.59.10: frozen clock relative to the bundled crawl (crawl_fixtures.mjs SNAP_NOW), was a fixed 2026-10-28T12:00:00Z.
const FIXED = SNAP_NOW;
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(FIXED); }
  static now() { return FIXED; }
}
globalThis.Date = FixedDate;
let seed = 42;
Math.random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const realGRV = crypto.getRandomValues.bind(crypto);
crypto.getRandomValues = (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256); return arr; };
crypto.randomUUID = () => "00000000-0000-4000-8000-" + String(Math.floor(Math.random() * 1e12)).padStart(12, "0");
void realGRV;

const BASE = "https://data.fixture/vc/";
const CATALOG = { generated_at: "2026-10-28T11:00:00Z", services: [{ id: "alpha", name: "ALPHA", endpoint: "https://alpha.fixture/api", category: "web search", description: "synthetic", tasks: ["web-search"], advertised_price: { amount_usd: "0.01" }, sample_request: { method: "GET" }, latest: { checked_at: "2026-10-28T11:00:00Z", reachable: true, x402_challenge: true, quoted_price_usd: "0.01", price_matches_listing: true } }] };
globalThis.fetch = async (u) => {
  const s = String(u && u.url ? u.url : u);
  if (s === BASE + "catalog.json") return new Response(JSON.stringify(CATALOG), { headers: { "content-type": "application/json" } });
  if (s === BASE + "receipts.json") return new Response(JSON.stringify({ stale_after_hours: 36, services: {} }), { headers: { "content-type": "application/json" } });
  return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
};

const HOSTS = ["https://402xagent.com", "https://api.402xagent.com", "https://verified-catalog-lookup.withgrokbot.workers.dev", "https://payscout.dev", "https://api.payscout.dev"];
const ACCEPTS = { none: null, json: "application/json", any: "*/*", text: "text/plain", curl: "*/*|curl/8.5.0" };
const GETS = ["/", "/llms.txt", "/skill.md", "/rules.json", "/openapi.json", "/mcp", "/health", "/robots.txt", "/.well-known/x402", "/.well-known/402xagent-keys.json",
  "/v1/skips", "/v1/skips.json", "/v1/skips?page=2", "/v1/discover", "/v1/receipts", "/v1/receipts/006776f7b6", "/v1/receipts/sc-0123456789abcdef", "/v1/receipts/by-url?url=https://api.402rates.com/v1/ping",
  "/v1/receipts?type=dry-run", "/v1/lookup?task=web-search&max_price=0.01&n=5", "/v1/lookup/paid?task=web-search&max_price=0.01&n=5", "/v1/tasks", "/v1/hygiene?url=https://api.402rates.com/v1/ping",
  "/v1/integrators/me", "/v1/products/endpoint-spot-check", "/v1/products/endpoint-spot-check?url=https://alpha.fixture/api", "/v1/products/endpoint-spot-check?url=https://alpha.fixture/api&mode=dry-run",
  "/v1/products/endpoint-spot-check/docs", "/v1/products/overnight-cos-pack", "/v1/products/payment-status", "/v1/products/endpoint-report", "/v1/products/bulk-report", "/v1/watch", "/v1/feed",
  "/v1/feed/manifest", "/v1/ops/stats", "/v1/admin/funnel", "/v1/spot-check?url=https://alpha.fixture/api", "/v1/nope", "/nope"];
const POSTS = [
  ["/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "snap", version: "1" } } }],
  ["/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }],
  ["/mcp", { jsonrpc: "2.0", id: 3, method: "resources/list" }],
  ["/v1/products/endpoint-spot-check", { url: "https://alpha.fixture/api" }],
  ["/v1/products/payment-status", { seller_url: "https://alpha.fixture/api" }],
  ["/v1/facilitator/check", { url: "https://alpha.fixture/api", paymentRequirements: {} }],
  ["/v1/watch", { url: "https://alpha.fixture/api" }],
];

// 0.59.0: the offline verifier adds exactly one llms.txt line and one keys-doc field (offline_verifier). Unless
// SNAP_KEEP_0590=1, the snapshot removes exactly those two additions, so every older fixture still proves every other
// machine byte is unchanged; tests/verify_test.mjs checks the two deltas themselves against the 0.58.9 snapshot.
export const LLMS_0590_LINE = /\n- Offline receipt verifier \(0\.59\.0; [^\n]*(?=\n)/;
export const KEYS_0590_FIELD = /,\n  "offline_verifier": "https:\/\/402xagent\.com\/verify \(0\.59\.0: [^"\n]*"/;
export const RECEIPT_0590_LINK = /<a href="\/verify\?id=sc-[0-9a-f]{16}">Verify offline/; // receipt pages: only the link target
import { DOCS_PAYEE_GUARD } from "../../worker/src/docs.js";
// 0.60.0: the homepage checker becomes "Check any x402 URL": empty input (no prefill), a curl snippet block with its own
// CSS, and the snippet's /home.js block. Unless SNAP_KEEP_0600=1 these exact additions are taken back out, so every
// older fixture still proves the rest of the homepage and /home.js is unchanged (tests/home_curl_0600_test.mjs checks them).
import { HOME_CURL_HTML, HOME_CURL_JS, CURL_CSS, HOME_TRUST_0670, HOME_TRUST_BEFORE_0670, HOME_STACK_0670 } from "../../worker/src/home.js";
import { DOCS_TRYIT_PREFILL } from "../../worker/src/tryit.js";
// 0.78.1: Receipts nav points at /v1/receipts, footer gains Anchors, the receipts list lead mentions /anchors,
// and the homepage may include a receipt-anchors section. Unless SNAP_KEEP_0781=1, snapshots put those
// surfaces back so older fixtures still prove every other byte; tests/home_anchors_0781_test.mjs checks the deltas.
export const RECEIPTS_LEAD_0781 = " Nightly check receipts are timestamped on Bitcoin through OpenTimestamps. See <a href=\"/anchors\">receipt anchors</a>.";
export const FOOTER_RESOURCES_0781 = '<li><a href="/v1/receipts">Receipts</a></li><li><a href="/anchors">Anchors</a></li>';
export const FOOTER_RESOURCES_BEFORE_0781 = '<li><a href="/v1/skips">Receipts</a></li>';
export function strip0781(body) {
  if (process.env.SNAP_KEEP_0781 === "1" || typeof body !== "string") return body;
  body = body.replace(/<section class="tight" id="anchors">[\s\S]*?<\/section>\n/, "");
  body = body.split(FOOTER_RESOURCES_0781).join(FOOTER_RESOURCES_BEFORE_0781);
  body = body.split(RECEIPTS_LEAD_0781).join("");
  // Only the top nav (Blog is the previous item). Do not rewrite in-page /v1/receipts links.
  // On /v1/skips, Receipts used to be the current item (href and aria-current were /v1/skips).
  if (body.includes("<h1>Latest skips</h1>")) {
    body = body.split('>Blog</a><a href="/v1/receipts">Receipts</a>').join('>Blog</a><a href="/v1/skips" aria-current="page">Receipts</a>');
  } else if (body.includes('data-tab="products"')) {
    body = body.split('>Blog</a><a href="/v1/receipts">Receipts</a>').join('>Blog</a><a href="/v1/skips" data-tab="skips">Receipts</a>');
  } else {
    body = body.split('>Blog</a><a href="/v1/receipts" aria-current="page">Receipts</a>').join('>Blog</a><a href="/v1/skips" aria-current="page">Receipts</a>');
    body = body.split('>Blog</a><a href="/v1/receipts">Receipts</a>').join('>Blog</a><a href="/v1/skips">Receipts</a>');
  }
  return body;
}
export function as0598(key, body) {
  body = strip0781(body);
  if (process.env.SNAP_KEEP_0600 === "1" || typeof body !== "string") return body;
  if (/^GET https:\/\/402xagent\.com\/home\.js \[/.test(key)) return body.replace(HOME_CURL_JS, "").replace(" syncCurl(); input.focus();", " input.focus();");
  if (/^GET https:\/\/402xagent\.com\/ \[html\]$/.test(key)) return body.replace(HOME_CURL_HTML, "").replace(CURL_CSS, "")
    .replace("<strong>Check any x402 URL</strong>", "<strong>Try it: free check</strong>")
    .replace(/(<input id="hc-url"[^>]*) value=""/, `$1 value="${DOCS_TRYIT_PREFILL}"`)
    .split(HOME_TRUST_0670).join(HOME_TRUST_BEFORE_0670)
    .split(HOME_STACK_0670).join("");
  return body;
}
// 0.61.0: the X handle (@402xAgent) adds two twitter: meta lines and one footer link to the HTML pages. Unless
// SNAP_KEEP_0610=1, snapshots remove exactly those additions, so older fixtures still prove every other byte is unchanged;
// tests/agentcard_logo_0610_test.mjs checks the additions themselves.
export const META_0610 = '<meta name="twitter:site" content="@402xAgent">\n<meta name="twitter:creator" content="@402xAgent">\n';
export const FOOTER_X_0610 = '<li><a href="https://x.com/402xAgent">X @402xAgent</a></li>';
export function strip0610(body) {
  if (process.env.SNAP_KEEP_0610 === "1" || typeof body !== "string") return body;
  return body.split(META_0610).join("").split(FOOTER_X_0610).join("");
}
// 0.62.0: free results show one paid-check line (homepage /home.js and /docs/try-it.js replace the old free line) and
// receipt pages gain one rc-paid note; receipt routes get an edge cache + per-client limit (RECEIPT_GUARD). Unless
// SNAP_KEEP_0620=1 the snapshots run with RECEIPT_GUARD=off and these exact text changes are reverted, so older fixtures
// still prove every other byte is unchanged; tests/paidcheck_0620_test.mjs checks the additions themselves.
import { PAID_CHECK_NOTE } from "../../worker/src/paidcheck.js";
export const NOTE_EXPR_0620 = "(j.paid_check && j.paid_check.note) || " + JSON.stringify(PAID_CHECK_NOTE);
export const HOME_NOTE_0620 = ['el("p", "result-note result-paid", ' + NOTE_EXPR_0620 + ")", 'el("p", "result-note", "Free checks show how each term compared. The exact amount, payTo wallet and the payment to sign come with the $0.02 paid check.")'];
export const DOCS_NOTE_0620 = ['el("p", "ti-note ti-paid", ' + NOTE_EXPR_0620 + ")", 'el("p", "ti-note", "Free checks show which terms matched; the exact amount, payTo wallet and the payment object to sign come with the $0.02 paid check.")'];
export const RECEIPT_NOTE_0620 = '\n<p class="rc-note rc-paid">' + PAID_CHECK_NOTE + "</p>";
// 0.63.0: page-to-markdown adds one route, one MCP tool, one openapi path, one llms.txt line and one .well-known/x402
// resource, all behind P2M (default on). Unless SNAP_KEEP_0630=1 the snapshots run with P2M=off, so every older fixture
// still proves every other byte is unchanged; tests/p2m_0630_test.mjs checks the additions themselves.
export const p2mEnv0630 = () => (process.env.SNAP_KEEP_0630 === "1" ? {} : { P2M: "off" });
// openapi x-payment-info on every 402 operation (AgentDrives checklist) is behind OPENAPI_XPI (default on). Unless
// SNAP_KEEP_XPI=1 the snapshots run with OPENAPI_XPI=off, so older fixtures still prove every other byte is unchanged;
// tests/worker_test.mjs checks the annotations themselves.
export const xpiEnv = () => (process.env.SNAP_KEEP_XPI === "1" ? {} : { OPENAPI_XPI: "off" });
// 0.67.0: seller-badge lines in llms.txt and the two OpenAPI paths. Off in snapshots so older fixtures stay byte-identical.
export const sellerBadgeEnv = () => (process.env.SNAP_KEEP_0670 === "1" ? {} : { SELLER_BADGE: "off" });
export const guardEnv0620 = () => (process.env.SNAP_KEEP_0620 === "1" ? {} : { RECEIPT_GUARD: "off" });
// 0.66.2: by_source on the skips summary, days_observed / first_seen / last_checked on history, and the docs
// sentences that name them. Unless SNAP_KEEP_0662=1 those additions are taken back out so older fixtures still match;
// tests/receipts_feed_0662_test.mjs checks the additions themselves.
function listedInLine(meta = RECEIPTS_META) {
  // Pre-0.66.2 skips summary: listed_in (a receipt can appear on several lists), no "these add up to" clause.
  const num = (n) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : n == null ? "—" : String(n));
  const listed = Object.entries(meta.listed_in || meta.lists || {}).map(([k, v]) => k + " " + num(v)).join(", ");
  return "lists: " + listed;
}
export function strip0662(body) {
  if (process.env.SNAP_KEEP_0662 === "1" || typeof body !== "string") return body;
  body = body.split(HISTORY_SPAN_CLAUSE).join("").split(RULES_SPAN_SUFFIX).join("").split(MCP_HISTORY_NEW).join(MCP_HISTORY_OLD).split(SKIPS_SUMMARY_SUFFIX).join("").split("\n" + LLMS_HISTORY_LINE).join("").split("\n" + SKILL_HISTORY_LINE).join("");
  const neu = sourceLine(RECEIPTS_META), old = listedInLine(RECEIPTS_META);
  if (neu && neu !== old) body = body.split(neu).join(old);
  body = body.replace(/<dt>Days observed<\/dt><dd>[^<]*<\/dd>/g, "").replace(/<dt>Last checked<\/dt>/g, "<dt>Checked</dt>");
  if (!body.includes('"by_source"') && !body.includes('"days_observed"')) return body;
  try {
    const j = JSON.parse(body);
    const drop = (o) => {
      if (Array.isArray(o)) { o.forEach(drop); return; }
      if (!o || typeof o !== "object") return;
      delete o.by_source;
      delete o.by_source_note;
      if ("stable_for_days" in o || ("timestamp" in o && "source_list" in o)) {
        delete o.days_observed;
        delete o.first_seen;
        delete o.last_checked;
      }
      Object.values(o).forEach(drop);
    };
    drop(j);
    const ind = (/^\{\n( +)"/.exec(body) || [])[1];
    const nl = body.endsWith("\n") ? "\n" : "";
    return JSON.stringify(j, null, ind ? ind.length : undefined) + nl;
  } catch (_) {
    return body;
  }
}
export function strip0620(key, body) {
  if (process.env.SNAP_KEEP_0620 === "1" || typeof body !== "string") return body;
  if (body.includes('"paid_check"') && body.includes(PAID_CHECK_NOTE)) { // JSON answers + examples: drop exactly the new paid_check blocks
    try {
      const drop = (o) => { if (Array.isArray(o)) o.forEach(drop); else if (o && typeof o === "object") { if (o.paid_check && o.paid_check.note === PAID_CHECK_NOTE) delete o.paid_check; Object.values(o).forEach(drop); } };
      const j = JSON.parse(body); drop(j);
      const ind = (/^\{\n( +)"/.exec(body) || [])[1];
      const nl = body.endsWith("\n") ? "\n" : "";
      body = JSON.stringify(j, null, ind ? ind.length : undefined) + nl;
    } catch (_) {}
  }
  return body.split(HOME_NOTE_0620[0]).join(HOME_NOTE_0620[1]).split(DOCS_NOTE_0620[0]).join(DOCS_NOTE_0620[1]).split(RECEIPT_NOTE_0620).join("");
}
// 0.72.0: the free hygiene answer gains the same paid_check offer, and the receipt pages' one-line paid-check note
// becomes a "Full check" panel. Unless SNAP_KEEP_0720=1 the hygiene paid_check is removed and the panel is turned back
// into the 0.62.0 one-line note, so every older fixture (and the 0.62.0 test) still proves every other byte is unchanged;
// tests/paidcheck_0720_test.mjs checks the additions themselves. Runs before strip0620.
export function strip0720(body) {
  if (process.env.SNAP_KEEP_0720 === "1" || typeof body !== "string") return body;
  if (body.includes('id="full-check"')) body = body.replace(/<section class="rc-card rc-full" id="full-check">[\s\S]*?<\/section>/g, () => '<p class="rc-note rc-paid">' + PAID_CHECK_NOTE + "</p>");
  if (body.includes('"paid_check"') && body.includes('"deductions"')) {
    try {
      const drop = (o) => { if (Array.isArray(o)) o.forEach(drop); else if (o && typeof o === "object") { if (o.paid_check && "deductions" in o && "grade" in o) delete o.paid_check; Object.values(o).forEach(drop); } };
      const j = JSON.parse(body); drop(j);
      const ind = (/^\{\n( +)"/.exec(body) || [])[1];
      const nl = body.endsWith("\n") ? "\n" : "";
      body = JSON.stringify(j, null, ind ? ind.length : undefined) + nl;
    } catch (_) {}
  }
  return body;
}
// 0.71.0: every 400/422 JSON body, the two default 404s for known wrong URLs and MCP input errors gain one `fix` object.
// Unless SNAP_KEEP_0710=1 exactly that object is taken back out (the MCP error's second text block and its
// structuredContent too), so every older fixture still proves every other byte is unchanged; tests/fix_0710_test.mjs
// checks the additions themselves.
export function strip0710(body) {
  if (process.env.SNAP_KEEP_0710 === "1" || typeof body !== "string" || !body.includes('"fix"')) return body;
  try {
    const isFix = (f) => f && typeof f === "object" && f.endpoint && f.example && f.docs && f.expected;
    const drop = (o) => {
      if (Array.isArray(o)) { o.forEach(drop); return; }
      if (!o || typeof o !== "object") return;
      if (isFix(o.fix)) delete o.fix;
      if (o.structuredContent && Object.keys(o.structuredContent).sort().join() === "error,fix" && isFix(o.structuredContent.fix) && o.isError) delete o.structuredContent;
      if (Array.isArray(o.content) && o.isError) o.content = o.content.filter((c) => !(c && typeof c.text === "string" && /^\{"fix":\{/.test(c.text)));
      Object.values(o).forEach(drop);
    };
    const j = JSON.parse(body); drop(j);
    const ind = (/^\{\n( +)"/.exec(body) || [])[1];
    const nl = body.endsWith("\n") ? "\n" : "";
    return JSON.stringify(j, null, ind ? ind.length : undefined) + nl;
  } catch (_) { return body; }
}
// Copy-only "Base or Solana" wording (spot-check 402 description, free-result access.then + its OpenAPI example,
// /.well-known/x402 spot-check entry, MCP endpoint_spot_check description): snapshots put the older "USDC on Base"
// wording back, so every older fixture still proves every other byte is unchanged. Exact phrases only (blog text that
// quotes other services' "USDC on Base or Solana" is untouched). The new wording is asserted in tests/copy_base_or_solana_test.mjs.
export const COPY_BASE_OR_SOLANA = [
  [" USDC on Base or Solana after ", " USDC on Base after "],
  [" USDC on Base or Solana for the full check of this endpoint via x402", " USDC on Base for the full check of this endpoint via x402"],
  ["then $0.02 USDC on Base or Solana a check", "then $0.02 a check"],
  ["then $0.02 USDC a check on Base or Solana via x402", "then $0.02 USDC a check on Base via x402"],
];
export function restoreBaseOnlyCopy(body) {
  if (typeof body !== "string" || !body.includes("Base or Solana")) return body;
  for (const [n, o] of COPY_BASE_OR_SOLANA) body = body.split(n).join(o);
  return body;
}
// 0.81.0: the root JSON guard note (GET / for non-browser clients) gains the x402-spotcheck@1.7.0 sentence. Unless
// SNAP_KEEP_0810=1, snapshots put the older note back so every older fixture still proves every other byte is unchanged;
// tests/root_json_081_test.mjs checks the new note itself. The flag-gated root blocks (self_serve, score, payment_networks)
// are absent in the snapshot env (SELF_SERVE / SCORE_BAND / SOLANA_PAY unset), so nothing else is restored.
export const ROOT_GUARD_NOTE_BEFORE_0810 = "asks 402xAgent right before your x402 client pays; skip blocks the payment";
export function restoreRootGuard0810(key, body) {
  if (process.env.SNAP_KEEP_0810 === "1" || typeof body !== "string") return body;
  if (!/^GET https:\/\/[^/ ]+\/ \[/.test(key) || !body.includes('"guard"')) return body;
  try {
    const j = JSON.parse(body);
    if (!j || !j.guard || typeof j.guard.note !== "string" || !j.guard.note.startsWith(ROOT_GUARD_NOTE_BEFORE_0810 + ". x402-spotcheck@1.7.0")) return body;
    j.guard.note = ROOT_GUARD_NOTE_BEFORE_0810;
    const ind = (/^\{\n( +)"/.exec(body) || [])[1];
    return JSON.stringify(j, null, ind ? ind.length : undefined) + (body.endsWith("\n") ? "\n" : "");
  } catch (_) { return body; }
}
export function as0589(key, body) {
  body = restoreRootGuard0810(key, body);
  body = restoreBaseOnlyCopy(body);
  body = strip0710(as0598(key, strip0610(strip0620(key, strip0720(strip0662(body))))));
  if (process.env.SNAP_KEEP_0590 === "1" || typeof body !== "string") return body;
  if (/\/llms\.txt \[/.test(key)) return body.replace(LLMS_0590_LINE, "");
  if (/\/\.well-known\/402xagent-(keys|receipt-key)\.json \[/.test(key)) return body.replace(KEYS_0590_FIELD, "");
  // 0.59.6: /docs gains exactly one block, the payee-guard section (tests/payee_guard_docs_0596_test.mjs checks it).
  if (/^GET [^ ]+\/docs \[html\]$/.test(key) && body.includes(DOCS_PAYEE_GUARD + "\n")) return body.replace(DOCS_PAYEE_GUARD + "\n", "");
  if (/\/v1\/receipts\/sc-/.test(key)) return body.replace(RECEIPT_0590_LINK, '<a href="/docs#receipt-signatures">Verify offline');
  return body;
}
// 0.77.0: list and paged 200s (and /v1/receipts/by-url, which is counted by the uncached-read caps) send
// Cache-Control: private, no-store so a cached page cannot bypass the caps. Unless SNAP_KEEP_0770=1,
// snapshots restore the older public max-age so every older fixture still proves every other header and
// body byte is unchanged; tests/list_cache_0770_test.mjs checks the new headers themselves.
export function restoreListCache0770(key, headers) {
  if (process.env.SNAP_KEEP_0770 === "1" || !headers || headers["cache-control"] !== "private, no-store") return headers;
  const m = /^GET (https:\/\/\S+) \[([^\]]+)\]$/.exec(key);
  if (!m) return headers;
  let u;
  try { u = new URL(m[1]); } catch { return headers; }
  const path = u.pathname.replace(/\/+$/, "") || "/";
  const accept = m[2];
  const wantsHtml = (accept === "html" || accept === "htmljson") && u.searchParams.get("format") !== "json" && !u.searchParams.has("raw");
  const out = { ...headers };
  if (path === "/v1/skips" || path === "/v1/skips.json" || path === "/skips.json") {
    out["cache-control"] = "public, max-age=300";
    return out;
  }
  if (path === "/v1/receipts/by-url") {
    out["cache-control"] = "public, max-age=60";
    return out;
  }
  if (path !== "/v1/receipts") return headers;
  out["cache-control"] = (wantsHtml || u.searchParams.has("type")) ? "public, max-age=60" : "public, max-age=300";
  return out;
}
// The x402 PAYMENT-REQUIRED header is base64 JSON that repeats resource.description; put the older Base-only copy back there too.
export function restoreBaseOnlyHeader(headers) {
  const v = headers && headers["payment-required"];
  if (typeof v !== "string") return headers;
  try {
    const text = Buffer.from(v, "base64").toString("utf8");
    const back = restoreBaseOnlyCopy(text);
    if (back === text || Buffer.from(text, "utf8").toString("base64") !== v) return headers;
    return { ...headers, "payment-required": Buffer.from(back, "utf8").toString("base64") };
  } catch (_) { return headers; }
}
function snapHeaders(key, res, norm) {
  const headers = {};
  for (const [k, v] of [...res.headers.entries()].sort()) headers[k] = norm(v);
  return restoreBaseOnlyHeader(restoreListCache0770(key, headers));
}

export async function snapshot(workerPath, onResponse = null) { // 0.58.9: optional onResponse(key, res, body) tap (bodies402.mjs)
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const lib = await import(pathToFileURL(resolve(workerPath, "..", "lib.js")).href);
  const worker = mod.default, VERSION = lib.VERSION;
  const norm = (s) => s.split(VERSION).join("<VERSION>");
  const env = () => ({ DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv() });
  const out = {};
  const run = async (key, req) => {
    const res = await worker.fetch(req, env(), { waitUntil() {}, passThroughOnException() {} });
    const body = as0589(key, res.status === 204 || req.method === "HEAD" ? "" : await res.text());
    const headers = snapHeaders(key, res, norm);
    out[key] = { status: res.status, headers, sha256: createHash("sha256").update(norm(body)).digest("hex") };
    if (onResponse) onResponse(key, res, body);
  };
  for (const h of HOSTS) for (const p of GETS) for (const [an, a] of Object.entries(ACCEPTS)) {
    const [accept, ua] = a ? a.split("|") : [null, null];
    const headers = { "cf-connecting-ip": "203.0.113.9", ...(ua ? { "user-agent": ua } : {}), ...(accept ? { accept } : {}) };
    await run(`GET ${h}${p} [${an}]`, new Request(h + p, { headers }));
  }
  for (const h of HOSTS.slice(0, 2)) for (const [p, b] of POSTS)
    await run(`POST ${h}${p} ${JSON.stringify(b).slice(0, 60)}`, new Request(h + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "203.0.113.9" }, body: JSON.stringify(b) }));
  // browsers on every route except the homepage (the only surface 0.58.0 changes): /v1, /mcp and text surfaces keep their answers for text/html too
  for (const h of HOSTS) for (const p of GETS.filter((p) => p !== "/"))
    await run(`GET ${h}${p} [html]`, new Request(h + p, { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.9" } }));
  // the homepage on the API / legacy hosts stays JSON for browsers too
  for (const h of HOSTS.filter((h) => h !== "https://402xagent.com"))
    await run(`GET ${h}/ [html]`, new Request(h + "/", { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.9" } }));
  return out;
}

// 0.58.3: surfaces that must stay byte-identical while /pricing (HTML for every Accept, as before) is rebuilt: the /pricing
// machine-looking paths (none exist: /pricing.json and the rest answer 404 JSON) on every host and Accept, and the browser
// homepage + /home.js + /docs on 402xagent.com (the homepage must not change at all). Fixture from main 714e418 (0.58.2).
export const EXTRA_GETS = ["/pricing.json", "/pricing.txt", "/pricing/json", "/v1/pricing", "/v1/pricing.json", "/.well-known/pricing"];
export async function snapshotExtra(workerPath) {
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const lib = await import(pathToFileURL(resolve(workerPath, "..", "lib.js")).href);
  const worker = mod.default, VERSION = lib.VERSION;
  const norm = (s) => s.split(VERSION).join("<VERSION>");
  const env = () => ({ DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv() });
  const out = {};
  const run = async (key, req) => {
    const res = await worker.fetch(req, env(), { waitUntil() {}, passThroughOnException() {} });
    const body = as0589(key, await res.text()); // 0.59.6: /docs payee-guard block removed (see as0589)
    const headers = snapHeaders(key, res, norm);
    out[key] = { status: res.status, headers, sha256: createHash("sha256").update(norm(body)).digest("hex") };
  };
  const HTML = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.9" };
  for (const h of HOSTS) for (const p of EXTRA_GETS) {
    for (const [an, a] of Object.entries(ACCEPTS)) {
      const [accept, ua] = a ? a.split("|") : [null, null];
      await run(`GET ${h}${p} [${an}]`, new Request(h + p, { headers: { "cf-connecting-ip": "203.0.113.9", ...(ua ? { "user-agent": ua } : {}), ...(accept ? { accept } : {}) } }));
    }
    await run(`GET ${h}${p} [html]`, new Request(h + p, { headers: HTML }));
  }
  for (const p of ["/", "/home.js", "/docs", "/docs/try-it.js"]) await run(`GET https://402xagent.com${p} [html]`, new Request("https://402xagent.com" + p, { headers: HTML }));
  return out;
}

// 0.58.3 review: the normalized browser homepage body (same request and env as the extra snapshot), for the string-swap check.
export async function snapshotHomeBody(workerPath) {
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const lib = await import(pathToFileURL(resolve(workerPath, "..", "lib.js")).href);
  const env = { DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv() };
  const res = await mod.default.fetch(new Request("https://402xagent.com/", { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.9" } }), env, { waitUntil() {}, passThroughOnException() {} });
  return as0598("GET https://402xagent.com/ [html]", strip0620("GET https://402xagent.com/ [html]", await res.text())).split(lib.VERSION).join("<VERSION>");
}

// 0.58.4: everything at once against 0.58.3 (main 139fed1): the full machine snapshot, the extra set, /pricing on every host
// and Accept (HTML), and the homepage body hash. Only the homepage HTML is expected to differ (the audit layer card).
export async function snapshot0583(workerPath) {
  const out = { ...(await snapshot(workerPath)), ...(await snapshotExtra(workerPath)) };
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const lib = await import(pathToFileURL(resolve(workerPath, "..", "lib.js")).href);
  const norm = (x) => x.split(lib.VERSION).join("<VERSION>");
  const env = { DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv() };
  const HTML = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.9" };
  for (const h of HOSTS) for (const [an, a] of [...Object.entries(ACCEPTS), ["html", null]]) {
    const [accept, ua] = a ? a.split("|") : [null, null];
    const headers = an === "html" ? HTML : { "cf-connecting-ip": "203.0.113.9", ...(ua ? { "user-agent": ua } : {}), ...(accept ? { accept } : {}) };
    const res = await mod.default.fetch(new Request(h + "/pricing", { headers }), env, { waitUntil() {}, passThroughOnException() {} });
    const body = restoreBaseOnlyCopy(strip0781(strip0610(strip0620("", await res.text())))); // 0.61.0, 0.78.1 nav/footer
    const key = `GET ${h}/pricing [${an}]`;
    out[key] = { status: res.status, headers: snapHeaders(key, res, norm), sha256: createHash("sha256").update(norm(body)).digest("hex") };
  }
  return out;
}

// 0.58.5: the receipt routes with a receipt store (fake D1 holding real public receipt views sampled from production,
// tests/fixtures/receipts_sample_2026-10-28.json) on every host and Accept, plus the bundled crawl receipts. Fixture from
// main 1d5868d (0.58.4): non-browser answers must stay byte-identical when /v1/receipts gains HTML for browsers.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const SAMPLE = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/receipts_sample_2026-10-28.json", import.meta.url)), "utf8")).rows;
export function fakeReceiptsD1(rows = SAMPLE) {
  const byNew = [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
  const q = (sql, a) => {
    if (/FROM spot_receipts WHERE id = \?/.test(sql)) return rows.filter((r) => r.id === a[0]);
    if (/FROM spot_receipts WHERE url = \?/.test(sql)) return byNew.filter((r) => r.url === a[0]).slice(0, 1);
    if (/FROM spot_receipts WHERE check_type = \?/.test(sql)) {
      let i = 1, out = byNew.filter((r) => r.check_type === a[0]);
      if (/AND ref = \?/.test(sql)) { const ref = a[i++]; out = out.filter((r) => r.ref === ref); }
      if (/created_at < \?/.test(sql)) { const c = a[i], cid = a[i + 2]; i += 3; out = out.filter((r) => r.created_at < c || (r.created_at === c && r.id < cid)); }
      return out.slice(0, a[i]);
    }
    return [];
  };
  return { prepare(sql) { const st = { a: [], bind(...x) { st.a = x; return st; }, async first() { return q(sql, st.a)[0] || null; }, async all() { return { results: q(sql, st.a) }; }, async run() { return { success: true, meta: { changes: 0 } }; } }; return st; }, async batch() { return []; } };
}
/** 0.58.5: the only keys allowed to differ from the 0.58.4 fixtures: browser Accept (names text/html) on the receipt pages
 * (/v1/receipts, crawl and sc- ids) of 402xagent.com and api.402xagent.com. by-url, ps-/er-/eb- and the older hosts' 301s are excluded. */
export const RECEIPT_HTML_KEY = /^GET https:\/\/(402xagent\.com|api\.402xagent\.com)\/v1\/receipts(\?\S*|\/(?!by-url|ps-|er-|eb-)\S*)? \[(html|htmljson)\]$/;
/** 0.58.6: /docs (now the index of the per-product pages) and /pricing (audit layer row, product-page links, footer) on any
 * host and Accept, plus the browser homepage, whose only change is the footer's Products list (HOME_FOOTER_* below). */
export const DOCS_PRICING_KEY = /^GET https:\/\/[^/ ]+\/(docs|pricing) \[[a-z]+\]$/;
export const HOME_KEY = "GET https://402xagent.com/ [html]";
export const HOME_FOOTER_0584 = '<div><h4>Products</h4><ul><li><a href="/docs#quick-start">402xAgent Check</a></li><li><a href="/docs#endpoint-report">Endpoint Report</a></li><li><a href="/docs#payment-status">Payment Status</a></li><li><a href="/docs#watchtower">Watchtower</a></li><li><a href="/docs#facilitator-check">Facilitator Check</a></li><li><a href="/docs#hosted">Hosted Mode</a></li></ul></div>';
export const HOME_FOOTER_0586 = '<div><h4>Products</h4><ul><li><a href="/docs/check">402xAgent Check</a></li><li><a href="/docs/endpoint-report">Endpoint Report</a></li><li><a href="/docs/payment-status">Payment Status</a></li><li><a href="/docs/watchtower">Watchtower</a></li><li><a href="/docs/facilitator-check">Facilitator Check</a></li><li><a href="/docs/hosted">Hosted Mode</a></li><li><a href="/#audit-layer">Audit layer</a></li></ul></div>';
/** The homepage body with the 0.58.6 footer Products list put back to 0.58.4's (throws unless it occurs exactly once). */
export function restoreHomeFooter(body) {
  body = strip0781(body);
  body = strip0610(body);
  if (body.split(HOME_FOOTER_0586).length !== 2) throw new Error("0.58.6 footer list not found exactly once");
  return body.replace(HOME_FOOTER_0586, HOME_FOOTER_0584);
}
export const RECEIPT_GETS = ["/v1/receipts", "/v1/receipts?page=2", "/v1/receipts?q=api.402rates.com", "/v1/receipts/" + CRAWL_RECEIPT_ID, "/v1/receipts/" + CRAWL_RECEIPT_ID + "?view=redacted", "/v1/receipts/0000000000",
  ...SAMPLE.map((r) => "/v1/receipts/" + r.id), "/v1/receipts/sc-ffffffffffffffff", "/v1/receipts/not-an-id", "/v1/receipts/by-url?url=https://api.402rates.com/v1/ping",
  "/v1/receipts?type=live", "/v1/receipts?type=live&limit=2", "/v1/receipts?type=dry-run", "/v1/receipts?type=self-checked", "/v1/receipts?type=bogus", "/v1/receipts?type=live&cursor=bad",
  "/v1/receipts/ps-0123456789abcdef", "/v1/receipts/er-0123456789abcdef", "/receipts"];
export const RECEIPT_ACCEPTS = { ...ACCEPTS, html: "text/html,application/xhtml+xml,*/*;q=0.8|Mozilla/5.0", htmljson: "text/html;q=0.1,application/json|Mozilla/5.0" };
export async function snapshotReceipts(workerPath) {
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const lib = await import(pathToFileURL(resolve(workerPath, "..", "lib.js")).href);
  const norm = (x) => x.split(lib.VERSION).join("<VERSION>");
  const env = () => ({ DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv(), RECEIPTS_DB: fakeReceiptsD1(), ...guardEnv0620(), ...p2mEnv0630() });
  const out = {};
  for (const h of HOSTS) for (const p of RECEIPT_GETS) for (const [an, a] of Object.entries(RECEIPT_ACCEPTS)) {
    const [accept, ua] = a ? a.split("|") : [null, null];
    const req = new Request(h + p, { headers: { "cf-connecting-ip": "203.0.113.9", ...(ua ? { "user-agent": ua } : {}), ...(accept ? { accept } : {}) } });
    const res = await mod.default.fetch(req, env(), { waitUntil() {}, passThroughOnException() {} });
    const key = `GET ${h}${p} [${an}]`;
    const body = as0589(key, await res.text());
    out[key] = { status: res.status, headers: snapHeaders(key, res, norm), sha256: createHash("sha256").update(norm(body)).digest("hex") };
  }
  return out;
}

// 0.58.7: the skips surfaces (/v1/skips, /v1/skips.json, /skips.json, ?format=json, ?page=N incl. out-of-range and junk)
// on every host and Accept, with a store holding a real published skip page 2 (crawl_store s:2, 40 real rows) and real
// public recent_checks rows (tests/fixtures/skips_sample_2026-10-28.json), so page 2 and recent_checks are non-empty.
// Fixture from main 17342a1 (0.58.6): every non-browser answer must stay byte-identical when /v1/skips HTML is redesigned.
const SKIPS_SAMPLE = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/skips_sample_2026-10-28.json", import.meta.url)), "utf8"));
export function fakeSkipsD1(sample = SKIPS_SAMPLE) {
  const store = { "s:2": JSON.stringify(sample.s2) };
  const sha = (t) => createHash("sha256").update(t).digest("hex");
  const recent = [...sample.recent].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
  const q = (sql, a) => {
    if (/FROM crawl_store WHERE key = \?/.test(sql)) { const v = store[a[0]]; return v === undefined ? [] : [{ part: 0, parts: 1, sha256: sha(v), value: v }]; }
    if (/FROM spot_receipts WHERE pub_url IS NOT NULL/.test(sql)) return recent.slice(0, a[0]);
    return [];
  };
  return { prepare(sql) { const st = { a: [], bind(...x) { st.a = x; return st; }, async first() { return q(sql, st.a)[0] || null; }, async all() { return { results: q(sql, st.a) }; }, async run() { return { success: true, meta: { changes: 0 } }; } }; return st; }, async batch() { return []; } };
}
export const SKIPS_GETS = ["/v1/skips", "/v1/skips/", "/v1/skips.json", "/skips.json", "/v1/skips?format=json", "/v1/skips?page=1", "/v1/skips?page=2", "/v1/skips?page=2&format=json",
  "/v1/skips.json?page=2", "/v1/skips.json?page=2&format=json", "/v1/skips?page=3", "/v1/skips.json?page=3", "/v1/skips?page=999", "/v1/skips?page=0", "/v1/skips?page=abc", "/v1/skips?format=html", "/skips.json?page=2"];
/** 0.58.7: the only keys allowed to differ from the 0.58.6 skips fixture: browser Accept (names text/html) on /v1/skips
 * (not /v1/skips.json, not /skips.json, not ?format=json). */
export const SKIPS_HTML_KEY = /^GET https:\/\/(402xagent\.com|api\.402xagent\.com)\/v1\/skips\/?(\?(?!\S*format=json)\S*)? \[(html|htmljson)\]$/;
export async function snapshotSkips(workerPath) {
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const lib = await import(pathToFileURL(resolve(workerPath, "..", "lib.js")).href);
  const norm = (x) => x.split(lib.VERSION).join("<VERSION>");
  const env = () => ({ DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv(), TERMS_MAX_AGE_HOURS: "168", RECEIPTS_DB: fakeSkipsD1() });
  const out = {};
  for (const h of HOSTS) for (const p of SKIPS_GETS) for (const [an, a] of Object.entries(RECEIPT_ACCEPTS)) {
    const [accept, ua] = a ? a.split("|") : [null, null];
    const req = new Request(h + p, { headers: { "cf-connecting-ip": "203.0.113.9", ...(ua ? { "user-agent": ua } : {}), ...(accept ? { accept } : {}) } });
    const res = await mod.default.fetch(req, env(), { waitUntil() {}, passThroughOnException() {} });
    const key = `GET ${h}${p} [${an}]`;
    const body = strip0781(strip0662(await res.text()));
    out[key] = { status: res.status, headers: snapHeaders(key, res, norm), sha256: createHash("sha256").update(norm(body)).digest("hex"), length: body.length };
  }
  return out;
}
/** The raw body of one skips request (same env as snapshotSkips), for the tests' content checks. */
export async function skipsBody(workerPath, url, accept) {
  const mod = await import(pathToFileURL(resolve(workerPath)).href);
  const env = { DATA_BASE_URL: BASE, CLIENT_SALT: "snap-salt", SELF_CLIENTS: "withgrokbot", MULTIPROBE_GAP_MS: "0", FREE_PER_DAY: "5", PRICE_ATOMIC: "20000",
    PAY_TO: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", ENDPOINT_REPORT: "1", WATCHTOWER: "1", EXPLAIN_LINE: "1", BULK_REPORT: "1", FEED: "observe", DELIVERY_CHECK: "1", WEEK_EPOCH: "2026-10-01", ...guardEnv0620(), ...p2mEnv0630(), ...xpiEnv(), ...sellerBadgeEnv(), TERMS_MAX_AGE_HOURS: "168", RECEIPTS_DB: fakeSkipsD1() };
  const res = await mod.default.fetch(new Request(url, { headers: { "cf-connecting-ip": "203.0.113.9", "user-agent": "Mozilla/5.0", ...(accept ? { accept } : {}) } }), env, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: await res.text() };
}

// 0.58.8: the blog list in llms.txt is the one place a blog change reaches a machine surface. SNAP_BLOG_AS_0587=1 puts
// BLOG_POSTS back to its 0.58.7 titles and slugs (drops /blog/what-is-x402-verification, "Seven" -> "Six") so the older
// fixtures still prove every other machine byte is unchanged; tests/machine_surfaces_test.mjs checks the llms.txt delta itself.
export const BLOG_0588_NEW = "what-is-x402-verification";
export async function blogAs0587(workerPath) {
  const { BLOG_POSTS } = await import(pathToFileURL(resolve(workerPath, "..", "blog-data.js")).href);
  const i = BLOG_POSTS.findIndex((p) => p.slug === BLOG_0588_NEW);
  if (i >= 0) BLOG_POSTS.splice(i, 1);
  for (const p of BLOG_POSTS) if (p.slug === "x402-endpoint-checks-compared") p.title = p.title.replace("Seven Ways", "Six Ways");
}
// 0.59.11: one new post (/blog/197k-x402-receipts-what-breaks) adds one llms.txt line. SNAP_BLOG_AS_05910=1 drops it so
// fixtures taken before 0.59.11 still prove every other byte; SNAP_BLOG_AS_0587 implies it. The 0.59.11 test checks the line.
export const BLOG_05911_NEW = "197k-x402-receipts-what-breaks";
export async function blogAs05910(workerPath) {
  const { BLOG_POSTS } = await import(pathToFileURL(resolve(workerPath, "..", "blog-data.js")).href);
  const i = BLOG_POSTS.findIndex((p) => p.slug === BLOG_05911_NEW);
  if (i >= 0) BLOG_POSTS.splice(i, 1);
}
if ((process.env.SNAP_BLOG_AS_0587 === "1" || process.env.SNAP_BLOG_AS_05910 === "1") && process.argv[2]) await blogAs05910(process.argv[process.argv.length - 1]);
if (process.env.SNAP_BLOG_AS_0587 === "1" && process.argv[2]) await blogAs0587(process.argv[process.argv.length - 1]);
if (process.argv[2] === "--skips" && process.argv[3]) {
  process.stdout.write(JSON.stringify(await snapshotSkips(process.argv[3]), null, 1) + "\n");
} else if (process.argv[2] === "--receipts" && process.argv[3]) {
  process.stdout.write(JSON.stringify(await snapshotReceipts(process.argv[3]), null, 1) + "\n");
} else if (process.argv[2] === "--0583" && process.argv[3]) {
  process.stdout.write(JSON.stringify(await snapshot0583(process.argv[3]), null, 1) + "\n");
} else if (process.argv[2] === "--extra" && process.argv[3]) {
  process.stdout.write(JSON.stringify(await snapshotExtra(process.argv[3]), null, 1) + "\n");
} else if (process.argv[2] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) { // 0.58.9: not when imported (bodies402.mjs)
  const snap = await snapshot(process.argv[2]);
  process.stdout.write(JSON.stringify(snap, null, 1) + "\n");
}

// 0.58.9: every key that answered 402 in the 0.58.7 snapshot (tests/fixtures/machine_0.58.7/bodies402.json). Their only
// allowed change is the Bazaar service metadata on resource; bazaar_meta_test.mjs checks that field by field.
// 0.59.10: null (not a throw) while a crawl's fixtures are still being generated (scripts/regen_snapshot_fixtures.sh)
export const META402_KEYS = (() => { try { return new Set(Object.keys(readFixture("machine_0.58.7", "bodies402.json").bodies)); } catch (_) { return null; } })();
