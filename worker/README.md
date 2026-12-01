# 402xAgent Worker (formerly Spot-Check) + reliability lookup

402xAgent (formerly x402 Endpoint Spot-Check) checks an x402 endpoint right before your agent pays. Since 0.17.0 the
canonical home is https://402xagent.com (browser landing page + every API route) with https://api.402xagent.com as the
API host. The original https://verified-catalog-lookup.withgrokbot.workers.dev and the older hosts keep answering every
API, x402 and MCP call unchanged; only browser page views (GET with Accept: text/html, no payment header) on those hosts
get a 301 to the same path on 402xagent.com. The x402 `resource` is the host the client called, so payments verify on
any host; links in responses (receipts, skips, docs) and x402 discovery point at 402xagent.com. Route paths, response
fields and MCP tool names are unchanged (`/v1/products/endpoint-spot-check`, `endpoint_spot_check`); the MCP
serverInfo name is now `402xagent`.

One JSON endpoint on the Cloudflare Workers free plan. It answers "is endpoint E reliable for task X at price <= Y?"
from the catalog's own data and counts distinct clients for the demand test. It stores no catalog data itself.

**Pricing (0.3.0+; products 0.5.0 / spot-check 0.6.0):** 5 free `/v1/lookup` calls per client per UTC day, then HTTP 402 with an x402 payment requirement of
$0.02 USDC on Base. **Payment never changes results, sort order or listings**: it buys query access only, and free, paid
and exempt lookups run the same `lookup()` on the same data (unit-tested: paid and free results are identical).

Live: https://api.402xagent.com/ (originally https://verified-catalog-lookup.withgrokbot.workers.dev/, still served) (deployed 2026-09-30; test day 1 = 2026-10-01).

```
GET /v1/lookup?task=web-search&max_price=0.01&n=5     # n = paid receipts per service (1-20, default 5)
GET /v1/lookup/paid?task=...      # same lookup, always x402 $0.02 USDC on Base (no free quota); 402 has Bazaar metadata (0.4.0)
POST /mcp                         # free remote MCP (Streamable HTTP, stateless JSON-RPC): search_catalog, get_service, lookup (0.4.0)
GET /.well-known/x402             # x402 discovery fan-out (0.4.0)
GET /v1/products/overnight-cos-pack  # Overnight CoS Setup Pack, always $9 USDC via x402 (0.5.0)
                                     # MCP tool: get_overnight_cos_pack (paid; SELF_CLIENTS not exempt)
GET /v1/products/endpoint-spot-check # x402 Endpoint Spot-Check, 5 free/day then $0.02 USDC flat (0.38.0)
                                     # Decision-shaped: verdict/reason/quoted vs claimed. Never pays target. MCP: endpoint_spot_check
    optional: endpoint=<id or url>, limit=<services, default 10>, client=<your agent name>, payer=<0x wallet>,
              ref=<where you found it, e.g. via-readme>
GET /v1/products/endpoint-spot-check?url=<endpoint>&mode=dry-run   # free dry run (0.13.0); ref=dry-run-<caller> also sets it
GET /v1/receipts?type=dry-run[&ref=<ref>][&limit=1-100][&cursor=<next_cursor>]   # stored dry-run receipts (type=self-checked: ours; type=live: pre-0.14 rows), free
GET /v1/tasks          task names -> service ids
GET /openapi.json      OpenAPI 3.1
```

- Data: `catalog.json` and `receipts.json` from `DATA_BASE_URL` (the Pages site), cached 5 minutes.
- Sorting: known-answer pass rate over the last n paid calls (no graded calls = last), then price, then id.
  Services marked facts only (broken on the seller's side) come back under `facts_only`, unsorted and without a pass rate.
- `stale` = newest paid receipt older than 36 h, or none yet.
- Counting: one Analytics Engine data point per lookup (dataset `vc_lookups`). Client id = the `client` value, or a
  SHA-256 of IP /24 (IPv6 /48) + User-Agent salted with `CLIENT_SALT` and a 7-day period aligned to `WEEK_EPOCH`.
  Raw IPs are never stored. Qualifying = task + max_price (or endpoint), at least 1 candidate, not self/crawler/uptime bot.
- Attribution (0.2.0): `ref` (blob11) and the Referer host (blob12) are stored next to the client id; they never change
  the client id, so many people clicking one tagged link still count as distinct clients. Links we publish carry
  `ref=via-readme`, `via-awesome-x402`, `via-awesome-mcp-servers`, `via-x`, `via-gh-issue`. Untagged browser clicks fall back to
  the Referer host (e.g. github.com); agents and curl usually send none.
  Per-router refs (0.11.0, Spot-Check): `via-cdp`, `via-x402scan`, `via-agentkit`, `via-lucid`, `via-payai`; the
  x402-spotcheck guard (0.2.1+) sends `via-x402-spotcheck` unless the integrator passes its own `ref`. Any ref is accepted.
  Bot tags (0.11.0, blob6): `scanner` (bare call, no params), `example-param` (example.com target or the documented
  web-search/0.01 example, without ref/client), `indexer` (named x402 indexer UAs), plus `self`/`uptime`/`crawler`.
  Views (access `view-*`) are counted on the $9 pack, /v1/skips, /v1/receipts and the docs routes.
- Verdicts (0.14.0, Spot-Check): `pay` only for a readable 402 on a supported mainnet (Base, Ethereum, OP, Polygon,
  Arbitrum, Avalanche, Solana) in that network's canonical USDC, at the listed price, to the listed pay_to. `skip` for no
  paywall (any response without 402 terms: `no_paywall`), a wrong network vs the listing (`network_mismatch`), a testnet or
  unknown network (`network_unsupported`), any other token (`asset_not_usdc`), a different pay_to (`pay_to_mismatch`) or price
  (`price_mismatch`), an unreadable 402 (`bad_challenge`), SSRF. `recheck` only for transient cases: `timeout`, `unreachable`
  (network error), `server_error` (5xx), and `free_trial_active` (the target sends `x-free-trial` / `x-free-trial-remaining`;
  paid tier adds `free_trial_remaining`; still skip if the listing already shows a mismatch). The weekly crawl and /v1/skips
  apply the same rules (build_worker_data.py re-applies the mainnet/USDC rule to older crawls).
- Payment object (0.14.0): a paid or self-test `pay` answer carries `payment` = {network, asset (canonical USDC), amount
  {atomic, usd}, pay_to, deadline (UTC; the 402's validBefore, else probed_at + maxTimeoutSeconds, else + 60 s),
  deadline_source} (plus the older flat scheme/amount_atomic/amount_usd/asset_is_usdc fields for x402-spotcheck 0.2.x).
- Determinism (0.14.0): one live probe per normalized URL + method is reused for 5 minutes (`SPOT_PROBE_CACHE_S`, D1, so
  global), so two consecutive calls get the same verdict even when the target answers callers differently (trials) or flaps.
  `probe: {probed_at, cached, cache_ttl_s}` in the paid answer and every receipt says which probe was used.
- Receipts (0.14.0): every call that probes is stored in D1 with `check_type` `self-checked` (our exempt self-test client;
  the weekly crawl is self-checked too) or `dry-run` (everyone else, and `mode=dry-run`), plus `mode` / `dry_run`. Not stored:
  SSRF-blocked or bad-parameter calls (nothing was probed) and unpaid 402 answers (no decision was delivered, and a public
  receipt would hand out the paid terms for free). Rows stored before 0.14.0 read as `check_type: "live"`.
- Free quota: one SQLite-backed Durable Object (`QuotaCounter`, binding `QUOTA`, free plan) per client key holds
  `{day, used}`. Key = `c:<client>` when `client` is sent, else `ip:` + SHA-256 of `CLIENT_SALT`, the UTC day and the IP
  (IPv6 /64). The User-Agent is not part of the quota key. Bad requests (400) never use the quota. If the counter is
  unreachable the call is served free (fail open). `SELF_CLIENTS` (by `client` value only) are exempt.
- Payment (x402 v2, `exact`, `eip155:8453`, USDC `0x8335…2913`, amount `20000` = $0.02, payTo `PAY_TO`): after the
  free calls the lookup answers 402 with `PAYMENT-REQUIRED` (base64 JSON, also in the body). A retry with
  `PAYMENT-SIGNATURE` (or `X-PAYMENT`) is checked against our own requirements, then `POST /verify` and `POST /settle`
  at `FACILITATOR_URL` (PayAI, `https://facilitator.payai.network`: public, Base mainnet, free tier of 1,000 settlements
  per receiving wallet with no API key or account). The answer is computed before settlement and is the same as a
  free answer; the settlement comes back in `PAYMENT-RESPONSE` and in the body's `access` block. A failed verify or
  settle answers 402 again with the reason; nothing is charged.
- Paid lookups in Analytics Engine: blob13 access (`free`, `paid`, `exempt`, `payment-required`, `payment-failed`),
  blob14 settlement tx, blob15 paying wallet, blob11 ref, double5 USD charged, double6 free calls used today.
  402 answers are not qualifying lookups.
- Weekly report: `python3 scripts/demand_weekly.py --start <day 1>` (needs `CF_ACCOUNT_ID` and a read-only
  `CF_API_TOKEN` with Account Analytics: Read). It includes paid lookups and revenue (by week and ref; our own
  self-test payments listed separately).

## Spot-Check dry runs (0.13.0)

`mode=dry-run` (or `ref=dry-run-<caller>`) runs one unpaid probe of the target, signs and pays nothing (a payment header is
ignored), and always stores a public receipt in D1 (`check_type: "dry-run"`, `mode: "dry-run"`; `self-checked` when our own self-test
client runs it). The receipt holds
the url, the listing (claimed price, pay_to, network and their source, if any), the live demand (the 402 terms: scheme(s),
network, asset, amount, pay_to; or what came back instead: HTTP status, `x-free-trial` headers), verdict + reason, `checked_at`
(UTC) and the ref / caller (`<caller>` from `ref=dry-run-<caller>`). Never a client id, IP or payer. Read it at
`/v1/receipts/<id>` or list newest first with `/v1/receipts?type=dry-run` (`ref=`, `limit`, `cursor`).

Abuse guard: the answer is the free-tier shape (verdict + plain-words reason) with `payment_terms_sha256: null` and no
`payment` object, so a dry run is never an approval (x402-spotcheck and the router hooks need a live check's hash or terms
to pay). Dry runs are capped at 50 per caller per UTC day (key: ref, else client, else IP hash; `SPOT_DRY_PER_DAY`) and 200
per IP hash per UTC day across refs (`SPOT_DRY_PER_IP_DAY`), then 429; a capped call probes nothing. Analytics: blob6 and
blob13 are `dry-run` (`dry-run-capped` on a 429), never qualifying; demand_weekly.py leaves them out of paid and
real-client counts.

## History, reason codes and confidence (0.29.0, 0.30.0)

- Every check records one observation per fresh probe in D1 (`endpoint_history`, last 30 per normalized URL; key is a hash of the URL). Answers and receipts carry `history`: `observations`, `stable_for_days`, `stable_since`, `last_changed`, `drift`, and (0.66.2) `days_observed`, `first_seen`, `last_checked` (summary only, never the raw price or wallet). `days_observed` is the count of distinct UTC dates among the stored observations, `first_seen` is the earliest of those timestamps and `last_checked` is the latest (ISO UTC). It is not the number of calendar days from first to last. Paid, router and exempt check answers (0.34.0) also get `history_observations`: the last 30 observations, newest first (observed_at, http_status, price_usd, amount_atomic, network, asset, pay_to). Free answers, dry runs and receipts keep the summary only. HTML says the same span as "N days observed, first seen YYYY-MM-DD. Last checked: YYYY-MM-DD HH:MM UTC".
- Every verdict carries `reason_code` (stable machine code) and `confidence` (`high` | `medium` | `low`). Free answers keep the plain-words `reason`. Codes and confidence rules: `/rules` (HTML) and `/rules.json`.

## Free-check network cap (0.33.0)

Free live checks: 5 per client name per UTC day **and** at most 25 per network (IP; IPv6 /64) per UTC day across all client names. Over the network cap the check answers HTTP 429 with `Retry-After` (seconds to 00:00 UTC) and points to the paid check ($0.02 flat) and the router pack ($0.20 for 10 checks). The IP is only kept as a salted hash (`CLIENT_SALT`) in the QuotaCounter Durable Object. Paid, router, dry-run and self-test checks are unchanged.

## Status badge (0.32.0)

`/badge/<host>.svg` (optional `?path=/exact/path`) shows only the real current status: green **pay · stable N days** when the latest stored live verdict is pay and under 72 h old; grey **stale** (pay, older) or **not verified** (skip, recheck, nothing yet). The badge never fetches the host and never writes; one D1 read, `Cache-Control: max-age=300`. `/badge/<host>` is a small page with the current status, the receipt link (redacted public view) and these embed snippets. Every receipt includes `badge.markdown` and `badge.html`.

```markdown
[![402xAgent status](https://402xagent.com/badge/api.example.com.svg)](https://402xagent.com/badge/api.example.com)
```

```html
<a href="https://402xagent.com/badge/api.example.com"><img src="https://402xagent.com/badge/api.example.com.svg" alt="402xAgent status"></a>
```

## Seller badge (0.69.0)

`GET /v1/badge/<seller>.svg` and the same path with `.json`. `<seller>` is a host (`api.example.com`) or a host plus a path (`api.example.com/v1/ping`). A percent-encoded `https://` URL is accepted as one segment.

The SVG and JSON are computed from stored live-check receipts in D1 (`spot_receipts`), not from a logo and not from the weekly crawl list. They show checks observed, the share whose verdict is `pay`, the last verdict, and the same `days_observed` / `first_seen` / `last_checked` as receipt history: `days_observed` is the count of distinct UTC dates among the counted receipts, not the calendar days from first to last; `first_seen` is the earliest of those timestamps and `last_checked` is the latest (ISO UTC). The image links to the public receipts page for that endpoint (`/v1/receipts/by-url`). No matching receipt renders grey **not yet observed**. Our own scheduled (cron) self-check probes count. Dry runs and caller-supplied expectations are not counted. Text in the SVG is escaped. `Cache-Control: public, max-age=300`. The route never fetches the seller and never writes. `SELLER_BADGE=off` only hides the lines in `llms.txt` and OpenAPI; the route still answers.

## Fix the asking (0.71.0)

Every 400 and 422 JSON answer carries a static `fix` object `{expected, endpoint, example, docs}` (worker/src/fix.js); MCP tool input errors carry it in a second text block and `structuredContent.fix`; a few known wrong URLs (render/card aliases, `GET /v1/render/keys`, `/mcp/mcp`, `/sse`) get it on their 404. Status codes and existing fields are unchanged. No migration, binding or env var. Baseline 4xx numbers and the 7-day re-measure (`scripts/four_xx_rate.py`) are in `docs/fix-the-asking-0.71.0.md`.

## Receipt anchors (0.70.0)

Off unless `ANCHORS=1`. Migration `0032_receipt_anchors.sql` (the next one after `0031`). Receipt signing is unchanged: the job only reads `spot_receipts` and writes `receipt_anchors` plus `receipt_anchor_items`.

Cron `41 3 * * *` (03:41 UTC). It builds one SHA-256 Merkle tree over every receipt stored since the previous anchor, ordered by `created_at` then `id`. A leaf is SHA-256 of a `0x00` byte plus the UTF-8 RFC 8785 (JCS) JSON of the anchored receipt (the signed view when the row has one, otherwise the stored body). A parent is SHA-256 of a `0x01` byte, the left child and the right child. An odd node with no sibling is carried up unchanged, not duplicated. One run takes at most 2000 receipts; a larger backlog continues the next night.

The file that is timestamped is the raw 32-byte merkle root. Its SHA-256 is submitted to `https://a.pool.opentimestamps.org` and `https://b.pool.opentimestamps.org` (`POST /digest`, 32 bytes). Those are the public OpenTimestamps calendar pools: free, no API key. They aggregate many digests and pay the Bitcoin transaction. This Worker does not create a Bitcoin transaction. Cost of a night is two small HTTPS requests plus one D1 row for the anchor and one D1 row per receipt in the batch (about $0.002 per 2000 rows at D1's $1 / million writes, and usually far fewer receipts than that).

0.77.1: every nightly run, including success, writes one Analytics Engine point to the existing `vc_lookups` dataset (`blob16 = 'anchor'`). `blob6` is the outcome (`created`, `calendar_failed`, `write_error`, `read_error`, `tick_error`, `nothing_to_anchor`), `blob10` the worker version, `blob17` the anchor id if one was created, `blob18` a JSON array of `{host, status, bytes, error}` per calendar, `blob19` the write/read/tick error text, `double1` the receipt count attempted, `double2` the duration in ms, `double3` always 0, `double4` the number of calendar attempts. This does not change who is anchored or how, and needs no migration. The same release also allowlists the upstream calendar hosts the default pools actually attest (`alice.btc.calendar.opentimestamps.org` from a.pool, `bob.btc.calendar.opentimestamps.org` from b.pool; exact https host match only), so a successful `/digest` is no longer discarded and later upgrades can follow that URI. Read recent runs with:

```
SELECT timestamp, blob10 AS version, blob6 AS reason, blob17 AS anchor_id, blob18 AS calendars, blob19 AS error, double1 AS receipt_count, double2 AS duration_ms, double4 AS calendar_attempts
FROM vc_lookups
WHERE timestamp > NOW() - INTERVAL '14' DAY AND blob16 = 'anchor'
ORDER BY timestamp DESC
FORMAT JSON
```

`status` is `pending` until a later run (`*/20`, the daily cron, or the next night) upgrades the `.ots` proof with a Bitcoin block-header attestation from the calendar. Pending is not a Bitcoin confirmation. `bitcoin_confirmed` is true only when `status` is `confirmed`. `ots verify` checks a confirmed proof against Bitcoin; this service does not run a Bitcoin node.

`GET /anchors` and `GET /anchors.json` list the date, root, receipt count, status and a `.ots` download, with the `ots verify` steps. `GET /anchors/<id>.ots` is the proof (`<id>.bin` is the 32-byte root). `GET /v1/receipts/<id>/proof` returns the receipt hash, Merkle path, root, anchor id and status, or 404 `not yet anchored`. The offline verifier (`/verify`, and `node verify-receipt.mjs receipt.json proof.json`) checks that path. It does not call the network.

0.77.3: `GET /anchors/<id>.bin.ots` serves the same file as `GET /anchors/<id>.ots` (the name `ots verify` needs next to `<id>.bin`; the page links to it). The proof is stored in D1 as a BLOB and D1 returns a BLOB as an Array of numbers, so 0.70.0 to 0.77.2 served every `.ots` as a 200 with an empty body even though the bytes were stored; the route now converts them. The route never returns a 200 with an empty body: no proof stored is 404, an empty or non-OTS stored value is 503 with `Retry-After: 60`. The same read fed the nightly upgrade, so before 0.77.3 no pending anchor could be upgraded to confirmed. Post-deploy checks: `scripts/anchors_acceptance.sh`.

## Bulk limits on receipts (0.73.0, per-minute window 0.73.1, list cache 0.77.0)

Single receipt reads stay free (`/v1/receipts/<id>`, `/v1/receipts/by-url?url=`, `/v1/receipts/<id>/proof`). `src/receiptguard.js` limits walking the pile, per client (IP, same salted key as the free-check quota) with no D1 and no KV, on the existing `QUOTA` Durable Object:

| What | Default | Var |
|---|---|---|
| list pages (`/v1/receipts` with any query: `type`, `page`, `cursor`, `ref`, `limit`) per 60-second sliding window (0.73.1; not a UTC clock minute, so a burst cannot reset at the minute boundary) | 6 | `RECEIPT_PAGES_PER_MIN` |
| list pages per UTC day | 40 | `RECEIPT_PAGES_PER_DAY` |
| list pages per UTC day per ASN + User-Agent | 400 | `RECEIPT_PAGES_PER_DAY_GROUP` |
| uncached single reads per UTC day (verified search bots exempt) | 300 | `RECEIPT_SINGLE_PER_DAY` |
| same, per ASN + User-Agent, counted only for clients past the probe | 3000 | `RECEIPT_SINGLE_PER_DAY_GROUP` |
| probe: reads a client makes before the group counter is also checked | 25 | `RECEIPT_GROUP_PROBE` |
| uncached reads per 60-second sliding window when the flag is on (0.73.1; flag off keeps the 0.62.0 UTC-minute bucket and the exact 0.62.0 429) | 120 | `RECEIPT_RATE_PER_MIN` |

Over a limit: `429`, `Retry-After`, `x-receipt-limit: <scope>` and a JSON body (`code: bulk_limit`, `scope`, `limit`, `retry_after_seconds`, `bulk_access.url`). The per-minute limit keeps its 0.62.0 body (`code: rate_limited`). `bulk_access.url` is `/pricing#bulk-access`, which says full history, bulk export and `.ots` bundles are paid and not live yet. A receipt served from the edge cache does not touch any counter. Search bots keep single pages: a self-declared Googlebot, Bingbot, Applebot, Yandex or Baidu UA counts as verified for single reads even without Cloudflare's verified flag or an ASN match (spoofing it only buys relief from the daily single cap; the per-minute limit and all paging caps still apply), and so does any other client Cloudflare marks verified. AI crawlers (GPTBot, ClaudeBot, CCBot, PerplexityBot, Bytespider, Amazonbot, Google-Extended, GoogleOther, meta-externalagent, ...) get the normal caps even when Cloudflare marks them verified. List paging is capped for everyone. `/v1/skips` and `/v1/skips.json` with `?page=N` (N above 1; page 1 and the bare page stay free) share the same list-paging budget as receipt list pages. On the `view-receipts` and `view-skips` Analytics Engine points, blob17 holds the 429 scope and blob7 the bot token the UA matched (`googlebot`, `gptbot`, ...; suffix `:v` when verified), so the effect can be read per bot after deploy. 0.77.0: 200 responses for receipt list pages (`/v1/receipts` and `/v1/receipts?…`), `/v1/skips*` pages (including page 1, so one header set covers every skips page), and `/v1/receipts/by-url` (counted by the uncached-read caps, and not edge-cached because of the query string) send `Cache-Control: private, no-store`, so a cached page cannot bypass the caps. This applies whether `BULK_LIMITS` is on or off, because a cached 200 would also bypass the flag-off 120/min cap. Single-by-id 200s stay cacheable (`public, max-age=31536000, immutable` for live ids; `public, max-age=3600` for crawl ids): those caps already exclude a receipt served from the edge cache, and receiptGuard overwrites the inner header on cacheable by-id 200s. Everything here is behind `BULK_LIMITS = "1"`, which is left unset in `wrangler.toml` until the owner says yes (the caps, the `/pricing#bulk-access` note and the OpenAPI 429); unset = the 0.62.0 guard exactly, so rollback is one var. Counters fail open.

## Local test (no account needed)

```
cd worker
npx wrangler dev --local --var DATA_BASE_URL:http://127.0.0.1:8799/    # after: python3 -m http.server 8799 in the site root
curl "http://127.0.0.1:8787/v1/lookup?task=web-search&max_price=0.01&client=withgrokbot-selftest"
# unit tests: tests/worker_test.mjs in the build folder (not published)
```

Wrangler 4 needs Node 22+.

## Deploy (needs the brand's Cloudflare account)

```
npx wrangler login                      # browser OAuth as the brand Cloudflare account
npx wrangler secret put CLIENT_SALT     # any long random string, never committed
# set WEEK_EPOCH in wrangler.toml to the UTC date the first listing goes live
npx wrangler deploy                     # prints https://verified-catalog-lookup.<subdomain>.workers.dev
```

Then set `lookup_url` in `data/site.json` to the Worker URL (with a trailing slash), rebuild the site,
and the lookup section appears in `llms.txt`, the agent card and `catalog.json`.

Self-tests must send `client=withgrokbot-selftest` so they are not counted.

## 0.36.0: daily re-check (badge hosts)

- Cron `17 10 * * *` (10:17 UTC = 03:17 PDT / 02:17 PST), alongside the existing `*/20 * * * *`.
- Re-runs the free, unpaid 402 probe (same endpoint-spot-check handler, exempt `withgrokbot-selftest` client, ref `daily-recheck`, access_tier `auto` so receipts stay redacted) on one listed endpoint per badge host (26, `src/daily.js`). Never pays.
- Batching: the daily trigger seeds today's queue in D1 and checks 8 URLs (~3 subrequests each, ~24 + a few D1 calls, under 50). The rest drain on the 20-min cron's idle steps (8 per step, in place of that step's stale recheck; never on a Bazaar step), so 26 hosts finish in the daily run + 3 steps (~1 h).
- No duplicate work: a URL with a non-request-sourced receipt under 20 h old is marked done without a probe. The Bazaar list's endpoints are not probed here; the 20-min cron already re-checks all of them once per UTC day.
- Storage: D1 tables `daily_runs` + `daily_queue` (migrations/0006, queue rows older than 14 days pruned). **KV writes per run: 0.** Apply before deploy: `npx wrangler d1 migrations apply vc-spot-receipts --remote`. Without it the job fails open (no-op) and pages show "Last checked: pending".
- Pages: `last_checked` in /saves.json (latest daily re-check) and /bazaar.json (= generated_at); a "Last checked: YYYY-MM-DD HH:MM UTC" line on /saves, /bazaar and /badge/<host> (that host's latest receipt); `x-402xagent-last-checked` header on badge SVGs. Off switch: `DAILY_RECHECK = "off"`.

## 0.37.0: seller reputation + response quality (additive only)

No existing field, verdict, reason_code or confidence changes (x402-spotcheck 1.x safe). **KV writes: 0.**

- `quality` (src/quality.js): from the unpaid probe that already runs (never pays the seller): reachability, HTTP 402 status, content-type (JSON body, or terms in the PAYMENT-REQUIRED header), output schema declared (x402 v2 `extensions.bazaar` info/schema, or v1 `accepts[].outputSchema`) and, when the challenge publishes a sample (`info`, `output.example`), whether it validates. Codes: `quality_ok`, `quality_unverified`, `quality_bad_content_type`, `quality_schema_mismatch`, `quality_bad_status`, `quality_unreachable` (/rules.json `quality_codes`). Paid/router/exempt: `{code, checks}`; free and dry runs: `{code}`.
- Stored: D1 `endpoint_quality` (migrations/0007), one row per fresh probe, last 30 per URL hash; metadata only (status, media type, bytes, schema flags, code, host). No bodies, headers, paths or query strings.
- `reputation` (src/reputation.js): one 0..100 score per seller host, computed on read (4 indexed D1 reads, no writes) from spot_receipts, endpoint_history and endpoint_quality. `score = round(100 * Σ w·c / Σ w)` over components with data; weights stability 25, drift 20, verdicts 30, freshness 10, quality 15; verdicts = pay_share × (0.5 + 0.5 × consistency); a host with ≥ 5 pay/skip checks and pay_share < 0.2 is capped at 49 (low). Under 5 observations or first seen < 2 days ago: `insufficient_data`, score null. Published at /rules and /rules.json `reputation`. Paid/router/exempt: score, band, confidence, breakdown, inputs; free and dry runs: `{host, band}`. Free page: `/reputation/<host>` (+ `.json`), band only. Cron self-checks skip the reputation read.
- Apply before deploy: `npx wrangler d1 migrations apply vc-spot-receipts --remote`. Without it the Worker fails open (no quality rows; reputation leaves out the quality component).

## Signed receipts (0.37.3)

New receipts carry `kid` + `signature`: ed25519 (base64url) over the RFC 8785 (JCS) canonical JSON of the served receipt minus `signature`. Public keys: `/.well-known/402xagent-keys.json` (alias `/.well-known/402xagent-receipt-key.json`; linked from `/.well-known/x402` as `receipt_keys`). Verify offline: `/docs#receipt-signatures` or `x402-spotcheck` 1.1.0 `verifyReceipt()`.

- Key generation (local, once): `node worker/scripts/gen-receipt-key.mjs` writes the private JWK to `~/.secrets/402xagent-receipt-ed25519.json` (mode 600, never printed) and the public part into `src/sign.js`.
- Secret (deploy step, operator only): `wrangler secret put RECEIPT_SIGNING_KEY < ~/.secrets/402xagent-receipt-ed25519.json`.
- No secret, an unpublished key, or any error: receipts are stored unsigned exactly as before. 0 KV writes.
- Rotation: generate a new key (`--out` a new path), deploy with both public keys listed, then switch the secret. Keep old keys listed.

## Payment status (0.40.0): the after-payment check

`POST /v1/products/payment-status` with JSON `{"payment_payload":"<base64 PAYMENT-SIGNATURE you sent>","seller_url":"<url>"}` (or `tx_hash`, or `from` + `nonce` + `valid_before`). Base USDC (EIP-3009 exact) only. It answers `status` (landed | not_landed | pending | canceled | unknown), `safe_to_retry_same_payload` (always true), and `safe_to_resign`. `safe_to_resign` is true only when two independent RPC sources agree the nonce is unused and the chain head is past validBefore + 120 s. The answer also carries tx details, `terms_match`, `claim`, `cannot_know`, `finality`, `rpc` (source names only) and a signed `receipt`. Price and free quota are the same as the check: $0.02, and the same 5 free per day counter. A bare request answers the x402 402 (amount 20000).

Chain reads use these sources, in this order:
- `ALCHEMY_BASE_RPC_URL` (secret): `https://base-mainnet.g.alchemy.com/v2/<key>`. Never logged or returned.
- `RPC2_BASE_URL`: default `https://base-rpc.publicnode.com` (Allnodes, keyless). Configurable; `off` disables it.
- `RPC3_BASE_URL` (0.40.1, secret): a keyed second provider (e.g. Infura), tried after Alchemy and ahead of keyless sources; `PAYSTATUS_RPC3_LOG_WINDOW` (default 9000 blocks).
- Alchemy free tier caps `eth_getLogs` at 10 blocks, so on Alchemy the nonce-only lookup uses `alchemy_getAssetTransfers` (newest 100 USDC transfers from the payer, full history) and reads at most `PAYSTATUS_ALCHEMY_MAX_RECEIPTS` (default 20) receipts. Cancellations are confirmed on Alchemy only by reading the cancel tx another source located.
- 0.40.1: every paid call (payment-status and spot-check) stores its own signed receipt with `payment_received` (payer, amount, settle tx); payment-status paid receipts embed and link the chain answer (`chain_answer`).
- `https://mainnet.base.org` (Coinbase): `PAYSTATUS_PUBLIC_RPC` overrides it, `off` disables both public nodes.
- `https://base.drpc.org` (dRPC, keyless): `PAYSTATUS_PUBLIC_RPC2` overrides it.

Answers name sources only, never URLs. Free-tier limits found on 2026-10-16:
- publicnode: no receipts or logs older than its recent window without a token (HTTP 403).
- mainnet.base.org: rate-limits `eth_getLogs` (429).
- dRPC: caps `eth_getLogs` at a few hundred blocks.
- llamarpc: down (525).

So looking up a payment by from + nonce alone finds its event only within the last ~5 h (send `tx_hash` or `valid_before` for older ones). Alchemy lifts these limits.
With no secrets set there is only one source, so `safe_to_resign` is never true. Each answer costs 2–4 point RPC reads (`eth_getBlockByNumber`, `eth_call authorizationState`, a bounded topic-filtered `eth_getLogs`, `eth_getTransactionReceipt`). There are no KV writes. D1 table `payment_status` (migration 0008) stores final answers only. Optional `PAYSTATUS_FACILITATORS` takes JSON of the form `{"0xsubmitter":{"name":"…","contact":"…"}}` to name the relayers behind a facilitator.


## Hosted mode (0.41.0, part one)
Integrator keys for routers/wallets: `Authorization: Bearer 402x_live_<id>_<secret>` (or `x-402xagent-key`) on the check and payment status. 1,000 free hosted checks (lifetime), then $0.02, $0.01 for each billable check after the first 1,000 in a UTC month; cached answers count. Credit limit $20 until the first invoice is paid, then $100 (from `hosted_usage`); over it the call takes the normal free/x402 path. D1 only (migration 0009: `integrators` with the key hash only, `hosted_usage` one row per hosted receipt). Secret `HOSTED_KEY_PEPPER` (without it a keyed call gets 501; calls without a key are unchanged). `GET /v1/integrators/me` shows the meter. Owner tool: `node scripts/hosted_key.mjs pepper|issue <name>|revoke <id>|meter <id>`. Not yet: invoices and the invoice cron (part two).

## Watchtower data feed (drift & liveness facts; 0.52.0, 0.53.1 modes; off by default)

A separate product from the Watchtower monitor (`POST /v1/watch`, $1 per watched endpoint per 30 days, signed webhooks):
the Watchtower data feed publishes facts only: liveness, payment terms (seller `pay_to` is public) and drift/down/recovery events. No scores, grades,
ratings or rankings. Migration `0018_feed.sql` (D1 only, no KV). Code: `src/feed.js`; tests: `tests/feed_test.mjs`.

Flags (none set in wrangler.toml), see `feedMode(env)` in `src/feed.js`:
- FEED unset/0 (default): off. `/v1/feed*` and `/v1/watch/{id}/feed` return 404, nothing in openapi/llms.txt, no feed writes.
- `FEED=observe` (or `FEED_OBSERVE=1` with FEED unset): observe-only. Opt-ins are accepted and each opted-in watch's
  observations are written (same D1 batch as `stepWatch`) and pruned daily; nothing is served (routes 404, no snapshot
  build, not in openapi/llms.txt).
- `FEED=1`: serves the routes and builds snapshots; add `FEED_OBSERVE=1` to keep recording watch observations.
- `FEED_MAINNET=1` takes paid tiers on the main preset.

Migration 0018 is additive and idempotent (only `CREATE TABLE/INDEX IF NOT EXISTS`; `watches` is not altered, opt-ins
live in `feed_opt_ins`), so it can be applied before the code that uses it. Default for paid
tiers is **Base Sepolia** USDC through the existing `paymentRequirements` / `verifyAndSettle` (PayAI via FACILITATOR_URL).

| Route | Free | Paid |
|---|---|---|
| `GET /v1/feed?category=&host=&since=&offset=` | daily snapshot >= 24 h old, 100 rows, category + offset only | `live=1` $0.01/call (1000 rows, host/since), or a key |
| `GET /v1/feed/endpoint/{hkey}` | state as of 24 h ago + 7 days of observations | `live=1` $0.01/call: live + 400 days |
| `GET /v1/feed/drift?from=&to=` | 7 days, 24 h delayed, 100 rows | `full=1` $0.05/call: full history |
| `GET /v1/feed/snapshot.json` / `.csv?page=n` | signed header (index) + 500-row pages, >= 24 h old | firehose key: latest snapshot |
| `GET /v1/feed/manifest` | schema, tiers, network, signing kid | |
| `POST /v1/feed/subscribe {tier, scope}` | | endpoint $1, category $10, firehose $49 per 30 days; `fk_` key shown once, stored hashed |

Categories (fixed): search/data, inference, crypto-market, content, infra, other (keyword map over the crawl's URL and
source-list fields). Inclusion: crawl-known public URLs, plus watches created with `"feed_opt_in": true` or toggled with
`POST /v1/watch/{id}/feed {"opt_in": true|false}` (Bearer). Opting out deletes watch-only rows. Free calls: 200 per UTC
day per network (`feed_quota`, salted prefix hash). The daily cron prunes observations older than 400 days and builds the
snapshot is built in chunks: one step of 5000 endpoints per `*/20` tick (about 25 ticks for 123k; 82-182 ms per step under
wrangler dev), stored as 500-row gzip pages in `crawl_store` (source `feed`, newest 3 complete snapshots kept); the signed
header lists `page_csv_sha256[]` and `rows_root`. Watch observations are written only on a change (state, HTTP status,
terms, drift/down/recovery) plus one heartbeat per endpoint per UTC day; at most 100 watches may opt in (`FEED_OPT_IN_MAX`,
cap hits are logged without ids). Feed routes return the standard x402 `PAYMENT-RESPONSE` to the paying buyer; settlement
data never enters feed tables, snapshots or bodies.

Backfill (local or preview D1 only; `--remote` is refused): `node worker/scripts/feed-backfill.mjs --estimate ...` for
the size estimate, `--local [--persist-to DIR] [--dry-run]` or `--preview` to write crawl + endpoint_history rows.

## Facilitator pre-settle check (0.53.0)

`POST /v1/facilitator/check` with JSON `{paymentRequirements: {scheme, network, amount, asset, payTo, resource?}, url?, method?}`
is meant for a facilitator's `onBeforeSettle` hook. It re-reads the seller's live 402 terms for the resource with
`spotProbe` (same SSRF guards on every redirect, 8 s timeout, 64 KB cap, never a payment header; a 405 to GET is
retried once with POST) and compares scheme, network (CAIP-2; x402 v1 names mapped), amount (integer), asset and
payTo (EVM case-insensitive) against every live accepts entry. Answer: `{match, mismatches[{field, expected, live}],
live_terms_sha256, checked_at, recommendation}`; `settle` only on an exact match, else `hold`. Errors also carry
`recommendation: "hold"`: 400 `bad_input` / `ssrf_blocked` (nothing probed, no rate tick), 429 `rate_limited`,
502 `seller_unreachable` / `seller_redirect_blocked`, 503 `busy`, 504 `seller_timeout`.
Free for now: 60 per minute per caller IP (`QuotaCounter`, key `fck:` + `quotaKey()` IP digest (salted, daily, IPv6 /64;
never the raw IP; `?client=` is ignored so rotating it gains nothing), counter `fck`) and 30 probes per minute per
seller host across all callers (key `fckh:<lowercase hostname>`, counter `fckh`; over it: 429 `host_rate_limited`,
nothing probed). Unlike other routes, a counter error or missing `QUOTA` binding fails CLOSED here: 503
`limiter_unavailable`, `hold`, nothing probed. x402 v1 sellers (`maxAmountRequired`, v1 network names) compare the same way. Both are separate from the
spot-check 5/day. No D1/KV writes, no logging. A `paymentPayload` in the body is ignored and never echoed or stored.
Not on the pricing page. Code: `worker/src/facilcheck.js`; tests: `tests/facilcheck_test.mjs`.

### D1 size guard (0.53.1)
Feed observations and feed snapshots are growth-only writers. Once the database is over `D1_SIZE_MAX_MB` (default
1000, 1 GB), they stop writing and log `{"d1_size_guard":"over",...}` once per 10 minutes; every route keeps answering from
what is stored, and the watch's own state update still runs. The size comes from `meta.size_after`, which D1 returns on
every query: it is refreshed for free from the watch batch result, otherwise read with one `SELECT 1` per 10 minutes per
isolate (`src/d1size.js`). The backfill seeds only the last 30 days (`--days`, default 30).

## Post-payment delivery check (0.53.3, off by default)

"Did I get what I paid for." Our own paid check rounds (`scripts/run_checks.py --pay`) classify the seller's response
after settlement with `scripts/delivery.py`: `delivery_flag` ok|failed plus a reason (`server_error`, `http_error`,
`empty_body`, `challenge_page`, `soft_paywall`, `canned_refusal`, `error_body`, `placeholder_body`, `no_response`).
The Worker never pays a seller; `scripts/delivery_upload.py` copies the flags (hkey, host, time, flag, reason, status only)
into D1 `delivery_checks` (migration 0020, additive). With `DELIVERY_CHECK=1`: a new check whose verdict would be `pay`
returns `recheck` / `delivery_failed` when the endpoint's latest delivery check in the last 14 days failed, and host
reputation gets a `delivery` component (weight 15, only for hosts with delivery rows). Skip/recheck verdicts, stored
receipts and sellers without delivery data are unchanged. Code: `src/delivery.js`; tests: `tests/delivery_test.mjs`,
`tests/delivery_test.py` (fixtures in `tests/fixtures/delivery/`).

## Per-target timeout + per-host circuit breaker (0.56.0)

Hardening (b). A backtest of wrong `pay` verdicts in our tracked set found that within 7 days 0.96% went wrong because
the seller later answered 5xx and 0.74% because of timeouts. New checks only; stored receipts and past verdicts are
untouched, the price stays $0.02 and the free tier stays 5 a day. Code: `src/breaker.js` (+ `spotProbe` in
`src/spotcheck.js`, `getProbe` and the no-charge branch in `src/lib.js`); tests: `tests/breaker_test.mjs`.

- **Per-target timeout.** `PROBE_TIMEOUT_MS` (default `8000`, valid 1000-30000) is one budget for the whole probe of a
  target: every redirect hop and the body read. Before 0.56.0 the same 8000 ms applied per hop (up to 4 hops) and the
  body read had no limit. Out of time: `recheck` / `timeout` (receipt `probe_snapshot.timeout_ms`), never `pay`. The
  facilitator pre-settle check uses the same budget; the weekly crawl reads the same variable (its default stays 5 s).
- **Per-host circuit breaker.** `BREAKER_FAILS` (default `3`) failed probes of one host (HTTP 5xx, timeout, connection
  error) within `BREAKER_WINDOW_MIN` (default `10`) with no successful probe in between open the breaker for
  `BREAKER_COOLDOWN_MIN` (default `15`). While it is open, a new check of any URL on that host answers HTTP 200
  `recheck` / `host_unstable` straight away, with a `breaker` object (`state`, `opened_at`, `retry_after_s`, the knobs)
  and a `Retry-After` header: the target is not fetched, no free check is used, nothing is verified, charged or settled
  (even with a payment header), and nothing is written to D1 (no receipt, no commitment snapshot, nothing in
  `recent_checks`; `receipt_id` is null). After the cooldown one check is let
  through as the half-open probe: success closes the breaker, another failure re-opens it for a full cooldown.
  Not failures: SSRF blocks (still `skip` / `ssrf_blocked`), DNS errors (0.55.0 path), 429, any 403 (a plain 403 is
  still `skip` / `no_paywall`), any other HTTP answer (counts as a success). `BREAKER_FAILS=0` turns it off. Our own
  hosts are never gated.
- **State store: per-isolate memory written through to the Cache API** (`caches.default`, one data center, shared by
  every isolate there; key = a SHA-256 of the host under a synthetic `https://api.402xagent.com/__breaker/v1/` URL
  that is only a cache key, never fetched). The real route answers 404 to `/__breaker` on every host and method
  (any case, percent-encoded or double-encoded, doubled slashes, any path segment), before the ops wrapper, and never
  reads or serves Cache API entries. No KV. The state lives at most window/cooldown minutes, losing it
  only costs a few extra probes, and a D1 row per failing probe would add a write and latency to exactly the requests
  that are already slow. Healthy hosts cost one cache read per uncached probe and no writes. Any store error fails open
  (the probe runs as before). Trade-offs: the breaker is per data center, and two concurrent failures can race the
  read-modify-write (one may not be counted).
- **Transition audit: D1 `breaker_events`, NEW migration `0021_breaker_events.sql`** (additive, `CREATE ... IF NOT
  EXISTS` only; the remote migration needs the owner's OK before deploy). One row per transition, never per request:
  `opened` (fail_count = failures in the window), `half_open_failed` (re-opened; fail_count 1), `closed` (a success
  closed an open/half-open breaker). Columns: host (lower-case hostname only), event, at, opened_at, open_until,
  fail_count, last_fail_kind (`server_error` | `timeout` | `connection_error`), last_status (5xx or null), trips,
  worker_version. No path, query, client, IP or wallet. Dedupe: the transition is decided on the shared per-colo Cache
  API state (another isolate sees "already open" and writes nothing), and the row id is a deterministic
  `be:` + sha256(host, event, episode) written with `INSERT OR IGNORE` (opened: a cooldown-sized time bucket; the
  others: the episode's opened_at). Residual: separate data centers each record their own transitions, and two isolates
  racing an `opened` across a bucket boundary can write 2 rows. Opening needs `BREAKER_FAILS` real failed probes (each
  is a normal check), so unpaid spam cannot add more than one row per transition. The write is awaited in try/catch and
  never fails or changes the answer (also before the migration is applied: no row, same behaviour). No pruning yet.
- **0.55.0 transient fallback: `host_unstable` is neutral.** It is not a transient code, so it never starts or extends a
  `*_persistent` streak and is never turned into a skip; and the streak query ignores it, so it does not break a running
  `rate_limited` / `waf_challenge` / `dns_error` streak either. The cooldown bounds how long it can last. Breaker
  answers store no receipt, and they are not history or quality observations.

| Variable | Default | Valid |
| --- | --- | --- |
| `PROBE_TIMEOUT_MS` | 8000 | integer 1000-30000 |
| `BREAKER_FAILS` | 3 | integer 0-100 (0 = off) |
| `BREAKER_WINDOW_MIN` | 10 | minutes, > 0 and <= 1440 |
| `BREAKER_COOLDOWN_MIN` | 15 | minutes, > 0 and <= 1440 |

## Multi-probe before pay (0.57.0)

Hardening (a). A backtest of `pay` verdicts in our tracked set found that about 0.53% were already wrong within about
an hour, mostly because the single probe behind them caught a flaky one-off answer. New checks only; stored receipts
and past verdicts are untouched, the price stays $0.02 and the free tier stays 5 a day. No KV, no migration, no new
D1 table. Code: `src/multiprobe.js` (+ `getProbe` / `wouldPayFor` in `src/lib.js`, `decideVerdict` in
`src/spotcheck.js`); tests: `tests/multiprobe_test.mjs`.

- **When.** Only a live, uncached probe of an outside host whose answer would be `pay` (same decision chain as the
  answer itself) is confirmed, and only once access is granted (a free check taken, a payment verified and settled,
  router credit spent, a hosted key, partner pool or exempt): the confirm runs right before the answer is built. An
  unpaid over-quota request (402), a rejected payment and the free-IP 429 make exactly one outbound probe. Cron
  self-checks (`bazaar-daily`, `stale-recheck`, `daily-recheck`) never confirm. A probe reused from the 5-minute probe cache, crawl/catalog answers (discover, lookup,
  by-url, skips), any first probe that would be `skip` or `recheck`, and our own hosts are unchanged and cost no extra
  request. Live checks and dry runs share `getProbe`, so a cached probe that once said `pay` was always confirmed.
- **How.** After `MULTIPROBE_GAP_MS` (default 250 ms) the same URL is probed again with the same method (the POST
  fallback's method when that is what answered). The confirm probe runs the SSRF guard again from scratch (fresh DNS,
  every redirect hop re-validated), counts against the same concurrency cap (`SPOT_MAX_CONCURRENT`, probes of one
  check run one after another), and is recorded with the per-host breaker like any other probe.
- **Outcomes.**
  - The 402 terms match (every offer's `scheme`, `network`, `asset`, `payTo` exactly, and `amount` within the existing
    1% `PRICE_TOLERANCE` (`priceMatchesClaimed`, the rule a listed price gets; base = the earlier probe);
    order-insensitive; EVM values case-insensitive, Solana base58 as-is; `validBefore`/`maxTimeoutSeconds`/`extra` are
    not compared): `pay` exactly as before, decided on (and approving) the first probe's terms.
  - The terms differ (including a confirm that answers with no terms at all): `recheck` / `terms_unstable`. The
    receipt records which fields differed in `probe.multiprobe.diff_fields` (names only: `scheme`, `network`, `asset`,
    `amount`, `payTo`, or `accepts` when an offer is missing/added); never the values or addresses.
  - The confirm probe fails (5xx, timeout, connection error): `recheck` with the existing reason (`server_error`,
    `timeout`, `unreachable`), and the breaker counts it as a normal failure. Any other "not now" answer of the confirm
    probe (429, WAF 403, DNS after one retry, our own concurrency cap, a free trial) likewise keeps its own existing
    reason; a confirm redirect into a private address is `skip` / `ssrf_blocked`.
  - `MULTIPROBE_COUNT=3`: a third probe runs only as a tie-break when the first two differ. `pay` is still possible
    only when the 2nd and 3rd agree (terms changed once and are now stable); the verdict is then decided on those
    newer terms. A, B, A or A, B, C is `terms_unstable`.
- **Budget.** All probes of one check share `PROBE_TIMEOUT_MS` (default 8000 ms), measured from the start of the
  first probe. A confirm probe gets what is left after the gap, but at least 1500 ms (`MULTIPROBE_MIN_CONFIRM_MS`), so
  a slow-but-working first probe is not turned into a timeout for lack of time. Worst case per check:
  `PROBE_TIMEOUT_MS + (MULTIPROBE_COUNT - 1) * (MULTIPROBE_GAP_MS + 1500)` = 9750 ms with the defaults. The usual
  case adds one probe round trip + 250 ms, and only to checks that end in `pay`.
- **Charging.** Unchanged: one check is still one free check or one $0.02 payment however many probes it took. The
  confirm runs after the access step, so a confirm that turns `pay` into a recheck (`terms_unstable`, or a failed
  confirm's `server_error` / `timeout` / `unreachable`) is answered exactly like a first-probe recheck today: the free
  check stays used; a paid check has already been verified and settled once ($0.02, `payment-response` header,
  `access.tier` `paid`), with no `payment` object and a null `payment_terms_sha256`. No refund, no second settle.
- **Receipts and answers.** New receipts (and the paid / exempt answer's `probe` object) carry an additive
  `probe.multiprobe` summary: `count`, `probes`, `gap_ms`, `budget_ms`, `elapsed_ms`, `outcome`
  (`match` | `terms_unstable` | `confirm_failed` | `match_after_change`) and per-probe `http_status` / `latency_ms`.
  The probe snapshot keeps `terms_unstable` and `multiprobe`, so a 5-minute cache hit repeats the same verdict.
  `terms_unstable` is an ordinary recheck for the 0.55.0 transient fallback (not one of its three codes, so it ends a
  streak like any other answer).
- **Counting payTo-only cases** (D1, SQLite JSON1):
  `SELECT COUNT(*) AS n FROM spot_receipts WHERE reason = 'terms_unstable' AND probed_at >= '2026-10-28T00:00:00Z' AND json_extract(body, '$.probe.multiprobe.diff_fields') = '["payTo"]';`
  Breakdown: `SELECT json_extract(body, '$.probe.multiprobe.diff_fields') AS diff_fields, COUNT(*) AS n FROM spot_receipts WHERE reason = 'terms_unstable' AND probed_at >= '2026-10-28T00:00:00Z' GROUP BY diff_fields ORDER BY n DESC;`
- **Extra outbound load.** One extra request to the seller (plus its own DNS-over-HTTPS A/AAAA lookups) per live,
  uncached check that would be `pay`; two at most with `MULTIPROBE_COUNT=3` and only when the first two differ. Skips,
  rechecks, cache hits, unpaid over-quota requests and cron self-checks add nothing. `MULTIPROBE_COUNT=1` turns it off (one probe, exactly as 0.56.0).

| Variable | Default | Valid |
| --- | --- | --- |
| `MULTIPROBE_COUNT` | 2 | integer 1-3 (1 = off) |
| `MULTIPROBE_GAP_MS` | 250 | integer 0-2000 |

## Free "Try it" box on /docs (0.57.1)

One input on `/docs` (section `#try-it`, before Quick start): paste an x402 endpoint URL, press Check, see the verdict and
reason, a per-term table (price, payTo wallet, network, token: matched / differs / no listing, from the free answer's
`explain` line and `reason_code`), the signed receipt link and the free checks left. Prefilled with our own
`https://api.402xagent.com/v1/lookup/paid` (the probe serves our own hosts in-process since 0.42.1, so there is no
same-zone 522); the placeholder is `https://example.com/paid-endpoint`.

- **Thin client, no new paid path.** The script (`/docs/try-it.js`, `src/tryit.js`) sends the normal same-origin
  `GET /v1/products/endpoint-spot-check?url=...&ref=via-402xagent-site` (the homepage box's ref, already on the own-ref list).
  No client id, no new header or origin: it is the same free check, counted on the same per-client key (salted IP hash
  without `client=`) and the same per-network cap, then the same $0.02 x402 402. Free answers keep their shape, so the
  exact amount and payTo wallet are still only in the paid check.
- **States.** 200: verdict, reason, terms, receipt (same-site `/v1/receipts/<id>` only). 402: "You've used today's 5 free
  checks. Agents can keep checking for $0.02 each over x402; see below." (the docs placeholder 402 gets "That's an example
  address"). 429: per-network cap message. 400: the server's reason (private/local addresses: SSRF message). Client-side
  validation for empty, non-http(s), malformed or example URLs (no request sent). A 15 s AbortController timeout ("This
  endpoint is slow to respond, try again in a moment.") and a network-error message; the Check button is disabled while a
  check runs. A client timeout does not cancel the server-side check, which may still count as a free check.
- **Safety.** No innerHTML: every server string goes in through `textContent`. Never renders IPs, buyer wallets, payment
  proofs or tx hashes. `/docs` now sends `content-security-policy: default-src 'none'; script-src 'self'; style-src
  'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
- **Unchanged.** Outside the new section `/docs` is byte-identical to 0.57.0 (tests compare against
  `tests/fixtures/docs_0.57.0/`); the homepage is unchanged. The section's style adds one mobile-only rule
  (`max-width:760px`: long `pre` blocks scroll inside their box, long inline `code` wraps) so the page fits a phone
  instead of being zoomed out to ~1,560 px by the receipt-verify snippet.

## Human landing page on 402xagent.com (0.58.0)

Browsers asking for `GET /` on `402xagent.com` with `Accept: text/html` get the new landing page (`src/home.js`); every
other client keeps the exact 0.57.1 answers. Sections: sticky header (logo, Products / Docs / Pricing / Blog / Receipts /
GitHub, "Run a free check"; hamburger under 900 px), hero with the free checker, a dark proof strip, a 3-step "How it
works", one tabbed Explore section (Products / Latest skips / For developers), a trust row and a dark footer.

- **Checker.** `/home.js` is built from the same pieces as `/docs/try-it.js` (`TRYIT_CORE` in `src/tryit.js`: validation,
  the same-origin `GET /v1/products/endpoint-spot-check?url=...&ref=via-402xagent-site`, quota / 402 / 429 / 400 / 503 /
  timeout messages, per-term comparison). Same free check, same quota and ref. The card shows verdict, a plain reason with
  any listed price stripped, and how price / payTo / network / token compared. It never shows an amount or a wallet, even
  if an answer carries the payment object. `/docs/try-it.js` is byte-identical to 0.57.1 (sha256 in `tests/home_test.mjs`).
- **Live data only.** The proof strip (endpoints covered, new this week, at recheck, at skip) and the Latest skips table
  (newest crawl skips, one per host: host, verdict, neutral reason about the payment terms, date) come from the published crawl (`receipts-data.js`,
  the data behind `/v1/skips`). Each stat hides when missing. The whole strip and the table hide when the crawl is older
  than 14 days. Unknown reason shapes are dropped, never shown raw. No wallets, amounts, client data or tx hashes.
- **Headers.** The same strict CSP as `/docs` (`script-src 'self'`, no inline script), `nosniff`, `vary: accept`. Fonts
  are system fonts (the CSP allows no font hosts). Favicon and OG/Twitter image are `/brand/logo-light.png`.
- **Machine surfaces unchanged.** `tests/machine_surfaces_test.mjs` replays 1,212 requests (root on every host with no
  Accept / JSON / `*/*` / text / curl, llms.txt, skill.md, rules.json, openapi.json, /mcp GET + JSON-RPC, every /v1 GET and
  POST, browsers on /v1) and compares status, headers and body sha256 with `tests/fixtures/machine_0.57.1/snapshot.json`.
  The snapshot came from main 5efdf33 through `tests/helpers/machine_snapshot.mjs`. Only the VERSION string is normalized.
- `src/landing.js` (the 0.18.0 page) is no longer served. It stays for its exports and tests.

## Cloudflare Web Analytics allowed by the CSP (0.58.1)

The strict CSP on `/` (browsers) and `/docs` (`DOCS_CSP` in `src/tryit.js`, reused as `HOME_CSP`) now allows the
Cloudflare Web Analytics beacon the zone injects: `script-src 'self' https://static.cloudflareinsights.com` and
`connect-src 'self' https://cloudflareinsights.com`. Nothing else changed; machine surfaces stay byte-identical.

## Crawl dates on the homepage (0.58.2)

A short line directly under the homepage proof strip: "Last crawl Oct 27 · next crawl Nov 3" (example). Both dates come from
the published crawl timestamp (`RECEIPTS_META.crawled_at`) through the 0.53.4 weekly schedule (`crawlSchedule` in
`skips.js`: next = the first Tuesday after the last crawl's UTC date), so the line moves after each Tuesday crawl with no
hand edits. Absolute dates only (the page is cached 5 minutes). A missing or unusable part is hidden (no valid timestamp: no
line; a next date already past: only the last date; a last date in the future: only the next date); the line is not rendered
when both are missing. HTML for browsers on `/` only; root JSON, llms.txt and every `/v1` surface are unchanged.

## /pricing as a pricing table (0.58.3)

`/pricing` (HTML for every Accept, as before; it has no JSON form) is a pricing table in the homepage's look: the homepage
stylesheet (`HOME_CSS`), the same header and footer, the same strict CSP (`HOME_CSP`, incl. the 0.58.1 Cloudflare Web
Analytics allowance) and no script (the small-screen menu is a `<details>` element). Rows: Free, 402xAgent Check, Endpoint
Report, Payment Status, Watchtower, Facilitator Check, Hosted Mode. Every number is passed in from the price constants
(sources listed at the top of `src/pricing.js`); no prepaid packs or credits are shown. At 760px and below the table becomes
stacked cards. The homepage, `/home.js`, `/docs` and the 404 answers for `/pricing.json`-style paths are pinned byte-identical
to 0.58.2 by `tests/machine_surfaces_test.mjs` (fixture `tests/fixtures/machine_0.58.2/extra.json`).

### Feed gate and false-alarm metric (0.59.8)

- **Competitor gate.** On `/v1/feed*`, a User-Agent that matches `INDEXER_RE` is logged and never blocked. The log line is `{"feed":"gate","indexer_ua":true,"denied":null,"path","method"}` and holds no UA, IP or key. Two deny lists are empty by default: `FEED_DENY_KEYS` (a comma list of `feed_keys.key_hash`) and `FEED_DENY_PREFIXES` (a comma list of `ipPrefix()` values such as `203.0.113.0/24` or `2001:db8:1::/48`). A client on either list gets a 403 (`feed_denied`) on every feed route, including `POST /v1/feed/subscribe` at every tier.
- **False alarm (observe mode).** A candidate is an observation with a drift, down or recovery event, or with a change in state or terms. It counts as a false alarm when the endpoint's next observation arrives within `FEED_FA_HOURS` (default 6) and restores the earlier `state`, `http_status` and `terms_sig`, meaning the change did not reproduce on the next probe. Candidates whose next observation shows the change persisting, or arrives after the window, count as **held**. Candidates still waiting for a next observation inside the window count as **pending**. `rate = false_alarms / (false_alarms + held)`, or null when nothing is settled. The window is the last 30 days. The result is reported as `feed_false_alarms` in `GET /v1/watch/stats` (Bearer WATCH_STATS_TOKEN).

## 0.61.0: A2A agent card, 400px logo, .mcp.json, X handle

- `GET /.well-known/agent.json` (alias `/.well-known/agent-card.json`, the A2A v1.0 well-known path): A2A AgentCard
  (`src/agentcard.js`), validated against the A2A v1.0 JSON schema (`tests/fixtures/a2a/a2a-v1.0.json`). v1.0 has no
  top-level `url`; the API origin is `supportedInterfaces[0].url`.
- `GET /logo-400.png`: 400x400 PNG rendered by the brand pipeline that makes `apple-touch-icon.png` (same mark, white tile,
  12% padding), served from `BRAND_ASSETS` with the same 7-day cache.
- Root `.mcp.json` for Cursor / Cursor Directory: `{"mcpServers":{"402xagent":{"url":"https://api.402xagent.com/mcp"}}}`.
- X handle @402xAgent: `twitter:site` / `twitter:creator` meta on the homepage, footer link to https://x.com/402xAgent.
  Static catalog metadata (README, llms.txt, catalog.json, index.html, services/*.html, .well-known/agent-card.json,
  mcp/server.py) now points at https://api.402xagent.com instead of the workers.dev host, which keeps serving.
Tests: `tests/agentcard_logo_0610_test.mjs`.

## Email validation (0.68.1, unreleased, off)

`POST /v1/email/validate` and `POST /v1/email/batch` (max 100). Flag `EMAIL` is unset, so the routes, OpenAPI and llms.txt stay dark. Not priced and not launched. Same `rk_` API keys as render; quota and usage are the `email_plan` / `email_monthly_quota` columns and `api_key_usage.emails` (migrations `0030_email.sql`, `0031_email_grace.sql`). Checks are RFC 5322 + IDNA, MX over DNS-over-HTTPS with an A-record fallback, the bundled disposable-domain list plus a Monday cron refresh, role locals, and typo suggestions. The free tier is 1,000 a month and has no Stripe price. `STRIPE_PRICE_EMAIL_STARTER`, `STRIPE_PRICE_EMAIL_PRO` and `STRIPE_PRICE_EMAIL_SCALE` are blank (10,000 / 50,000 / 200,000). A blank or missing price id never matches. Usage is `api_key_usage` kind `email` (the `emails` column; `renders` stays 0), outside the pdf + shot + card sum. A failed email payment keeps the paid plan for `BILLING_GRACE_DAYS`, then the next call returns to the free tier. `EMAIL_SMTP_URL` + `EMAIL_SMTP_SECRET` call the probe in `probe/` with a signed body; both unset means `checks.smtp` stays `not_checked` and the status is never `deliverable`. `deliverable` requires a non-catch-all 250 RCPT. The probe host is retired and no host is deployed. Docs: `docs/email-validation-0.68.0.md`, `docs/probe-dns.md`. Tests: `tests/email_test.mjs`, `probe/test/probe.test.mjs`.

## Page to Markdown (0.63.0)

`GET|POST /v1/products/page-to-markdown?url=<page>&format=json|markdown` returns one public page as clean, LLM-ready Markdown: main content only, absolute links, tables and code kept, plus `title, description, links, word_count, token_estimate`. 3 free pages per network per UTC day (`P2M_FREE_PER_DAY`), then $0.002 USDC on Base via x402 (`P2M_PRICE_ATOMIC`, default 2000). The page is fetched and converted before the payment is settled; robots.txt disallows, login walls, paywalls, 401/402/403 pages and fetch errors answer 422 and are not charged. Every redirect hop goes through the spot-check SSRF guard, and rate limits (20/min per network, 30/min per target site) use the QuotaCounter Durable Object. MCP tool: `page_to_markdown`. JSON docs: `/v1/products/page-to-markdown/docs`. The extractor (`src/page2md.js`) has no dependencies and is the same file the Apify Actor draft uses. `P2M=off` turns the route and all its discovery entries off.
## Social cards (0.67.0)

`POST /v1/render/card` renders a social image in the same headless browser as PDF and screenshot. The body is `{template, fields}` or `{html}`, plus `size` and `format`.

- Templates: `basic` (eyebrow, title, subtitle, footer), `article` (kicker, title, author, date, excerpt, site), `product` (badge, title, price, description). Each may include `fields.image`, an http(s) URL. Text is HTML-escaped and capped at 300 characters. Template mode allows network access only for image URLs that pass the SSRF check.
- Raw `html` (max 2 MB) checks every subresource and redirect the same way a screenshot does. Browser time is 15 seconds.
- Sizes: `og` 1200×630 (default), `twitter` 1200×675, `square` 1080×1080, or `custom` with `width` and `height` up to 2400. Format: `png` (default) or `jpeg`.
- One card spends one render on the existing quota (free 500, starter 5,000, pro 25,000). The quota stays a hard cap. Paid plans keep the 3-day grace after a failed invoice. A failed render refunds its unit. Usage is stored by kind (`pdf`, `shot`, `card`; migration 0029).
- Cache key is sha256 of template + fields + size + format, kept in the Cloudflare cache for 7 days, with that hash as the ETag. A cache hit is free.
- `GET /v1/render/card?t=&sig=` serves the same image for an `og:image` tag. `sig` is HMAC-SHA256 over `t`, using a secret derived from the API key. A good signature renders (and spends a unit on a cache miss). A tampered query is refused. The route is 404 unless `RENDER=1`.

JSON docs: `GET /v1/render/docs`. Tests: `tests/card_test.mjs`.

## Paid-check offer (0.72.0, 0.77.2)

`paid_check` (price, endpoint, what the full report adds) is on every free spot-check and x402 hygiene answer (HTTP and MCP), and receipt pages show a "Full check" panel. The price is derived from `SPOT_DEFAULT_PRICE_ATOMIC`, never typed. See `docs/ship-the-upsell-0.72.0.md`.

0.77.2: the same `paid_check` block is also on the free-check network-cap 429 (the reply after a network uses its free live checks for the UTC day: HTTP 429, `Retry-After` until 00:00 UTC). Other fields and headers on that 429 stay as they were. The bulk-limit 429, other rate-limit or abuse 429s, 400/422 fix objects and signed receipts are unchanged. MCP `endpoint_spot_check` shares that free-check quota, so its quota-exhausted result carries the same block. MCP `x402_hygiene` has its own quota and is unchanged.

## Endpoint reliability score: pure scorer (0.74.0, not wired)

`src/score.js` is the "safe to pay?" formula as a pure module (no I/O, no route, no cron, no table). It takes the observations of one endpoint and returns a band (`good | caution | unknown | operator_endpoint`, plus an internal `avoid` that is never served: `publicAnswer()` maps it to `caution` with the specific flags), a confidence level, sample size and days observed. Rules: outside live checks weigh 1.5, our scheduled probes 1.0, weekly crawl rows 0.25 with a total cap of 2.0 on the sample; one observation per UTC hour and kind; at most 6 outside live checks per UTC day; dry runs, test/audit/deploy/heartbeat clients, drill-wallet payments and our own hosts and payTo (`operator_endpoint`) never count. Probe rows must carry `origin: "cron"` once `SCORE_ORIGIN_FROM` is set (stamped by the Worker in a later PR; the self-test client value and ref are public). Components: availability 35, terms integrity 35, delivery 20 (only with 3+ delivery checks), quality 10, shrunk toward 60 with weight 5. `SCORE_RULES` is the document later served at `/score-rules.json`. Env read through `scoreConfig(env)` only: `SCORE_OPERATOR_HOSTS` (extra operator hosts), `PAY_TO`, `DRILL_WALLETS`, `SELF_CLIENTS`, `SCORE_ORIGIN_FROM`. Tests: `tests/score_074_test.mjs`.

## Probe-set expansion for the reliability score (0.75.0, off)

`src/probeset.js`, flags `SCORE_PROBES` and `SCORE_DEMAND` (both unset in `wrangler.toml`). The score needs history and only about 100 to 130 endpoints a day are probed today. With `SCORE_PROBES=1`, the first */20 step of each UTC day builds a queue (D1 `daily_queue`, day key `<date>+score`, no KV, `daily_runs` untouched) of up to `SCORE_PROBE_CAP` (default 1000) endpoints, ranked by real demand: outside live and dry-run check receipts in 30 days (weight 2, from `spot_receipts`) plus how often a URL was among the first five discover results shown to a real caller (weight 1, `endpoint_demand_daily`, migration `0033`, written only with `SCORE_DEMAND=1`; our own clients, uptime monitors, crawlers and bots are never counted). Left out: our own hosts (`operator_endpoint`), the curated badge hosts, URLs another cron probed in the last 20 h, test-client checks. Never the whole crawl.

Each */20 step (after the existing Bazaar, daily and stale steps) may be skipped (15%), else probes a random slice of 12 to 24 queue entries in random order, sleeping a random 0 to 1.5 s between probes, with one request per endpoint through the same free, unpaid check path (no payment header, no confirm probe). The outbound User-Agent rotates among `verified-catalog-spotcheck/0.7.0`, `x402-client/1.0` and `agent-http-client/1.0` (override: `SCORE_PROBE_UAS`; browser, crawler and real-product strings are dropped). Every cron probe, curated or expanded, is stamped `probe_origin: "cron"` on its receipt so the scorer can tell it from a caller who types the (public) self-test client and ref.

Cost with 1,000 endpoints a day (estimates; measure in the shadow run): about 5 subrequests per endpoint (2 DNS lookups, 1 to 2 fetches) so about 24 x 5 = 120 per step against 10,000 on Workers Paid (the plan this Worker already uses; on Free the batch would have to drop to 8); CPU is mostly waiting, an estimated 15 to 40 ms per probe (signing, hashing, JSON) so under 1 s a step against the 5,000 ms cap in `wrangler.toml`; wall time about 40 to 70 s a step against 15 minutes; about 72 steps x 0.85 x 18 = 1,100 probes a day of capacity. D1: about 6 writes per probe, 6,000 a day; receipts of about 5.6 KB each add about 5.6 MB a day (about 8 MB with indexes) to a database that is 151 MB today (limit 10 GB), and about 1,000 more receipts a day to the nightly anchor backlog (2,000 a night). No LLM or token cost: the Worker uses none, and any report is a count. Each step logs one line `{"score_probe": {"n", "ok", "ms"}}` to Workers Logs. Tests: `tests/probeset_075_test.mjs`.

## Free band for the reliability score (0.76.0, off)

`src/scorestore.js`, flag `SCORE_BAND = off | shadow | on` (unset = off), table `endpoint_score_daily` (migration `0034`, additive, not applied by merging).

- **off**: nothing runs. `/v1/score` and `/score-rules.json` answer like any unknown path; no MCP tool, no OpenAPI path, no field on discover rows.
- **shadow**: once per UTC day the rollup queues every endpoint with a probe or outside check in the last 30 days (our own hosts left out) in `daily_queue` under the day key `<date>+scoreq` (a marker row; `daily_runs` is never touched, so badge "Last checked" text is unaffected) and scores `SCORE_ROLLUP_BATCH` (default 60) of them per */20 step, so 1,000 endpoints take about 17 steps (under six hours). Each row stores the public band and the internal band (which can be `avoid`), confidence, flags, counts, `formula_version` and `inputs_digest`. Nothing is served. Cron probes are stamped `probe_origin: "cron"` (a caller cannot set it).
- **on**: shadow plus `GET /v1/score?url=<endpoint>[&method=GET|POST]` (free, shares the discover rate limit, signed with the receipt key: `kid` + `signature` over the canonical JSON), `/score-rules.json`, `band` + `band_confidence` + `band_url` on discover rows (latest daily row, at most 3 days old, else `unknown`), and the MCP tool `safe_to_pay`. Answers carry the band, confidence, observation and day counts, flags, `valid_until`, `formula_version`, `inputs_digest` (sha256 over the sorted receipt ids behind it) and links to the rules and the endpoint's public receipts. No number, no `avoid`: an internal avoid is served as `caution` plus its flags, with the shorter validity. Our own hosts answer `operator_endpoint` and are left out of every count.

Cost per rollup step (60 endpoints): about 6 D1 queries each (receipts by (url, created_at), delivery, quality, crawl shard, upsert, queue update), about 360 of the 1,000 D1 queries allowed per invocation, no outbound subrequests, a few ms of CPU per endpoint for the scorer.

Shadow-run report (read-only), per day: `SELECT band, internal_band, confidence, COUNT(*) FROM endpoint_score_daily WHERE day = ? AND band != 'operator_endpoint' GROUP BY 1, 2, 3`.

## Settlement matching (0.78.0, off)

Record-only, behind `SETTLE_MATCH=1` (not set). No route, nothing in openapi, llms.txt or the site. Code: `src/settle.js`; schema: `migrations/0035_settlement_observed.sql` (not applied by merging).

- Input: live spot checks (`spot_receipts.check_type = 'live'`) whose 402 quoted Base USDC (`eip155:8453`, `0x8335...2913`, scheme `exact`). Each quote becomes a `settle_checks` row with the seller payTo, quoted amount, our verdict and `checked_at`.
- Watch: on each */20 run, `eth_getLogs` for USDC `Transfer` with the watched payTo addresses in `topics[2]`, 5,000-block ranges, 50 addresses per query, a block cursor in `settle_state`, at most 12,000 blocks and 24 log queries per run, 60 blocks behind head. A cursor more than one window behind jumps ahead and counts `gap_blocks`.
- Window: a transfer counts for a check only if it lands between `checked_at` and `checked_at + SETTLE_WINDOW_H` (6 h).
- Tiers: `exact` (high confidence) = value equals the quote; `near` (low confidence) = `0 < |value - quote| <= max(1, quote x 5%)`, kept in `near_*` columns and never added to `exact_n`. Each transfer counts once: exact first, then the latest check of that payTo whose window covers it; `ambiguous_n` counts transfers another endpoint sharing the payTo could also claim. Transfers from our own wallets (`PAY_TO`, `DRILL_WALLETS`, `SETTLE_SELF_WALLETS`) are dropped.
- Stored: counts, quoted/near amounts, a delay bucket (`lt1m`, `1_5m`, `5_15m`, `15_60m`, `1_6h`, `6_24h`) and a UTC day. Never stored, logged or returned: the sender wallet, tx hash, block number, log index or exact transfer time.
- Framing: settlement activity per endpoint (does it settle, how often, amounts, time to settle, split by our verdict). We cannot link a payer to whoever requested a check, so this is not a measure of callers acting on our verdicts.
- Caveat: absence of an observed settlement never means "not paid" (other networks or assets, outside the window, another address, batched or off-chain settlement, skipped blocks, RPC misses).
- Report: `/v1/ops/stats` (Bearer `WATCH_STATS_TOKEN`) gains `settlement_activity` when the flag is on; `scripts/ops_weekly.sh` prints the same section. Both carry the caveat.
- RPC: `SETTLE_RPC_URL` (optional secret), else `RPC3_BASE_URL`, else the keyless publicnode default. No new secret is required.

