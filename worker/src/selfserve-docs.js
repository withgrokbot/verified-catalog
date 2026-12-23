// Docs for the live Phase 1 + 2 rollout (2026-12-23): self-serve API keys, prepaid check credits, cached batch
// checks, the public reliability score (GET /v1/score) and x402-spotcheck 1.7.0. Copy only: no route behaviour changes.
// Every page block is shown only when the matching flag is on (SELF_SERVE = "1" / SCORE_BAND = "on"), so the pages
// match what the routes actually serve. Facts below are read from selfserve.js, scorestore.js/score.js and the
// x402-spotcheck 1.7.0 package (index.js, index.d.ts, CHANGELOG.md).

export const DOCS_SELFSERVE_ANCHOR = "self-serve";
const NPM = "https://www.npmjs.com/package/x402-spotcheck";

const keyHeaders = [
  { name: "Authorization", in: "header", required: false, schema: { type: "string" }, description: "Authorization: Bearer 402x_live_<id>_<secret>. Only read when the token starts with 402x_." },
  { name: "x-402xagent-key", in: "header", required: false, schema: { type: "string" }, description: "The same self-serve API key. Checked before Authorization." },
];
const keySecurity = [{ selfServeBearer: [] }, { selfServeKeyHeader: [] }];
const jsonBody = (schema, example) => ({ "application/json": { schema, ...(example ? { example } : {}) } });
const err = (description) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/SelfServeError" } } } });

/** OpenAPI paths for the self-serve routes (listed only when SELF_SERVE = "1", the same switch that serves them). */
export const SELFSERVE_OPENAPI_PATHS = Object.freeze({
  "/v1/keys": { post: {
    operationId: "selfServeKeySignup", security: [], tags: ["Self-serve"],
    summary: "Self-serve API key, step 1: ask for a key by email (free)",
    description: "Stores a pending signup and emails a one-time link that expires in 30 minutes. The answer is the same whether or not the address already has a key (no account enumeration). At most 3 signups per network per day. Disposable email domains are refused. The key is issued only when the link is confirmed with POST /v1/keys/verify.",
    requestBody: { required: true, content: jsonBody({ type: "object", required: ["email"], properties: { email: { type: "string", format: "email" } } }, { email: "you@example.com" }) },
    responses: {
      202: { description: "check your email (same answer whether or not a key exists for this address)", content: jsonBody({ type: "object", properties: { status: { type: "string", const: "check_your_email" }, note: { type: "string" } } }, { status: "check_your_email", note: "If this address can get a key, a one-time link is on its way. It expires in 30 minutes. The key is issued only when the link is confirmed." }) },
      400: err("body is not JSON (code bad_json), or the email is invalid or disposable (code disposable_email)"),
      405: err("method not allowed; POST only"),
      413: err("body over 4 KB"),
      429: err("more than 3 key signups per network per day (code signup_rate_limited; Retry-After: 3600)"),
      502: err("the verification email could not be sent (code email_send_failed)"),
      503: err("key signup not configured on this deployment (code signup_not_configured)"),
    } } },
  "/v1/keys/verify": {
    get: {
      operationId: "selfServeKeyVerifyPage", security: [], tags: ["Self-serve"],
      summary: "Self-serve API key, step 2a: the emailed link opens a confirm page (HTML)",
      description: "Shows a confirm button. Opening the link does not redeem it, so mail scanners that prefetch links cannot use it up. Pressing the button sends POST /v1/keys/verify.",
      parameters: [{ name: "token", in: "query", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{20,100}$" }, description: "one-time token from the emailed link" }],
      responses: { 200: { description: "HTML confirm page with the button", content: { "text/html": { schema: { type: "string" } } } }, 400: { description: "HTML: this link is not valid", content: { "text/html": { schema: { type: "string" } } } }, 503: err("key signup not configured") } },
    post: {
      operationId: "selfServeKeyVerify", security: [], tags: ["Self-serve"],
      summary: "Self-serve API key, step 2b: confirm the one-time token and get the key (shown once)",
      description: "Redeems the token once. Send the token as ?token=, as JSON {\"token\": ...} or as a form field token=. With Accept: application/json or a JSON body the answer is JSON (201); the browser form gets an HTML page that shows the key. The key looks like 402x_live_<8 hex id>_<43 char secret>; we store only a hash. Send it as Authorization: Bearer &lt;key&gt; or x-402xagent-key: &lt;key&gt;.",
      parameters: [{ name: "token", in: "query", required: false, schema: { type: "string" } }],
      requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { token: { type: "string" } } } }, "application/x-www-form-urlencoded": { schema: { type: "object", properties: { token: { type: "string" } } } } } },
      responses: {
        201: { description: "the new API key, shown once", content: { ...jsonBody({ $ref: "#/components/schemas/SelfServeKeyIssued" }, { api_key: "402x_live_<id>_<secret>", key_id: "<8 hex>", credits: 0, shown_once: true, how_to_use: "Send it as Authorization: Bearer <api_key> or x-402xagent-key.", top_up: { endpoint: "POST https://api.402xagent.com/v1/credits/topup", price: "$1.00 USDC via x402 for 100 prepaid checks ($0.01/check)" }, batch: "POST https://api.402xagent.com/v1/checks/batch {\"urls\": [...]} (up to 20, cached results, 1 credit each)", note: "Shown once; we store only a hash." }), "text/html": { schema: { type: "string" } } } },
        400: { description: "token missing, malformed, expired, already used, or a key already exists for this email (JSON code invalid_or_expired_token when JSON was requested; otherwise HTML)" },
        405: err("method not allowed; GET or POST"),
        503: err("key signup not configured"),
      } } },
  "/v1/credits/topup": {
    ...Object.fromEntries(["get", "post"].map((m) => [m, {
      operationId: m === "post" ? "selfServeCreditsTopup" : "selfServeCreditsTopupQuote", security: keySecurity, tags: ["Self-serve"],
      summary: "Prepaid check credits: $1.00 USDC via x402 = 100 checks ($0.01/check)" + (m === "get" ? " (same as POST)" : ""),
      description: "API key required. Without a payment header the answer is HTTP 402 with the x402 v2 payment requirement for 1000000 atomic USDC ($1.00) on Base, also in the PAYMENT-REQUIRED header. Retry the same request with the API key and a PAYMENT-SIGNATURE header (x402 v2; X-PAYMENT is also accepted) holding a signed USDC authorization for $1.00 to payTo. On settlement the key is credited 100 checks once: each payment is recorded under a unique settlement key, so replaying the same payment adds nothing (x-402-replayed: 1), and a payment already used elsewhere is refused with 409.",
      parameters: [...keyHeaders, { name: "PAYMENT-SIGNATURE", in: "header", required: false, schema: { type: "string" }, description: "base64 x402 v2 payment payload (X-PAYMENT is also accepted). Omit it to get the 402 quote." }],
      responses: {
        200: { description: "payment settled; 100 credits added (credited: true), or the payment was already credited (credited: false, credits_added: 0, header x-402-replayed: 1). Settlement receipt in PAYMENT-RESPONSE / X-PAYMENT-RESPONSE.", content: jsonBody({ type: "object", properties: { credited: { type: "boolean" }, credits_added: { type: "integer" }, credits_remaining: { type: "integer" }, key_id: { type: "string" }, note: { type: "string" }, paid: { type: "object", properties: { amount_usd: { type: "string" }, tx: { type: ["string", "null"] } } } } }, { credited: true, credits_added: 100, credits_remaining: 100, key_id: "<8 hex>", paid: { amount_usd: "1", tx: "0x..." } }) },
        401: err("no API key (code no_key), unknown key (code bad_key) or inactive key"),
        402: { description: "x402 v2 quote for $1.00 USDC (no payment sent), or the payment was rejected (error starts with \"payment rejected:\"). Includes key_id and credits_remaining; the same body is base64 in PAYMENT-REQUIRED.", content: jsonBody({ type: "object" }) },
        405: err("method not allowed; GET or POST"),
        409: err("this x402 payment was already used (code payment_already_used, credited: false)"),
        429: err("more than 120 requests per minute for this key (code rate_limited)"),
        503: err("credits not configured (code credits_unavailable), key store unavailable (code keys_unavailable), or settlement still pending (code payment_pending, Retry-After: 15)"),
      } }])),
  },
  "/v1/credits": { get: {
    operationId: "selfServeCreditsBalance", security: keySecurity, tags: ["Self-serve"],
    summary: "Prepaid credit balance for your API key (free)",
    parameters: keyHeaders,
    responses: {
      200: { description: "balance", content: jsonBody({ type: "object", properties: { key_id: { type: "string" }, credits_remaining: { type: "integer" }, top_up: { type: "string" } } }, { key_id: "<8 hex>", credits_remaining: 97, top_up: "POST https://api.402xagent.com/v1/credits/topup ($1.00 USDC = 100 checks)" }) },
      401: err("no API key, unknown key or inactive key"),
      429: err("more than 120 requests per minute for this key"),
      503: err("credits not configured or key store unavailable"),
    } } },
  "/v1/checks/batch": { post: {
    operationId: "selfServeBatchCheck", security: [{}, ...keySecurity], tags: ["Self-serve"],
    summary: "Cached batch check: 1-20 URLs answered from stored receipts only (0 live probes)",
    description: "For each URL returns the newest stored live/self-checked receipt (dry runs are never used). Never probes a target (live_probes is always 0). With optional max_age_s (positive integer, seconds), a stored result older than that comes back as status \"stale\" with charged: false and a live_check URL. A URL with no stored result comes back as \"no_cached_result\", charged: false. Invalid or blocked URLs come back as \"invalid\". Only status \"ok\" results are billable (1 each). With a self-serve API key, billable results debit prepaid credits (1 credit = $0.01); if the balance is too low nothing is debited and the answer is 402 with the $1 top-up quote. Without a key, billable results use the free daily check allowance; if too few remain the answer is 402 (code free_quota_exhausted) with the self-serve offer. ok results carry fresh: true when the stored check is 300 s old or less.",
    parameters: keyHeaders,
    requestBody: { required: true, content: jsonBody({ type: "object", required: ["urls"], properties: { urls: { type: "array", minItems: 1, maxItems: 20, items: { type: "string" } }, max_age_s: { type: "integer", minimum: 1, description: "optional; stored results older than this are returned as stale and not charged" } } }, { urls: ["https://api.402rates.com/v1/ping"], max_age_s: 86400 }) },
    responses: {
      200: { description: "results in request order", content: jsonBody({ $ref: "#/components/schemas/BatchCheckResponse" }) },
      400: err("bad JSON, urls missing/empty/over 20, or max_age_s not a positive integer (code bad_json | urls_required | urls_empty | too_many_urls | bad_max_age_s)"),
      401: err("an API key header was sent but the key is unknown, not a self-serve key, or inactive"),
      402: { description: "with a key: not enough prepaid credits (credits_needed, credits_remaining, top-up quote; nothing debited). Without a key: free daily allowance too small (code free_quota_exhausted)." },
      405: err("method not allowed; POST only"),
      413: err("body over 64 KB"),
      429: err("more than 120 requests per minute for this key"),
      503: err("receipt store or key store unavailable"),
    } } },
});

export const SELFSERVE_OPENAPI_COMPONENTS = Object.freeze({
  securitySchemes: {
    selfServeBearer: { type: "http", scheme: "bearer", description: "Self-serve API key: Authorization: Bearer 402x_live_<id>_<secret>" },
    selfServeKeyHeader: { type: "apiKey", in: "header", name: "x-402xagent-key", description: "Self-serve API key" },
  },
  schemas: {
    SelfServeError: { type: "object", properties: { error: { type: "string" }, code: { type: "string" } } },
    SelfServeKeyIssued: { type: "object", properties: { api_key: { type: "string" }, key_id: { type: "string" }, credits: { type: "integer" }, shown_once: { type: "boolean" }, how_to_use: { type: "string" }, top_up: { type: "object" }, batch: { type: "string" }, note: { type: "string" } } },
    BatchCheckResult: { type: "object", properties: {
      url: {}, status: { type: "string", enum: ["ok", "stale", "no_cached_result", "invalid"] }, charged: { type: "boolean" },
      verdict: { type: ["string", "null"] }, reason: { type: ["string", "null"] }, reason_code: { type: ["string", "null"] },
      quoted_price_usd: { type: ["number", "null"] }, pay_to: { type: ["string", "null"] }, network: { type: ["string", "null"] },
      receipt_id: { type: "string" }, receipt_url: { type: "string" }, probed_at: { type: "string" }, age_s: { type: ["integer", "null"] },
      max_age_s: { type: "integer" }, fresh: { type: "boolean" }, source: { type: "string", const: "stored_receipt" },
      live_check: { type: "string", description: "single live check URL (stale / no_cached_result)" }, error: { type: "string" } } },
    BatchCheckResponse: { type: "object", properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/BatchCheckResult" } }, count: { type: "integer" },
      billable: { type: "integer", description: "results with status ok" }, live_probes: { type: "integer", const: 0 },
      access: { type: "object", description: "prepaid: {tier: \"prepaid\", key_id, credits_debited, credits_remaining}; free: {tier: \"free\", free_per_day, free_used_for_batch, free_remaining_today}" } } },
  },
});

/** Fuller GET /v1/score response schema: signed band, confidence, latency and price-stability stats from stored history. */
export const SCORE_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    url: { type: "string" }, method: { type: "string", enum: ["GET", "POST"] },
    band: { type: "string", enum: ["good", "caution", "unknown", "operator_endpoint"], description: "coarse reliability band from our own checks over the last 30 days; advisory only" },
    meaning: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low", "none"] },
    basis: { type: "object", properties: { observations: { type: "integer" }, days_observed: { type: "integer" }, window_days: { type: "integer" }, first_seen: { type: ["string", "null"] }, last_checked: { type: ["string", "null"] } } },
    latency: { type: "object", description: "probe latency over the stored checks in the window; the ms fields are null when samples is 0", properties: { samples: { type: "integer" }, p50_ms: { type: ["integer", "null"] }, p95_ms: { type: ["integer", "null"] }, min_ms: { type: ["integer", "null"] }, max_ms: { type: ["integer", "null"] }, latest_ms: { type: ["integer", "null"] } } },
    price_stability: { type: "object", description: "quoted price over the stored checks in the window; stable and the usd fields are null when samples is 0", properties: { samples: { type: "integer" }, stable: { type: ["boolean", "null"] }, price_changes: { type: "integer" }, distinct_prices: { type: "integer" }, min_usd: { type: ["number", "null"] }, max_usd: { type: ["number", "null"] }, latest_usd: { type: ["number", "null"] } } },
    reasons: { type: "array", items: { type: "string" } }, flags: { type: "array", items: { type: "string" } },
    stale: { type: "boolean" }, formula_version: { type: "string" }, computed_at: { type: "string" }, valid_until: { type: "string" },
    detail: { type: "object" }, inputs_digest: { type: "string" }, rules: { type: "string" }, receipts: { type: "string" },
    kid: { type: "string" }, signature: { type: "string", description: "Ed25519 signature over the answer (RFC 8785 JCS)" },
  },
});

export function scoreOpenApiPaths(base) {
  const s = base["/v1/score"];
  return { ...base, "/v1/score": { ...s, get: { ...s.get, responses: { ...s.get.responses, 200: { description: "signed band with confidence, basis, latency {samples, p50_ms, p95_ms, min_ms, max_ms, latest_ms} and price_stability {samples, stable, price_changes, distinct_prices, min_usd, max_usd, latest_usd}", content: { "application/json": { schema: SCORE_RESPONSE_SCHEMA } } } } } } } };

// ---------- site copy ----------
const code = (s) => "<code>" + s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</code>";

/** Homepage: one full-width card after the audit layer card (Products tab). */
export const SELFSERVE_HOME_CARD = (score) => `<article class="product audit-card" id="self-serve"><div class="product-top"><h3>API keys &amp; prepaid checks <span class="audit-pkg">self-serve</span></h3><div class="price">$0.01<small>per prepaid check</small></div></div>
<div class="audit-grid"><div>
<p>Routers that run out of the 5 free checks a day can get their own API key and prepay, with no per-call settlement.</p>
<ul class="audit-list"><li><strong>Self-serve API key:</strong> ${code('POST /v1/keys {"email"}')}, then confirm the emailed link. Send the key as ${code("Authorization: Bearer &lt;key&gt;")} or ${code("x-402xagent-key: &lt;key&gt;")}.</li><li><strong>Prepaid credits:</strong> ${code("POST /v1/credits/topup")} takes one $1.00 USDC x402 payment for 100 checks ($0.01/check, half the $0.02 per-call price). Balance: ${code("GET /v1/credits")}.</li><li><strong>Batch checks:</strong> ${code('POST /v1/checks/batch {"urls": [...]}')} answers 1&ndash;20 URLs from stored receipts, with no live probes. ${code("stale")} and ${code("no_cached_result")} are not charged.</li>${score ? `<li><strong>Reliability score:</strong> ${code("GET /v1/score?url=&lt;endpoint&gt;")} is free and returns a signed band and confidence, plus latency and price-stability stats from stored history.</li>` : ""}<li><strong>x402-spotcheck 1.7.0</strong> sends the API key, calls the batch route (${code("spotCheckBatch")}), shares a TTL cache (${code("createSpotCheckCache")}) and applies buyer guardrails.</li></ul>
<div class="audit-links"><a class="product-link" href="/docs#self-serve">Self-serve docs <span aria-hidden="true">&rarr;</span></a><a class="product-link" href="/pricing#self-serve">Pricing <span aria-hidden="true">&rarr;</span></a><a class="product-link" href="${NPM}">npm: x402-spotcheck <span aria-hidden="true">&rarr;</span></a></div>
</div></div></article>`;

/** /docs (Getting started): the self-serve section, anchor #self-serve (linked from the API's self-serve answers). */
export const DOCS_SELFSERVE_HTML = (score) => `<h2 id="self-serve">Self-serve API keys, prepaid checks and batch checks</h2>
<p>For routers and agents that make more than the 5 free checks a day. Get a key yourself, prepay checks at $0.01 each, and check up to 20 URLs in one call from stored results.</p>
<h3>1. Get an API key</h3>
<pre><code>curl -s -X POST https://api.402xagent.com/v1/keys -H 'content-type: application/json' -d '{"email":"you@example.com"}'
# 202 {"status":"check_your_email", ...}</code></pre>
<p>We email a one-time link that expires in 30 minutes. The answer is the same whether or not the address already has a key. Opening the link shows a confirm button; confirming it (<code>POST /v1/keys/verify</code>, also callable with the token and <code>Accept: application/json</code> for a JSON answer) returns <code>201</code> and the key <code>402x_live_...</code>, shown once. Send the key as <code>Authorization: Bearer &lt;key&gt;</code> or <code>x-402xagent-key: &lt;key&gt;</code>. Limits: 3 signups per network per day; 120 requests per minute per key.</p>
<h3>2. Top up prepaid credits</h3>
<pre><code>curl -s -X POST https://api.402xagent.com/v1/credits/topup -H 'Authorization: Bearer 402x_live_...'
# 402: x402 quote for 1000000 atomic USDC ($1.00) on Base
# retry with PAYMENT-SIGNATURE: 200 {"credited":true,"credits_added":100,"credits_remaining":100,...}
curl -s https://api.402xagent.com/v1/credits -H 'Authorization: Bearer 402x_live_...'
# 200 {"key_id":"...","credits_remaining":100,...}</code></pre>
<p>One $1.00 USDC payment via x402 adds 100 checks ($0.01/check), half the $0.02 per-call x402 price, and later checks spend credits without a payment round trip. Each payment is credited once; replaying it adds nothing. Top-up accepts GET or POST.</p>
<h3>3. Batch checks from stored results</h3>
<pre><code>curl -s -X POST https://api.402xagent.com/v1/checks/batch -H 'content-type: application/json' \
  -H 'Authorization: Bearer 402x_live_...' \
  -d '{"urls":["https://api.402rates.com/v1/ping","https://example.com/api"],"max_age_s":86400}'</code></pre>
<p>1&ndash;20 URLs. Each result is the newest stored check for that URL; the batch never runs a live probe (<code>live_probes: 0</code>). A result has <code>status</code> <code>ok</code>, <code>stale</code> (older than <code>max_age_s</code>), <code>no_cached_result</code> or <code>invalid</code>. Only <code>ok</code> results are charged, 1 credit each with a key. Without a key, <code>ok</code> results use the free daily checks; if too few remain the answer is <code>402</code>. <code>stale</code> and <code>no_cached_result</code> include a <code>live_check</code> URL for a fresh single check. <code>max_age_s</code> is optional and must be a positive integer (seconds).</p>${score ? `
<h3>Reliability score</h3>
<p><code>GET /v1/score?url=&lt;endpoint&gt;</code> is free and returns a signed <code>band</code> (<code>good</code>, <code>caution</code>, <code>unknown</code> or <code>operator_endpoint</code>) and <code>confidence</code>, from our own checks over the last 30 days. It also returns <code>latency</code> (<code>samples</code>, <code>p50_ms</code>, <code>p95_ms</code>, <code>min_ms</code>, <code>max_ms</code>, <code>latest_ms</code>) and <code>price_stability</code> (<code>samples</code>, <code>stable</code>, <code>price_changes</code>, <code>distinct_prices</code>, <code>min_usd</code>, <code>max_usd</code>, <code>latest_usd</code>). Advisory only. Rules: <a href="/score-rules.json">/score-rules.json</a>.</p>` : ""}
<h3>x402-spotcheck 1.7.0</h3>
<p><a href="${NPM}">x402-spotcheck 1.7.0</a> on npm: <code>apiKey</code> is sent as <code>Authorization: Bearer</code> and <code>x-402xagent-key</code>; <code>spotCheckBatch(urls, { apiKey, maxAgeS, cache })</code> calls the batch route; <code>createSpotCheckCache({ ttlMs, maxEntries })</code> is an in-memory TTL cache you can share across checkers; buyer guardrails <code>maxPriceUsd</code>, <code>expectedPayTo</code>, <code>expectedAsset</code> and <code>expectedNetwork</code> turn a mismatch into <code>skip</code> (<code>reason_code: "guardrail_violation"</code>).</p>
<p>Machine-readable: <a href="https://api.402xagent.com/openapi.json">openapi.json</a>.</p>`;

/** /pricing rows. */
export const selfServePricingRows = () => [
  { id: "self-serve", name: "Self-serve prepaid checks", price: "$0.01", unit: "per check ($1.00 USDC = 100 checks)", free: "API key free; 5 free checks a day without a key",
    terms: "Get a key with <code>POST /v1/keys</code> (email-verified). <code>POST /v1/credits/topup</code> takes one $1.00 USDC payment via x402 and adds 100 prepaid checks, half the $0.02 per-call price, with no payment round trip per check. <code>POST /v1/checks/batch</code> (1&ndash;20 URLs, stored results only) costs 1 credit per URL with a stored result; <code>stale</code> and <code>no_cached_result</code> are not charged.",
    href: "/docs#self-serve", link: "Self-serve docs" },
];
export const scorePricingRow = () => (
  { id: "score", name: "Reliability score", price: "Free", unit: "rate-limited", free: "Always free",
    terms: "<code>GET /v1/score?url=&lt;endpoint&gt;</code>: a signed reliability band and confidence from our own checks over the last 30 days, with latency and price-stability stats. Advisory only.",
    href: "/score-rules.json", link: "Score rules" });

/** llms.txt lines, inserted after the hosted-mode line. */
export const selfServeLlmsLines = (score) => [
  '- Self-serve API key (free): POST https://api.402xagent.com/v1/keys JSON {"email":"you@example.com"} -> 202 check_your_email. Confirm the emailed one-time link (GET shows a confirm button; POST /v1/keys/verify redeems it once, 201 with api_key 402x_live_..., shown once). Send the key as Authorization: Bearer &lt;key&gt; or x-402xagent-key: &lt;key&gt;.',
  "- Prepaid check credits: POST https://api.402xagent.com/v1/credits/topup with the API key -> 402 quote for $1.00 USDC on Base via x402; retry with PAYMENT-SIGNATURE to add 100 checks ($0.01/check, half the $0.02 per-call price, no per-call settlement). Each payment is credited once. Balance: GET https://api.402xagent.com/v1/credits with the API key.",
  '- Cached batch checks: POST https://api.402xagent.com/v1/checks/batch JSON {"urls":[1-20 URLs],"max_age_s":<optional positive integer>} -> results from stored receipts only (live_probes 0). status ok | stale | no_cached_result | invalid; only ok is charged (1 prepaid credit with a key, else 1 free daily check); stale and no_cached_result are not charged and carry live_check.',
  ...(score ? ["- Reliability score (free): GET https://api.402xagent.com/v1/score?url=&lt;endpoint&gt; -> signed band (good | caution | unknown | operator_endpoint), confidence, latency {samples, p50_ms, p95_ms, min_ms, max_ms, latest_ms}, price_stability {samples, stable, price_changes, distinct_prices, min_usd, max_usd, latest_usd}. Rules: https://402xagent.com/score-rules.json"] : []),
  "- x402-spotcheck 1.7.0 (npm): apiKey sent as Authorization: Bearer and x-402xagent-key; spotCheckBatch(urls, {apiKey, maxAgeS, cache}); shareable TTL cache createSpotCheckCache({ttlMs, maxEntries}); buyer guardrails maxPriceUsd, expectedPayTo, expectedAsset, expectedNetwork (a violation -> skip, reason_code guardrail_violation). Docs: https://402xagent.com/docs#self-serve",
].join("\n") + "\n";
