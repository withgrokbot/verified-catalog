// Endpoint spot-check: probe of a public URL (blocks private, loopback and link-local addresses on every redirect hop) for an x402 PAYMENT-REQUIRED challenge.
// NEVER sends PAYMENT-SIGNATURE / X-PAYMENT / settles to the target. Probe only (GET/HEAD).
import { qualityMeta } from "./quality.js";
import { wafSignature } from "./transient.js"; // 0.55.0

export const SPOT_ID = "endpoint-spot-check";
export const SPOT_SERVICE_NAME = "402xAgent";
export const BRAND = "402xAgent";
// 0.17.0: 402xagent.com is canonical (links, docs, discovery). Every host serves the same Worker and payments.
export const CANON_ORIGIN = "https://402xagent.com";
export const API_ORIGIN = "https://api.402xagent.com";
export const BRAND_HOSTS = [API_ORIGIN, CANON_ORIGIN];
export const LEGACY_ORIGIN = "https://verified-catalog-lookup.withgrokbot.workers.dev";
// Older hosts (internal list, never printed): browser page views 301 to 402xagent.com, API/x402/MCP keep answering.
export const OLD_HOSTNAMES = ["payscout.dev", "api.payscout.dev", "verified-catalog-lookup.withgrokbot.workers.dev"];
export const SPOT_TAGS = ["x402", "402xagent", "pre-payment-check", "probe", "catalog", "agents"];
// 0.58.9: Bazaar service metadata on the resource object of every 402xAgent check-family 402 (x402 v2 specs/extensions/
// bazaar.md "Service Metadata on resource": serviceName <= 32 printable ASCII, tags <= 5 entries, iconUrl absolute http(s),
// PNG/JPG/WebP/GIF). One serviceName for the whole host so directories group the routes as one service. The x402 spec has
// no category or provider/website field; directories (Agentic.Market) fill those from their own enrichment.
export const BAZAAR_SERVICE_NAME = "402xAgent Check";
export const BAZAAR_ICON_URL = "https://402xagent.com/apple-touch-icon.png";
export const BAZAAR_META = Object.freeze({
  spot: { tags: ["x402", "pre-payment-check", "payment-verification", "signed-receipts", "infra"],
    description: (c) => `Unpaid probe of an x402 URL: pay, skip or recheck verdict on its live terms (payTo, network, asset, price), with an Ed25519-signed receipt. Never pays the target. $${c.priceUsd} USDC on Base or Solana after ${c.freePerDay} free checks per UTC day.` },
  lookup: { tags: ["x402", "catalog", "reliability", "receipts", "infra"] },
  paymentStatus: { tags: ["x402", "payments", "reconcile", "base", "usdc"] },
  report: { tags: ["x402", "reports", "drift", "receipts", "base"] },
  watch: { tags: ["x402", "monitoring", "webhooks", "drift", "base"] },
  feed: { tags: ["x402", "data-feed", "drift", "monitoring", "base"] },
});
/** 0.58.9: serviceName + tags + iconUrl for a resource object (kind = a BAZAAR_META key). */
export const bazaarServiceMeta = (kind) => ({ serviceName: BAZAAR_SERVICE_NAME, tags: [...BAZAAR_META[kind].tags], iconUrl: BAZAAR_ICON_URL });
export const SPOT_DEFAULT_PRICE_ATOMIC = "20000"; // $0.02 USDC (0.38.0: flat; the per-request price is SPOT_PAID_ATOMIC)
export const SPOT_DEFAULT_FREE_PER_DAY = 5;
export const SPOT_PAID_PER_HOUR = 30;
export const SPOT_FETCH_TIMEOUT_MS = 8000; // 0.56.0: default of PROBE_TIMEOUT_MS, one budget per target (all hops + body), see breaker.js
export const DNS_RETRY_DELAY_MS = 300; // 0.55.0: pause before the single DNS retry
export const SPOT_MAX_BODY = 65536;
export const SPOT_MAX_REDIRECTS = 3;
export const SPOT_MAX_CONCURRENT = 4;
export const SPOT_QUOTA_COUNTER = "spotcheck";
export const SPOT_RATE_COUNTER = "spotcheck-paid-h";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google",
  "metadata",
]);

let inflight = 0;

export function _resetSpotInflight() {
  inflight = 0;
}

function ipv4Parts(ip) {
  const p = String(ip).split(".").map((x) => parseInt(x, 10));
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return p;
}

export function isBlockedIPv4(ip) {
  const p = ipv4Parts(ip);
  if (!p) return false;
  const [a, b, c] = p;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10 (treat as private)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments (0.51.1)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking (0.51.1)
  if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255 broadcast (0.51.1)
  return false;
}

// 0.51.1: full RFC 4291 parsing, including an embedded dotted IPv4 tail anywhere (::a.b.c.d, ::ffff:a.b.c.d,
// 64:ff9b::a.b.c.d). WHATWG URL rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1], so the hex form must be caught too.
function expandIPv6(ip) {
  let s = String(ip).toLowerCase().trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  s = s.split("%")[0]; // strip zone id
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const q = ipv4Parts(dotted[2]);
    if (!q) return null;
    s = dotted[1] + ((q[0] << 8) | q[1]).toString(16) + ":" + ((q[2] << 8) | q[3]).toString(16);
  }
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (head.length + tail.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  if ([...head, ...tail].some((h) => h.length < 1 || h.length > 4)) return null;
  const full = [...head, ...Array(missing).fill("0"), ...tail].map((h) => parseInt(h, 16));
  if (full.length !== 8 || full.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return { parts: full };
}
const v4of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

export function isBlockedIPv6(ip) {
  const ex = expandIPv6(ip);
  if (!ex) return true; // unparseable -> block
  const p = ex.parts;
  const zero = (from, to) => p.slice(from, to).every((x) => x === 0);
  if (zero(0, 8)) return true; // :: unspecified
  if (zero(0, 7) && p[7] === 1) return true; // ::1 loopback
  if (zero(0, 5) && p[5] === 0xffff) return true; // ::ffff:0:0/96 IPv4-mapped (any embedded v4): never a legitimate v6 target
  if (zero(0, 4) && p[4] === 0xffff && p[5] === 0) return true; // ::ffff:0:0:0/96 IPv4-translated
  if (zero(0, 6)) return true; // ::/96 IPv4-compatible (deprecated)
  if (p[0] === 0x64 && p[1] === 0xff9b && zero(2, 6)) return isBlockedIPv4(v4of(p[6], p[7])); // 64:ff9b::/96 NAT64
  if (p[0] === 0x64 && p[1] === 0xff9b && p[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  if (p[0] === 0x2002) return isBlockedIPv4(v4of(p[1], p[2])); // 2002::/16 6to4
  if (p[0] === 0x0100 && zero(1, 4)) return true; // 100::/64 discard
  if ((p[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((p[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((p[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((p[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedIp(ip) {
  if (!ip) return true;
  const s = String(ip).trim();
  if (ipv4Parts(s)) return isBlockedIPv4(s);
  if (s.includes(":")) return isBlockedIPv6(s);
  // Not an IP literal (e.g. leftover hostname) — treat as blocked when used as an address check.
  return true;
}

export function hostnameBlocked(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h === "metadata.google.internal") return true;
  // bare IP as hostname
  if (ipv4Parts(h)) return isBlockedIPv4(h);
  if (h.includes(":")) return isBlockedIPv6(h);
  return false;
}

/** Resolve A/AAAA via Cloudflare DoH. Injectable for tests. */
export async function resolveHost(hostname, fetchImpl = fetch, opts = {}) {
  const name = String(hostname).toLowerCase().replace(/\.$/, "");
  if (ipv4Parts(name)) return [name];
  if (name.includes(":")) return [name];
  const out = [];
  for (const type of ["A", "AAAA"]) {
    // 0.55.0: the one DNS retry adds do=false (the documented default, so the same question) to get its own edge-cache key
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}` + (opts.retry ? "&do=false" : "");
    const want = type === "A" ? 1 : 28;
    try {
      const r = await fetchImpl(url, { headers: { accept: "application/dns-json" }, cf: { cacheTtl: 30 } });
      if (!r.ok) continue;
      const j = await r.json();
      for (const ans of j.Answer || []) {
        // Only A/AAAA address records — ignore CNAMEs (type 5) so hostnames are never treated as IPs.
        if (!ans || ans.type !== want || typeof ans.data !== "string") continue;
        const data = ans.data.replace(/\.$/, "");
        if (type === "A" && ipv4Parts(data)) out.push(data);
        if (type === "AAAA" && data.includes(":")) out.push(data);
      }
    } catch (_) {
      /* ignore DoH failures; caller may still block on empty */
    }
  }
  return [...new Set(out)];
}

/**
 * Validate URL for outbound probe. Returns { ok, url?, reason?, ssrf_blocked? }.
 * resolveHostFn optional for tests.
 */
export async function assertSafeUrl(raw, { resolveHostFn = resolveHost, fetchImpl = fetch, retry = false } = {}) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch (_) {
    return { ok: false, ssrf_blocked: true, reason: "invalid url" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, ssrf_blocked: true, reason: "only http/https allowed" };
  }
  if (u.username || u.password) {
    return { ok: false, ssrf_blocked: true, reason: "url credentials not allowed" };
  }
  const host = u.hostname;
  if (hostnameBlocked(host)) {
    return { ok: false, ssrf_blocked: true, reason: "blocked host or private address" };
  }
  const addrs = (await resolveHostFn(host, fetchImpl, retry ? { retry: true } : undefined)) || [];
  if (!addrs.length) {
    // Fail closed when we cannot resolve (avoids blind fetch to unknown). 0.55.0: dns_failed marks it for the probe.
    return { ok: false, ssrf_blocked: true, dns_failed: true, reason: "dns resolve failed or empty" };
  }
  for (const a of addrs) {
    if (isBlockedIp(a)) {
      return { ok: false, ssrf_blocked: true, reason: "url resolves to a private or link-local address" };
    }
  }
  return { ok: true, url: u };
}

function atomicToUsd(atomic) {
  const n = Number(atomic);
  if (!Number.isFinite(n)) return null;
  return Number((n / 1e6).toFixed(6));
}

/** Summarize x402 accepts entries (v1 or v2 shapes). */
export function summarizeAccepts(accepts) {
  if (!Array.isArray(accepts)) return [];
  return accepts.slice(0, 8).map((a) => {
    if (!a || typeof a !== "object") return { raw: true };
    const amount = a.amount ?? a.maxAmountRequired ?? null;
    return {
      scheme: a.scheme || null,
      network: a.network || null,
      asset: a.asset || null,
      amount: amount != null ? String(amount) : null,
      payTo: a.payTo || null,
      amount_usd: amount != null ? atomicToUsd(amount) : null,
      maxTimeoutSeconds: Number.isFinite(Number(a.maxTimeoutSeconds)) && Number(a.maxTimeoutSeconds) > 0 ? Number(a.maxTimeoutSeconds) : null,
      validBefore: a.validBefore ?? (a.extra && a.extra.validBefore) ?? null,
      ...(a.extra && typeof a.extra.feePayer === "string" ? { feePayer: a.extra.feePayer.slice(0, 64) } : {}), // SVM exact/upto (0.23.0)
    };
  });
}

export function parseX402Challenge({ status, headers, bodyText }) {
  let challenge = null;
  const pr = headers.get("payment-required") || headers.get("PAYMENT-REQUIRED") || "";
  if (pr) {
    try {
      const bin = atob(String(pr).trim());
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      challenge = JSON.parse(new TextDecoder().decode(bytes));
    } catch (_) {
      challenge = null;
    }
  }
  let bodyObj = null;
  if (bodyText) {
    try {
      bodyObj = JSON.parse(bodyText);
    } catch (_) {
      bodyObj = null;
    }
  }
  if (!challenge && bodyObj && (bodyObj.accepts || bodyObj.x402Version || bodyObj.error === "payment_required")) {
    challenge = bodyObj;
  }
  const present = !!(challenge && (Array.isArray(challenge.accepts) || challenge.x402Version || status === 402));
  const accepts = summarizeAccepts((challenge && challenge.accepts) || (bodyObj && bodyObj.accepts) || []);
  let quoted = null;
  if (accepts.length && accepts[0].amount_usd != null) quoted = accepts[0].amount_usd;
  else if (bodyObj && bodyObj.price != null) {
    const m = String(bodyObj.price).replace(/[^0-9.]/g, "");
    const n = Number(m);
    if (Number.isFinite(n)) quoted = n;
  }
  const shapeValid =
    present &&
    accepts.length > 0 &&
    accepts.some((a) => a.scheme && a.network && (a.asset || a.amount != null));
  return {
    x402_challenge: present,
    accepts,
    quoted_price_usd: quoted,
    known_answer: shapeValid ? true : present ? false : null,
    x402_version: challenge && challenge.x402Version != null && Number.isFinite(Number(challenge.x402Version)) ? Number(challenge.x402Version) : null, // 0.46.0 receipt_v2
    challenge_error: challenge && challenge.error ? String(challenge.error).slice(0, 200) : null,
  };
}

export async function readBodyCapped(resp, max = SPOT_MAX_BODY) {
  const reader = resp.body && typeof resp.body.getReader === "function" ? resp.body.getReader() : null;
  if (!reader) {
    const t = await resp.text();
    const truncated = t.length > max;
    return { text: truncated ? t.slice(0, max) : t, truncated, bytes: Math.min(t.length, max) };
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    const remain = max - total;
    if (remain <= 0) {
      truncated = true;
      try {
        await reader.cancel();
      } catch (_) {}
      break;
    }
    if (value.length > remain) {
      chunks.push(value.slice(0, remain));
      total += remain;
      truncated = true;
      try {
        await reader.cancel();
      } catch (_) {}
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  return { text: new TextDecoder().decode(merged), truncated, bytes: total };
}

/**
 * Probe a URL for x402 challenge. Never attaches payment headers.
 * opts.fetchImpl / resolveHostFn injectable for tests.
 */
export async function spotProbe(rawUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const resolveHostFn = opts.resolveHostFn || resolveHost;
  const timeoutMs = opts.timeoutMs ?? SPOT_FETCH_TIMEOUT_MS;
  const maxBody = opts.maxBody ?? SPOT_MAX_BODY;
  // 0.7.0: POST-only x402 endpoints answer GET with 404/405, so callers may ask for a POST probe (empty JSON body).
  const method = String(opts.method || "GET").toUpperCase() === "POST" ? "POST" : "GET";

  // opts.dnsFailedOnce: the caller's own SSRF gate already made the first lookup and it failed -> go straight to the retry
  let safe0 = opts.dnsFailedOnce ? { ok: false, ssrf_blocked: true, dns_failed: true, reason: "dns resolve failed or empty" } : await assertSafeUrl(rawUrl, { resolveHostFn, fetchImpl });
  // 0.55.0: a DNS failure gets exactly one retry. Still failing: recheck/dns_error (the URL is never fetched).
  let dnsRetried = false;
  if (!safe0.ok && safe0.dns_failed) {
    dnsRetried = true;
    const delay = opts.dnsRetryDelayMs ?? DNS_RETRY_DELAY_MS;
    if (delay > 0) await new Promise((res) => setTimeout(res, delay));
    safe0 = await assertSafeUrl(rawUrl, { resolveHostFn, fetchImpl, retry: true });
    if (!safe0.ok && safe0.dns_failed) {
      return {
        reachable: false,
        http_status: null,
        latency_ms: null,
        ssrf_blocked: false,
        dns_error: true,
        dns_retried: true,
        error: "dns resolve failed (after one retry)",
        x402_challenge: false,
        accepts: [],
        quoted_price_usd: null,
        known_answer: null,
        body_truncated: false,
      };
    }
  }
  if (!safe0.ok) {
    return {
      reachable: false,
      http_status: null,
      latency_ms: null,
      ssrf_blocked: true,
      error: safe0.reason,
      x402_challenge: false,
      accepts: [],
      quoted_price_usd: null,
      known_answer: null,
      body_truncated: false,
    };
  }

  if (inflight >= SPOT_MAX_CONCURRENT) {
    return {
      reachable: false,
      http_status: null,
      latency_ms: null,
      ssrf_blocked: false,
      error: "too many concurrent probes; retry shortly",
      x402_challenge: false,
      accepts: [],
      quoted_price_usd: null,
      known_answer: null,
      body_truncated: false,
    };
  }

  inflight++;
  const started = Date.now();
  let current = safe0.url;
  // 0.56.0: per-target timeout. One deadline for the whole probe (every redirect hop and the body read); before 0.56.0
  // each hop had its own 8 s and the body read had none. Running out of time is "fetch timeout" -> recheck/timeout.
  const deadline = started + timeoutMs;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort("timeout"), timeoutMs);
  const timedOut = (status = null, what = "fetch timeout") => ({
    reachable: false,
    http_status: status,
    latency_ms: Date.now() - started,
    ssrf_blocked: false,
    error: what,
    timeout_ms: timeoutMs,
    x402_challenge: false,
    accepts: [],
    quoted_price_usd: null,
    known_answer: null,
    body_truncated: false,
  });
  try {
    for (let hop = 0; hop <= SPOT_MAX_REDIRECTS; hop++) {
      if (Date.now() >= deadline) return timedOut();
      let resp;
      try {
        const headers = {
          accept: "application/json, text/plain, */*",
          "user-agent": typeof opts.userAgent === "string" && opts.userAgent ? opts.userAgent : "verified-catalog-spotcheck/0.7.0", // 0.75.0: cron probes may rotate a generic client string (SCORE_PROBES=1)
          // Explicitly do NOT send payment headers
        };
        const init = { method, redirect: "manual", signal: ac.signal, headers };
        if (method === "POST") {
          headers["content-type"] = "application/json";
          init.body = "{}";
        }
        resp = await fetchImpl(current.toString(), init);
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        const timed = ac.signal.aborted || /timeout|aborted|AbortError/i.test(msg) || (e && e.name === "AbortError");
        if (timed) return timedOut();
        return {
          reachable: false,
          http_status: null,
          latency_ms: Date.now() - started,
          ssrf_blocked: false,
          error: "fetch failed",
          x402_challenge: false,
          accepts: [],
          quoted_price_usd: null,
          known_answer: null,
          body_truncated: false,
        };
      }

      // Redirect hop: re-validate Location
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get("location");
        if (!loc) {
          return {
            reachable: true,
            http_status: resp.status,
            latency_ms: Date.now() - started,
            ssrf_blocked: false,
            error: "redirect without location",
            x402_challenge: false,
            accepts: [],
            quoted_price_usd: null,
            known_answer: null,
            body_truncated: false,
          };
        }
        let next;
        try {
          next = new URL(loc, current);
        } catch (_) {
          return {
            reachable: true,
            http_status: resp.status,
            latency_ms: Date.now() - started,
            ssrf_blocked: true,
            error: "redirect to invalid url",
            x402_challenge: false,
            accepts: [],
            quoted_price_usd: null,
            known_answer: null,
            body_truncated: false,
          };
        }
        const safeHop = await assertSafeUrl(next.toString(), { resolveHostFn, fetchImpl });
        if (!safeHop.ok) {
          return {
            reachable: true,
            http_status: resp.status,
            latency_ms: Date.now() - started,
            ssrf_blocked: true,
            error: "redirect blocked: " + safeHop.reason,
            x402_challenge: false,
            accepts: [],
            quoted_price_usd: null,
            known_answer: null,
            body_truncated: false,
          };
        }
        current = safeHop.url;
        if (hop === SPOT_MAX_REDIRECTS) {
          return {
            reachable: true,
            http_status: resp.status,
            latency_ms: Date.now() - started,
            ssrf_blocked: false,
            error: "too many redirects",
            x402_challenge: false,
            accepts: [],
            quoted_price_usd: null,
            known_answer: null,
            body_truncated: false,
          };
        }
        continue;
      }

      // 0.56.0: the body read shares the same deadline (a seller that sends headers and then stalls is a timeout)
      const left = deadline - Date.now();
      if (left <= 0) { try { resp.body && resp.body.cancel && (await resp.body.cancel()); } catch (_) {} return timedOut(resp.status, "fetch timeout (body)"); }
      let bodyTimer;
      const TIMED = Symbol("timeout");
      const got = await Promise.race([
        readBodyCapped(resp, maxBody).catch((e) => (ac.signal.aborted ? TIMED : Promise.reject(e))),
        new Promise((res) => { bodyTimer = setTimeout(() => res(TIMED), left); }),
      ]).finally(() => clearTimeout(bodyTimer));
      if (got === TIMED) { try { ac.abort("timeout"); } catch (_) {} return timedOut(resp.status, "fetch timeout (body)"); }
      const { text, truncated, bytes } = got;
      const parsed = parseX402Challenge({ status: resp.status, headers: resp.headers, bodyText: text });
      let quality_meta = null; // 0.37.0: metadata only (status, media type, size, schema declared/matched); no body kept
      try { quality_meta = qualityMeta({ status: resp.status, headers: resp.headers, bodyText: text, bytes }); } catch (_) {}
      return {
        reachable: true,
        http_status: resp.status,
        latency_ms: Date.now() - started,
        ssrf_blocked: false,
        error: truncated ? "response body truncated at cap" : null,
        body_truncated: truncated,
        free_trial: freeTrialSignal(resp.headers),
        waf: wafSignature(resp.status, resp.headers, text), // 0.55.0 (403 only; null otherwise)
        ...(dnsRetried ? { dns_retried: true } : {}),
        ...parsed,
        quality_meta,
      };
    }
  } finally {
    clearTimeout(timer);
    inflight = Math.max(0, inflight - 1);
  }
  return {
    reachable: false,
    http_status: null,
    latency_ms: Date.now() - started,
    ssrf_blocked: false,
    error: "probe exhausted",
    x402_challenge: false,
    accepts: [],
    quoted_price_usd: null,
    known_answer: null,
    body_truncated: false,
  };
}

export const PRICE_TOLERANCE = 0.01;
export function priceMatchesClaimed(quoted, claimed) {
  if (claimed === null || claimed === undefined || claimed === "") return null;
  const c = Number(claimed);
  const q = Number(quoted);
  if (!Number.isFinite(c) || !Number.isFinite(q)) return null;
  // 0.27.0 fix (false skip): dynamic sellers drift a fraction of a percent from their listing (e.g. $0.001866 listed,
  // $0.001869 asked). Within 1% of the listed price counts as a match; anything further stays price_mismatch.
  return Math.abs(c - q) <= 1e-9 + c * PRICE_TOLERANCE;
}

// 0.12.0: a seller's own free-trial signal (x-free-trial / x-free-trial-remaining). A route that answers 200 while a
// caller's trial is active is payable later, so no terms on that 200 is a recheck, not a skip.
export function freeTrialSignal(headers) {
  const get = (n) => (headers && typeof headers.get === "function" ? headers.get(n) : null);
  const flag = get("x-free-trial");
  const rem = get("x-free-trial-remaining");
  if (flag == null && rem == null) return null;
  const n = rem != null && /^\s*\d+\s*$/.test(String(rem)) ? parseInt(rem, 10) : null;
  return { active: flag == null ? true : !/^(false|0|no)$/i.test(String(flag).trim()), remaining: n };
}

/**
 * Map probe result → decision-shaped verdict (0.14.0). recheck ONLY for transient cases; everything else that cannot
 * be paid safely is skip:
 * - skip + ssrf_blocked
 * - recheck + timeout / unreachable (network error) / server_error (5xx without terms)
 * - recheck + free_trial_active when no terms and the seller sends x-free-trial / x-free-trial-remaining
 * - 0.55.0: recheck + dns_error (host did not resolve after one retry), rate_limited (429, no terms),
 *   waf_challenge (403 with a WAF signature, see transient.js); a plain 403 stays skip + no_paywall.
 *   Persisting ~24 h, these fall back to skip (applyTransientGuard in transient.js).
 * - 0.56.0: recheck + host_unstable when the per-host circuit breaker is open (breaker.js; the target was not fetched);
 *   a probe that runs out of its PROBE_TIMEOUT_MS budget (hops + body) is recheck + timeout.
 * - 0.57.0: recheck + terms_unstable when the live confirm probe (multiprobe.js) read different 402 terms than the
 *   first probe; a confirm probe that failed carries its own reason (server_error, timeout, unreachable, ...).
 * - skip + no_paywall when reachable with no 402 terms (any other non-5xx status, no trial headers)
 * - skip + bad_challenge when a challenge is present but unreadable / incomplete
 * - skip + price_mismatch when claimed and quoted differ; pay + price_ok when they match or nothing is claimed
 * (network / token / pay_to checks follow in applyExpected and applyPayment)
 */
export function decideVerdict(probe, claimedPrice) {
  if (!probe || probe.ssrf_blocked) return { verdict: "skip", reason: "ssrf_blocked" };
  if (probe.host_unstable) return { verdict: "recheck", reason: "host_unstable" }; // 0.56.0 breaker open: not fetched
  if (probe.terms_unstable) return { verdict: "recheck", reason: "terms_unstable" }; // 0.57.0 confirm probe saw other terms
  if (!probe.reachable && probe.dns_error) return { verdict: "recheck", reason: "dns_error" };
  if (!probe.reachable) {
    const err = String(probe.error || "");
    return { verdict: "recheck", reason: /timeout/i.test(err) ? "timeout" : "unreachable" };
  }
  if (!probe.x402_challenge) {
    if (probe.free_trial && probe.free_trial.active) return { verdict: "recheck", reason: "free_trial_active" };
    if (probe.http_status >= 500) return { verdict: "recheck", reason: "server_error" };
    if (probe.http_status === 429) return { verdict: "recheck", reason: "rate_limited" };
    if (probe.http_status === 403 && probe.waf) return { verdict: "recheck", reason: "waf_challenge" };
    return { verdict: "skip", reason: "no_paywall" };
  }
  if (probe.known_answer !== true) return { verdict: "skip", reason: "bad_challenge" };
  const claimed = claimedPrice;
  if (claimed === null || claimed === undefined || claimed === "") return { verdict: "pay", reason: "price_ok" };
  const match = priceMatchesClaimed(probe.quoted_price_usd, claimed);
  if (match === true) return { verdict: "pay", reason: "price_ok" };
  // 0.28.0 (Max): a live price more than 1% BELOW the listing is pay/price_below_listing; above stays skip.
  if (match === false) return Number(probe.quoted_price_usd) < Number(claimed) ? { verdict: "pay", reason: "price_below_listing" } : { verdict: "skip", reason: "price_mismatch" };
  return { verdict: "skip", reason: "bad_challenge" }; // claimed set but the 402 has no readable price
}

export function utcHour(now = new Date()) {
  return now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

// 0.20.0: the free check is the front door (shared by lib.js, skips.js and landing.js).
export const FREE_CHECK_URL = API_ORIGIN + "/v1/products/endpoint-spot-check?url=<endpoint>";
export const FREE_CHECK_EXAMPLE_TARGET = "https://api.402rates.com/v1/ping";
export const FREE_CHECK_EXAMPLE_URL = API_ORIGIN + "/v1/products/endpoint-spot-check?url=" + FREE_CHECK_EXAMPLE_TARGET;
// Real free answer for FREE_CHECK_EXAMPLE_URL (receipt sc-1373dc485641b938, Oct 10 2026 5:30 PM PT; same verdict on repeat
// exempt self-test calls Oct 10 6:2x PM PT), trimmed to one line.
export const FREE_CHECK_EXAMPLE = { verdict: "pay", reason: "listed $0.001, payment request matches the listed price", receipt_url: "https://402xagent.com/v1/receipts/sc-1373dc485641b938" };
export const PRIOR_CHECKS = CANON_ORIGIN + "/v1/skips";
