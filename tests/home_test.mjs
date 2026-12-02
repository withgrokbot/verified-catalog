// 0.58.0: the human landing page (worker/src/home.js) and /home.js.
import { DOCS_NOTE_0620 } from "./helpers/machine_snapshot.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../worker/src/index.js";
import { homeHtml, homeCrawlDates, homeStats, homeVerdicts, plainReason, HOME_JS, HOME_CSP, HOME_REF, HOME_EXAMPLES } from "../worker/src/home.js";
import { DOCS_TRYIT_JS, DOCS_CSP, DOCS_TRYIT_REF } from "../worker/src/tryit.js";
import { RECEIPTS, RECEIPTS_META } from "../worker/src/receipts-data.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const NOW = Date.parse(RECEIPTS_META.crawled_at) + 86400000;
const get = (p, accept = "text/html,application/xhtml+xml,*/*;q=0.8", host = "https://402xagent.com") => worker.fetch(new Request(host + p, { headers: { accept, "user-agent": "Mozilla/5.0" } }), { CLIENT_SALT: "t", ENDPOINT_REPORT: "1", WATCHTOWER: "1" }, { waitUntil() {} });

// 0.62.0: the free-result line is the paid-check note; with it swapped back the script is unchanged
test("/docs/try-it.js is byte-identical to 0.57.1 after the shared-core refactor", () => {
  assert.equal(sha(DOCS_TRYIT_JS.split(DOCS_NOTE_0620[0]).join(DOCS_NOTE_0620[1])), "d4d58280048134a87325d75f01402b5a11dfe0e7e77ba9bdbfc51869fe0d00f7");
});

test("/home.js: served as JS with nosniff, parses, no innerHTML/eval, same endpoint + ref as /docs, never reads the payment object", async () => {
  const r = await get("/home.js", "*/*");
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/javascript/); assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  const js = await r.text(); assert.equal(js, HOME_JS);
  new Function(js);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function|document\.write/.test(js));
  assert.ok(js.includes('fetch("/v1/products/endpoint-spot-check?"'));
  assert.equal(HOME_REF, DOCS_TRYIT_REF); assert.ok(js.includes(JSON.stringify(DOCS_TRYIT_REF)));
  assert.ok(!/\bj\.payment\b|\bpm\.|\.pay_to\b|amount\.usd/.test(js), "the home card never shows a price or a payTo");
  for (const piece of ["function validate(", "function termStatus(", "function uiReason(", "function receiptHref(", 'form.addEventListener("submit"']) assert.ok(js.includes(piece) && DOCS_TRYIT_JS.includes(piece), piece);
  assert.ok(js.includes('"ArrowRight"') && js.includes('"Home"') && js.includes('"End"') && js.includes("aria-selected"), "keyboard tabs");
});

test("homepage: browsers on 402xagent.com only, strict CSP, one same-origin script, no badge, real tabs", async () => {
  const r = await get("/");
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/html/);
  assert.equal(r.headers.get("content-security-policy"), DOCS_CSP); assert.equal(HOME_CSP, DOCS_CSP);
  assert.equal(r.headers.get("vary"), "accept");
  const t = await r.text();
  assert.deepEqual([...t.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script src="/home.js" defer>']);
  assert.ok(!/ on[a-z]+="/i.test(t), "no inline handlers");
  assert.ok(!/agenteconomy|badge/i.test(t), "no badge");
  assert.ok(!/https?:\/\/(?!402xagent\.com|github\.com\/withgrokbot|www\.npmjs\.com\/package\/x402-spotcheck|api\.402xagent\.com|api\.402rates\.com|api\.automaton-sovereign|example\.com\/paid-endpoint|x\.com\/402xAgent)/.test(t.replace(/xmlns="[^"]+"/g, "")), "only own and named links");
  for (const id of ["tab-products", "tab-skips", "tab-dev"]) assert.ok(t.includes(`id="${id}"`));
  assert.match(t, /aria-selected="true" data-panel="products"/); assert.equal((t.match(/role="tabpanel"[^>]* hidden>/g) || []).length, 2);
  for (const tab of ["products", "dev"]) assert.ok(t.includes(`data-tab="${tab}"`), "nav " + tab);
  const header = t.slice(t.indexOf("<header"), t.indexOf("</header>"));
  assert.equal((header.match(/<a href="\/v1\/receipts">Receipts<\/a>/g) || []).length, 2, "Receipts in primary and mobile nav");
  assert.ok(!/<a href="[^"]*" data-tab="skips">Receipts<\/a>/.test(t), "Receipts nav must not intercept into the Latest skips tab");
  for (const a of ["/docs#endpoint-report", "/docs#payment-status", "/docs#watchtower", "/docs#facilitator-check", "/docs#hosted"]) assert.ok(t.includes(`href="${a}"`), a); // product cards (old anchors still resolve, 0.58.6)
  for (const a of ["/docs/check", "/docs/endpoint-report", "/docs/payment-status", "/docs/watchtower", "/docs/facilitator-check", "/docs/hosted", "/#audit-layer"]) assert.ok(t.includes(`href="${a}"`), "footer " + a); // 0.58.6 footer
  assert.ok(t.includes("const pay = wrapFetchWithPayment(spotCheckFetch(fetch), client);"), "copy one-liner");
  for (const x of HOME_EXAMPLES) assert.ok(t.includes(`data-url="${x.url}"`));
  for (const h of ["https://api.402xagent.com"]) assert.match((await get("/", undefined, h)).headers.get("content-type"), /application\/json/, h);
  assert.match((await get("/", "application/json")).headers.get("content-type"), /application\/json/);
});

test("trust card: no raw IPs in our data", () => {
  const t = homeHtml("https://402xagent.com", { now: NOW });
  assert.ok(t.includes("<strong>No raw IPs in our data</strong><p>The raw IP is never written to our data stores, only a salted hash.</p>"));
  assert.ok(!t.includes("Raw IPs are never stored"));
});

test("homepage product cards: real prices and terms from the code, flags respected", () => {
  const t = homeHtml("https://402xagent.com", { now: NOW });
  for (const s of ["$0.02<small>per check", "5 free / day", "$0.05<small>per report", "$0.02<small>per lookup", "$1<small>per 30 days", "7-day trial", "Free<small>rate-limited", "1,000 free<small>then $0.02; $0.01 past 1,000/month"]) assert.ok(t.includes(s), s);
  const off = homeHtml("https://402xagent.com", { now: NOW, endpointReport: false, watchtower: false });
  assert.ok(!off.includes("Endpoint Report") && !off.includes("Watchtower"), "unreleased products are not advertised");
  assert.ok(!/100%|every verdict carr/i.test(t.slice(t.indexOf("<body>"))), "no unverifiable signed-receipt claim");
});

test("proof strip: live crawl numbers, hidden when missing or stale", () => {
  const t = homeHtml("https://402xagent.com", { now: NOW });
  for (const k of ["endpoints_covered", "new_this_week", "recheck", "skip"]) assert.ok(t.includes(`<div class="proof-num">${RECEIPTS_META[k].toLocaleString("en-US")}</div>`), k);
  assert.ok(!homeHtml("https://402xagent.com", { now: NOW, meta: {} }).includes('class="proof"'), "no meta: no strip");
  assert.ok(!homeHtml("https://402xagent.com", { now: NOW + 30 * 86400000 }).includes('class="proof"'), "stale crawl: no strip");
  const part = homeHtml("https://402xagent.com", { now: NOW, meta: { crawled_at: RECEIPTS_META.crawled_at, endpoints_covered: 9 } });
  assert.equal((part.match(/class="proof-item"/g) || []).length, 1, "missing numbers are hidden one by one");
  assert.deepEqual(homeStats({ crawled_at: "nope", endpoints_covered: 5 }, NOW).covered, null);
});

test("latest skips: real crawl rows only (host, verdict, plain reason, date), no wallets/amounts, empty feed shows the caption only", () => {
  const rows = homeVerdicts(RECEIPTS, RECEIPTS_META, 6, NOW);
  assert.ok(rows.length > 0 && rows.length <= 6);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r), ["host", "verdict", "reason", "when"]);
    assert.ok(RECEIPTS.some((x) => new URL(x.url).hostname === r.host && x.verdict === r.verdict && plainReason(x.reason) === r.reason), r.host);
    assert.ok(!/0x[0-9a-f]{6}|\$\d|eip155|solana:/i.test(r.reason));
  }
  assert.equal(new Set(rows.map((r) => r.host)).size, rows.length, "one row per host");
  const t = homeHtml("https://402xagent.com", { now: NOW });
  const panel = t.slice(t.indexOf('id="panel-skips"'), t.indexOf('id="panel-dev"'));
  assert.ok(!/0x[0-9a-fA-F]{40}/.test(panel) && !/tx_hash|payment_payload|payer/i.test(panel));
  const empty = homeHtml("https://402xagent.com", { now: NOW, receipts: [] });
  const ep = empty.slice(empty.indexOf('id="panel-skips"'), empty.indexOf('id="panel-dev"'));
  const CAP = "Recent skips from the public crawl. A mismatch often just means the listing is out of date.";
  assert.ok(panel.includes(`<span>${CAP}</span>`), "exact caption");
  assert.ok(ep.includes(CAP) && !ep.includes('class="v-row"'));
  assert.ok(t.includes('data-panel="skips" type="button">Latest skips</button>') && !/Latest verdicts|panel-verdicts|tab-verdicts|data-tab="verdicts"/.test(t), "tab renamed, no stale anchors");
  // neutral reason wording, nothing about the seller
  assert.equal(plainReason("pays a different wallet than listed (0xabc listed, 0xdef)"), "Payment wallet differs from the listing");
  assert.equal(plainReason("asks for payment on a different network than listed (listed eip155:84532, offers eip155:8453)"), "Payment network differs from the listing");
  assert.equal(plainReason("asks a different price than listed (listed $0.01, asks $0.05)"), "Payment price differs from the listing");
  for (const r of rows) assert.doesNotMatch(r.reason, /^(pays|asks|wants)\b|they |seller/i, r.reason);
  assert.doesNotMatch(panel, /pays a different wallet|asks for payment|asks a different price/i);
  assert.doesNotMatch(HOME_JS.slice(HOME_JS.indexOf("function homeReason")), /return "(Pays|Asks|Wants)/, "checker reasons are neutral too");
  assert.equal(plainReason("something new (0xabc)"), null, "unknown reasons are dropped, not shown raw");
});

test("0.58.1 CSP allows Cloudflare Web Analytics on the homepage and /docs, nothing else changed", async () => {
  const want = "default-src 'none'; script-src 'self' https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src 'self' https://cloudflareinsights.com; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  assert.equal(DOCS_CSP, want); assert.equal(HOME_CSP, want);
  for (const p of ["/", "/docs"]) {
    const csp = (await get(p)).headers.get("content-security-policy");
    assert.equal(csp, want, p);
    const dir = Object.fromEntries(csp.split(/;\s*/).map((d) => { const [k, ...v] = d.split(" "); return [k, v]; }));
    assert.deepEqual(dir["script-src"], ["'self'", "https://static.cloudflareinsights.com"], p);
    assert.deepEqual(dir["connect-src"], ["'self'", "https://cloudflareinsights.com"], p);
    assert.ok(!/unsafe-(inline|eval)/.test(dir["script-src"].join(" ")), p);
  }
});

test("0.58.2 crawl dates line under the proof strip: absolute dates from the crawl data, each part hidden when missing", () => {
  const H = (meta, now) => homeHtml("https://402xagent.com", { now, meta });
  const T = Date.parse("2026-10-28T17:00:00Z");
  const m = (crawled_at) => ({ ...RECEIPTS_META, crawled_at });
  // Tuesday crawl -> next Tuesday; dates follow the data, not hardcoded
  assert.deepEqual(homeCrawlDates(m("2026-10-27T17:36:57Z"), T), { last: "Oct 27", next: "Nov 3", text: "Last crawl Oct 27 \u00b7 next crawl Nov 3" });
  assert.equal(homeCrawlDates(m("2026-11-03T14:00:00Z"), Date.parse("2026-11-04T00:00:00Z")).text, "Last crawl Nov 3 \u00b7 next crawl Nov 10");
  assert.equal(homeCrawlDates(m("2026-12-29T14:00:00Z"), Date.parse("2026-12-30T00:00:00Z")).text, "Last crawl Dec 29 \u00b7 next crawl Jan 5");
  // rendered directly after the proof strip, absolute dates only
  const t = H(m("2026-10-27T17:36:57Z"), T);
  assert.match(t, /<\/div><\/div>\n<div class="crawl-dates" id="crawl-dates"><div class="wrap"><span>Last crawl Oct 27 · next crawl Nov 3<\/span><\/div><\/div>/);
  assert.ok(t.indexOf('id="proof"') < t.indexOf('id="crawl-dates"') && t.indexOf('id="crawl-dates"') < t.indexOf('id="how"'));
  assert.ok(!/crawl-dates[^<]*<div class="wrap"><span>[^<]*(ago|today|yesterday|tomorrow|in \d)/i.test(t));
  // next date already past (a missed crawl): only the last part
  assert.deepEqual(homeCrawlDates(m("2026-10-13T17:00:00Z"), T), { last: "Oct 13", next: null, text: "Last crawl Oct 13" });
  assert.match(H(m("2026-10-13T17:00:00Z"), T), /<div class="crawl-dates solo" id="crawl-dates"><div class="wrap"><span>Last crawl Oct 13<\/span><\/div><\/div>/); // strip hidden (stale), line alone
  // last date unusable (in the future): only the next part
  assert.deepEqual(homeCrawlDates(m("2026-11-10T17:00:00Z"), T), { last: null, next: "Nov 17", text: "Next crawl Nov 17" });
  // both missing: no line at all
  for (const bad of [undefined, null, "", "not a date"]) {
    assert.deepEqual(homeCrawlDates(m(bad), T), { last: null, next: null, text: null });
    const h = H(m(bad), T);
    assert.ok(!h.includes('id="crawl-dates"') && !/Last crawl|Next crawl|next crawl/.test(h.replace(/<style>[\s\S]*?<\/style>/, "")));
  }
  assert.equal(homeCrawlDates(null, T).text, null);
});

test("homepage polish: audience line, live skips under the crawl stats, install visible, products secondary", () => {
  const t = homeHtml("https://402xagent.com", { now: NOW });
  assert.ok(t.includes(`<p class="hero-audience">A pre-payment check for agents that pay x402 (HTTP 402) APIs.</p>`));
  assert.ok(t.indexOf('id="proof"') < t.indexOf('id="recent-skips"') && t.indexOf('id="recent-skips"') < t.indexOf('id="how"'), "skips preview sits under the crawl stats");
  assert.ok(t.indexOf('id="install"') < t.indexOf('id="explore"'), "one-liner is visible before the product grid");
  assert.match(t, /id="install"[\s\S]*wrapFetchWithPayment\(spotCheckFetch\(fetch\), client\)/);
  assert.ok(!t.slice(t.indexOf('id="install"'), t.indexOf('id="explore"')).includes(" hidden"), "install is not hidden");
  const preview = t.slice(t.indexOf('id="recent-skips"'), t.indexOf('id="how"'));
  const rows = homeVerdicts(RECEIPTS, RECEIPTS_META, 5, NOW);
  assert.ok(rows.length >= 3 && rows.length <= 5);
  for (const r of rows) assert.ok(preview.includes(r.host) && preview.includes(r.reason), r.host);
  assert.ok(!/0x[0-9a-fA-F]{40}/.test(preview));
  assert.match(t, /<div class="kicker">Products<\/div><h2>Start with a check. Stay for the proof.<\/h2>/);
});

test("homepage polish: og image, status footer, contrast, no heading skip", () => {
  const t = homeHtml("https://402xagent.com", { now: NOW });
  assert.match(t, /<meta property="og:image" content="https:\/\/402xagent\.com\/og\.png">/);
  assert.match(t, /<meta property="og:image:width" content="1200">/);
  assert.match(t, /<meta property="og:image:height" content="630">/);
  assert.match(t, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(t, /<p class="footer-heading">Company<\/p><ul><li><a href="\/status">Status<\/a>/);
  assert.ok(!t.includes('href="/health">Status') && !/<footer[\s\S]*<h4>/.test(t));
  assert.match(t, /\.kicker\{[^}]*color:var\(--accent-hover\)/);
  assert.match(t, /\.free-tag\{[^}]*color:var\(--accent-hover\)/);
  assert.match(t, /A payee guard \(a separate library, such as INAM, that can block payments to listed payees\)/);
});
