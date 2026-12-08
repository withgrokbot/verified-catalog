// Traffic labels (measurement only): human | likely_bot | verified_bot | agent, written to Analytics Engine next to the
// existing vc_lookups events. Nothing here changes an answer, a status, a header, a quota or a price.
//
// Where it is stored (existing dataset vc_lookups; no new blob, so old readers see no change):
//   double7 = label code (1 human, 2 likely_bot, 3 verified_bot, 4 agent; 0 / absent = written before this existed)
//   double8 = rule id that decided the label (RULES below)
//   double9 = bit flags of the signals seen (FLAGS below), including which signals were present at all
// No ASN, IP, TLS hash or header value is stored: only the label, the rule id and yes/no flags.
//
// What the zone's plan really exposes to the Worker (Free plan; checked in Workers Logs 2026-12-08):
//   present:  cf.verifiedBotCategory (when Cloudflare recognises the bot), cf.asn, cf.asOrganization, cf.country, cf.colo,
//             cf.httpProtocol (HTTP/1.1 vs 2 vs 3), cf.tlsVersion, cf.tlsCipher, cf.tlsClientExtensionsSha1 (+ Le, ciphers sha1, hello length: a TLS
//             fingerprint close to JA3), cf.clientTcpRtt, cf.requestHeaderNames
//   absent:   cf.botManagement (score, verifiedBot, ja3Hash, ja4: Enterprise Bot Management), cf.clientTrustScore
// The code reads the Enterprise fields when they exist, so an upgrade needs no change; until then flag BM_PRESENT stays 0.

export const LABELS = Object.freeze({ human: 1, likely_bot: 2, verified_bot: 3, agent: 4 });
export const LABEL_NAMES = Object.freeze(["unlabeled", "human", "likely_bot", "verified_bot", "agent"]);

export const RULES = Object.freeze({
  10: "self test traffic",
  20: "Cloudflare verified bot (cf.verifiedBotCategory or cf.botManagement.verifiedBot)",
  25: "Cloudflare bot score / client trust score says automated",
  30: "payment header or paid / payment route or MCP: an agent client",
  40: "bot tag already used by the Worker (crawler UA not verified, uptime, indexer, scanner, example-param, ssrf-probe)",
  50: "headless user agent, or browser UA without any of the headers every browser sends",
  55: "empty user agent",
  60: "browser UA from a data-center network",
  63: "browser UA over HTTP/1.x (real browsers speak HTTP/2 or 3 to Cloudflare)",
  65: "browser UA with a TLS fingerprint seen on script clients",
  70: "browser UA calling an API route without browser headers",
  80: "browser UA with browser headers from a non-data-center network",
  90: "named SDK / API client",
  95: "non-browser client reading pages with no name or client id",
});

export const FLAGS = Object.freeze({
  CF_VERIFIED: 1, BM_PRESENT: 2, DATACENTER: 4, BROWSER_UA: 8, BROWSER_HEADERS: 16, HEADLESS: 32, CRAWLER_UA: 64, SDK_UA: 128,
  PAYMENT: 256, CLIENT_DECLARED: 512, SCRIPT_TLS: 1024, LEGACY_TAG: 2048, ASN_PRESENT: 4096, TRUST_PRESENT: 8192, TLS_PRESENT: 16384, HEADERS_UNKNOWN: 32768, HTTP1: 65536,
});

const BOT_TAGS = new Set(["uptime", "crawler", "indexer", "scanner", "example-param", "ssrf-probe"]);
const BROWSER_UA = /^(Mozilla\/|Opera\/)/;
const HEADLESS_UA = /(headlesschrome|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse|chrome-lighthouse|electron\/)/i;
const SDK_UA = /^(node|undici|axios|got|node-fetch|bun|deno|python-requests|python-httpx|python-urllib|python|aiohttp|httpx|requests|urllib|go-http-client|okhttp|java|apache-httpclient|curl|wget|libwww-perl|ruby|faraday|php|guzzlehttp|reqwest|hyper|ureq|rust|dart|postman|insomnia|httpie|x402|mcp|claude|cursor|openai|anthropic|langchain|agent)/i;
const NAMED_MONITOR_UA = /(monitor|probe|prober|auditor|canary|scanner|crawler|indexer|conformance|checker|ranking|observer|spider)/i;
// Big cloud / hosting networks (ASN). Home, mobile and office networks are not here. Cloudflare WARP (13335) is left out on purpose: real people use it.
const DC_ASNS = new Set([16509, 14618, 15169, 396982, 8075, 14061, 24940, 16276, 63949, 20473, 31898, 45102, 37963, 132203, 51167, 60781, 28753, 12876, 9009, 20940, 36351, 46606, 55286, 53667, 19318, 23470, 62240, 207990, 197540, 213230, 209366, 398101, 40021, 8100, 62904, 49981, 133752, 138915, 141995, 54825, 132817]);
const DC_ORG = /(amazon|aws|google (cloud|llc)|microsoft|azure|digitalocean|hetzner|ovh|linode|akamai|vultr|oracle|alibaba|tencent|huawei cloud|contabo|leaseweb|scaleway|m247|datacamp|ionos|hostinger|hosting|datacenter|data center|colocation|server|vps|cloud|serverius|psychz|quadranet|frantech|zenlayer|ucloud|rackspace|choopa|packet|equinix|cdn77|hostwinds|namecheap|godaddy|dedibox|online s\.a\.s|selectel|timeweb|aeza|stark industries|semrush|ahrefs)/i;
// TLS fingerprints (cf.tlsClientExtensionsSha1) that real script clients send but browsers never do; filled from log analysis, empty = rule off.
export const SCRIPT_TLS = new Set([]);

/** Pull the signals out of a live request. Never throws. */
export function requestSignals(req) {
  try {
    const h = (k) => req.headers.get(k) || "";
    const cf = req.cf || {};
    const bm = cf.botManagement && typeof cf.botManagement === "object" ? cf.botManagement : null;
    const trust = Number(cf.clientTrustScore);
    return {
      ua: h("user-agent"), sfm: h("sec-fetch-mode").slice(0, 12), al: !!h("accept-language"), chua: !!h("sec-ch-ua"),
      pay: !!(h("payment-signature") || h("x-payment")),
      asn: Number(cf.asn) || 0, org: String(cf.asOrganization || "").slice(0, 80), vbc: String(cf.verifiedBotCategory || ""),
      bm: bm ? { score: Number(bm.score), verified: bm.verifiedBot === true } : null,
      trust: Number.isFinite(trust) && trust > 0 ? trust : 0,
      tls: String(cf.tlsClientExtensionsSha1 || ""), hp: String(cf.httpProtocol || "").slice(0, 8),
    };
  } catch (_) { return { ua: "" }; }
}

export function isDatacenter(asn, org) { return DC_ASNS.has(Number(asn)) || (!!org && DC_ORG.test(org)); }

/**
 * sig: output of requestSignals (any field may be missing: sfm/al/chua undefined = headers unknown, as in old rows).
 * ctx: { tag, product, access, client, ref, payer } read from the data point (blob6, blob16, blob13, blob1, blob11, blob15).
 * Returns { label, rule, flags }.
 */
export function classify(sig = {}, ctx = {}) {
  const ua = String(sig.ua || "");
  const fam = (ua.match(/^[A-Za-z][\w.\-]*/) || ["none"])[0];
  const tag = String(ctx.tag || "");
  const product = String(ctx.product || "");
  const access = String(ctx.access || "");
  const headersKnown = sig.sfm !== undefined || sig.al !== undefined || sig.chua !== undefined;
  const browserHeaders = headersKnown && (!!sig.sfm || !!sig.al || !!sig.chua);
  const dc = isDatacenter(sig.asn, sig.org);
  const browser = BROWSER_UA.test(ua);
  const headless = HEADLESS_UA.test(ua) || tag === "headless" || (browser && headersKnown && !browserHeaders && (product === "view" || product === ""));
  const payment = !!sig.pay || ["mcp", "paystatus", "pack", "lookup-paid"].includes(product) || /^(paid|paid-unstored|payment-failed|payment-reused|payment-pending)$/.test(access) || !!ctx.payer;
  const declared = /^c:/.test(String(ctx.client || "")) || !!ctx.ref;
  const http1 = /^HTTP\/1\.[01]$/.test(String(sig.hp || ""));
  const scriptTls = !!sig.tls && SCRIPT_TLS.has(sig.tls);
  let flags = 0;
  const f = (bit, on) => { if (on) flags |= bit; };
  f(FLAGS.CF_VERIFIED, !!sig.vbc || !!(sig.bm && sig.bm.verified)); f(FLAGS.BM_PRESENT, !!sig.bm); f(FLAGS.DATACENTER, dc);
  f(FLAGS.BROWSER_UA, browser); f(FLAGS.BROWSER_HEADERS, browserHeaders); f(FLAGS.HEADLESS, headless);
  f(FLAGS.CRAWLER_UA, tag === "crawler"); f(FLAGS.SDK_UA, SDK_UA.test(ua)); f(FLAGS.PAYMENT, payment); f(FLAGS.CLIENT_DECLARED, declared);
  f(FLAGS.SCRIPT_TLS, scriptTls); f(FLAGS.LEGACY_TAG, BOT_TAGS.has(tag)); f(FLAGS.ASN_PRESENT, !!sig.asn); f(FLAGS.TRUST_PRESENT, !!sig.trust);
  f(FLAGS.TLS_PRESENT, !!sig.tls); f(FLAGS.HTTP1, http1); f(FLAGS.HEADERS_UNKNOWN, !headersKnown);
  const out = (label, rule) => ({ label: LABELS[label], rule, flags });
  if (tag === "self") return out("agent", 10);
  if (sig.vbc || (sig.bm && sig.bm.verified)) return out("verified_bot", 20);
  if ((sig.bm && sig.bm.score >= 1 && sig.bm.score < 30) || (sig.trust && sig.trust < 30)) return out("likely_bot", 25);
  if (payment) return out("agent", 30);
  if (BOT_TAGS.has(tag)) return out("likely_bot", 40);
  if (headless) return out("likely_bot", 50);
  if (!ua) return out("likely_bot", 55);
  if (browser) {
    if (dc) return out("likely_bot", 60);
    if (http1) return out("likely_bot", 63);
    if (scriptTls) return out("likely_bot", 65);
    if (product !== "view" && product !== "" && !(headersKnown && browserHeaders)) return out("likely_bot", 70);
    return out("human", 80);
  }
  if (NAMED_MONITOR_UA.test(ua)) return out("likely_bot", 40); // a named monitor / prober / auditor is automation, not an agent doing a task
  if (SDK_UA.test(ua) || declared || (product && product !== "view")) return out("agent", 90);
  return out("likely_bot", 95);
}

/** Add double7..9 to a vc_lookups data point (returns a new point; never throws, never touches blobs or doubles 1-6). */
export function labelPoint(dp, sig) {
  try {
    if (!dp || !Array.isArray(dp.doubles) || dp.doubles.length !== 6) return dp;
    const b = dp.blobs || [];
    const r = classify(sig, { tag: b[5], product: b[15], access: b[12], client: b[0], ref: b[10], payer: b[14] });
    return { ...dp, doubles: [...dp.doubles, r.label, r.rule, r.flags] };
  } catch (_) { return dp; }
}

/** env copy whose LOOKUPS binding labels each point with this request's signals. Same env when there is no binding. */
export function withTrafficLabel(req, env) {
  try {
    const orig = env && env.LOOKUPS;
    if (!orig || typeof orig.writeDataPoint !== "function") return env;
    let sig = null;
    return { ...env, LOOKUPS: { writeDataPoint(dp) { sig = sig || requestSignals(req); return orig.writeDataPoint(labelPoint(dp, sig)); } } };
  } catch (_) { return env; }
}

// ---- behaviour (second stage, over a client's rows for one UTC day; run by the report, not per request) ----
export const BEHAVIOUR = Object.freeze({ MAX_PER_MIN: 12, SWEEP_PATHS: 25, SKIP_MIN: 10, SKIP_SHARE: 0.8 });

/**
 * agg: { n, maxPerMin, distinctPaths, skipRows, assetLoads (null = not measured), pageViews }.
 * Returns the reasons to demote a "human" client-day to likely_bot ([] = keep).
 */
export function behaviourReasons(agg) {
  const why = [];
  if (agg.maxPerMin >= BEHAVIOUR.MAX_PER_MIN) why.push("rate");
  if (agg.distinctPaths >= BEHAVIOUR.SWEEP_PATHS) why.push("sweep");
  if (agg.skipRows >= BEHAVIOUR.SKIP_MIN && agg.skipRows / Math.max(1, agg.n) >= BEHAVIOUR.SKIP_SHARE) why.push("skip_heavy");
  if (agg.assetLoads === 0 && agg.pageViews >= 3) why.push("no_assets");
  return why;
}
