# Traffic labels (measurement only)

Every request that already writes a `vc_lookups` Analytics Engine point now also carries a label, so reports can split real
people from crawlers instead of counting every `Mozilla` user agent as a possible person.

| field | meaning |
|---|---|
| `double7` | 1 human, 2 likely_bot, 3 verified_bot, 4 agent (0 or missing: written before this change) |
| `double8` | rule id that decided it (`RULES` in `worker/src/botclass.js`) |
| `double9` | bit flags of the signals seen, including which signals were present (`FLAGS`) |

No new blob, no ASN, IP, TLS hash or header value is stored. Blobs 1-20 and doubles 1-6 are untouched, so existing readers see no change.
Brand-asset loads (`/brand/*`, the logo a rendered page fetches) are written to a second dataset, `vc_traffic` (binding `TRAFFIC`):
client id (the same salted hash) and path only. The report uses it to tell "rendered the page" from "fetched the HTML".

Nothing blocks, limits, delays or changes any response, header or price. The wrapper runs inside the existing fetch handler and
falls back to the unlabelled point if anything in it throws.

## Signals on this zone's plan (Free; read from Workers Logs on 2026-12-08)

Present: `cf.verifiedBotCategory` (set when Cloudflare recognises the bot: AI Crawler, Search Engine Optimization, Search Engine
Crawler, Academic Research, AI Assistant, Security), `cf.asn`, `cf.asOrganization`, `cf.httpProtocol`, `cf.tlsClientExtensionsSha1`
(a TLS fingerprint close to JA3), `cf.requestHeaderNames`, country, colo, TLS version and cipher.
Absent: `cf.botManagement` (score, verifiedBot, ja3Hash, ja4) and `cf.clientTrustScore`: Enterprise Bot Management only.
The code reads them when they exist (rule 20 / 25), so an upgrade needs no code change; flag `BM_PRESENT` shows when they do.

## Report

`node scripts/traffic_split.mjs --days 7` (needs `CF_ACCOUNT_ID`, `CF_API_TOKEN` with Account Analytics: Read; read-only) prints the
before-vs-after table and a per-day split. Rows without a stored label are labelled from the fields old rows kept (user-agent family,
bot tag, route, page-view header shape). A second, per client-and-day behaviour stage demotes a "human" client-day to likely_bot on
request rate, a path sweep, a skip-heavy pattern, or (once `vc_traffic` has data) page fetches with no logo load.
Thresholds are `BEHAVIOUR` in `botclass.js`.

## Deploy note

The only config change is the new `vc_traffic` Analytics Engine binding in `worker/wrangler.toml`. Deploy after reviewer merge and owner OK.
