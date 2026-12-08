# Traffic labels: 7-day validation (2026-12-01 14:00 UTC to 2026-12-08 14:00 UTC, read-only)

Two views, because Analytics Engine alone never stored the best signals.

## A. Full request signals: Workers Logs replay (the production classifier on real requests)

70 random 10-minute windows from the 7 days = 28,381 requests (~7% of ~388,700 requests the Worker logged; ~13.7x to scale). "Before" is the old tag: Mozilla user agent with no bot tag = "Mozilla UNLABELED".

| before (old tag) | sample | ~7-day | human | likely_bot | verified_bot | agent |
|---|---:|---:|---:|---:|---:|---:|
| Mozilla UNLABELED | 20,271 | 277,627 | 380 (1.9%) | 17,545 (86.6%) | 2,335 (11.5%) | 11 (0.1%) |
| Mozilla tagged crawler | 5,355 | 73,341 | 0 | 2,221 (41.5%) | 3,134 (58.5%) | 0 |
| non-Mozilla (named clients, curl, node...) | 1,582 | 21,667 | 0 | 209 (13.2%) | 12 (0.8%) | 1,361 (86.0%) |
| non-Mozilla tagged indexer | 709 | 9,710 | 0 | 364 (51.3%) | 8 (1.1%) | 337 (47.5%) |
| non-Mozilla tagged uptime | 265 | 3,629 | 0 | 214 (80.8%) | 0 | 51 (19.2%) |
| non-Mozilla tagged crawler | 108 | 1,479 | 0 | 72 (66.7%) | 0 | 36 (33.3%) |
| brand-asset loads | 88 | 1,205 | 1 | 85 | 2 | 0 |
| self / uptime (Mozilla) | 3 | 41 | 0 | 0 | 0 | 3 |
| **all requests** | 28,381 | 388,700 | 381 (1.3%) | 20,710 (73.0%) | 5,491 (19.3%) | 1,799 (6.3%) |

Why Mozilla UNLABELED lands where it does (sample): rule 63 browser UA over HTTP/1.1 14,921; rule 50 headless / no browser headers 2,171; rule 60 data-center network 453; rule 20 Cloudflare verified bot 2,335 (AI Crawler 2,224, Search Engine Crawler 111); rule 80 looks like a person 380; rule 30 payment/MCP 11.
Cross-check without trusting any rule: of 18,104 page views from "Mozilla UNLABELED" in a first sample, 11 (0.06%) were followed by a logo load from the same IP in the same window; the 380 "human" ones are 1 of 380 in the second sample. Real browsers fetch the logo, so almost none of this traffic renders a page.

## B. Analytics Engine only (what old rows kept): per-request labels, then the behaviour stage

Weighted by _sample_interval. Old rows have no ASN, HTTP version or Cloudflare verified-bot category, so the request-time label cannot reach A's precision: "human" here is an upper bound (browser-looking, nothing else known).

| before (old tag) | requests | human | likely_bot | verified_bot | agent |
|---|---:|---:|---:|---:|---:|
| Mozilla UNLABELED | 226,419 | 126,206 | 100,199 | 0 | 14 |
| Mozilla tagged crawler | 74,077 | 0 | 74,060 | 0 | 17 |
| named client | 8,592 | 0 | 898 | 0 | 7,694 |
| named client tagged indexer | 5,061 | 0 | 3,067 | 0 | 1,994 |
| named client tagged uptime | 3,598 | 0 | 2,879 | 0 | 719 |
| named client tagged scanner | 2,477 | 0 | 1,932 | 0 | 545 |
| Mozilla tagged headless | 1,891 | 0 | 1,891 | 0 | 0 |
| named client tagged crawler | 1,091 | 0 | 938 | 0 | 153 |
| **all (self-test excluded)** | 323,771 | 126,206 | 186,283 | 0 | 11,282 |

Behaviour stage: 33,268 human client-days checked, 43 demoted to likely_bot ({'sweep': 41, 'rate': 2}). Request-time human before the stage: 152,840.

Per UTC day (after behaviour):

| day | human | likely_bot | verified_bot | agent |
|---|---:|---:|---:|---:|
| 2026-12-01 | 15,031 | 8,629 | 0 | 669 |
| 2026-12-02 | 29,898 | 40,160 | 0 | 1,650 |
| 2026-12-03 | 48,603 | 38,726 | 0 | 1,629 |
| 2026-12-04 | 26,111 | 37,257 | 0 | 1,576 |
| 2026-12-05 | 3,044 | 30,342 | 0 | 1,601 |
| 2026-12-06 | 1,522 | 11,466 | 0 | 1,572 |
| 2026-12-07 | 1,539 | 12,027 | 0 | 1,656 |
| 2026-12-08 | 458 | 7,676 | 0 | 929 |

## Which signals were available historically

- Available in old Analytics Engine rows: user-agent family, bot tag, route/product, access, status, verdict, hashed client id, timestamp, page-view header shape (Sec-Fetch-Mode, Accept-Language, Sec-CH-UA present or not). Behaviour (rate, path sweep, skip-heavy) was computed from these per client and day (client ids rotate weekly with the salt).
- Not stored historically: ASN / network owner, HTTP version, Cloudflare verified-bot category, TLS fingerprint, header names, asset (logo) loads. Section A recovers all of them for a sample from Workers Logs (kept 7 days); from this change on they are summarised as flags in double9 and asset loads go to vc_traffic.
- Not available on this plan at all: cf.botManagement (score, verifiedBot, ja3Hash, ja4) and cf.clientTrustScore (Enterprise Bot Management). cf.tlsClientExtensionsSha1 (TLS fingerprint) is exposed, but the script-fingerprint rule (65) is off until a list is built from labelled traffic.
- Self-test traffic (our own clients) is excluded from the tables.
