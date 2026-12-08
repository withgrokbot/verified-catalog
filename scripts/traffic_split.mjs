#!/usr/bin/env node
// Daily traffic split: human / likely_bot / verified_bot / agent, from the Worker's Analytics Engine data (read-only).
//   CF_ACCOUNT_ID=... CF_API_TOKEN=... node scripts/traffic_split.mjs [--days 7] [--json out.json]     (token: "Account Analytics: Read")
//   node scripts/traffic_split.mjs --rows rows.json [--assets assets.json]                              (offline, same rows)
// Rows written by Worker code with traffic labels carry double7 (label), double8 (rule), double9 (flags): used as is ("live").
// Older rows have none: they are labelled here with the same classifier from what those rows kept ("backfill": user-agent
// family, bot tag, route, and for page views the Sec-Fetch / Accept-Language / Sec-CH-UA shape). ASN, HTTP version and Cloudflare's
// verified-bot category were not stored before, so backfilled labels are weaker; the report says how many rows are which.
// Second stage (behaviour, per client and UTC day, never per request): a "human" client-day is demoted to likely_bot when it shows a
// request rate, a path sweep or a skip-heavy pattern (BEHAVIOUR in botclass.js), or, when asset loads are measured (vc_traffic),
// when it fetched pages but never the site logo. Measurement only: nothing here blocks, limits or changes any response.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { classify, behaviourReasons, LABEL_NAMES, LABELS } from "../worker/src/botclass.js";

const BOT_TAGS = new Set(["self", "uptime", "crawler", "indexer", "scanner", "example-param", "ssrf-probe", "headless"]);
const COLS = "blob1 AS c, blob4 AS ep, blob6 AS reason, blob9 AS ua, blob11 AS ref, blob13 AS access, blob16 AS product, blob18 AS shape, blob19 AS verdict, double3 AS st, double7 AS lab, double8 AS rule, double9 AS flags, toUInt32(timestamp) AS ts, _sample_interval AS w";

export async function aeQuery(sql, acct = process.env.CF_ACCOUNT_ID, tok = process.env.CF_API_TOKEN) {
  if (!acct || !tok) throw new Error("set CF_ACCOUNT_ID and CF_API_TOKEN, or pass --rows");
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/analytics_engine/sql`, { method: "POST", headers: { Authorization: "Bearer " + tok }, body: sql });
  if (!r.ok) throw new Error(`Analytics Engine ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).data || [];
}
const fmt = (d) => d.toISOString().slice(0, 19).replace("T", " ");
export async function fetchRows(days, now = new Date()) {
  const end = new Date(Math.floor(now.getTime() / 3600e3) * 3600e3), rows = [];
  for (let t = new Date(end.getTime() - days * 86400e3); t < end; t = new Date(t.getTime() + 3 * 3600e3)) {
    const n = new Date(t.getTime() + 3 * 3600e3);
    const got = await aeQuery(`SELECT ${COLS} FROM vc_lookups WHERE timestamp >= toDateTime('${fmt(t)}') AND timestamp < toDateTime('${fmt(n)}') AND blob16 != 'anchor' LIMIT 100000 FORMAT JSON`);
    if (got.length >= 100000) console.error("warning: 3-hour window hit the 100000-row cap at " + fmt(t));
    rows.push(...got);
  }
  return { rows, from: new Date(end.getTime() - days * 86400e3), to: end };
}
export async function fetchAssets(days, now = new Date()) {
  try {
    const end = new Date(Math.floor(now.getTime() / 3600e3) * 3600e3), start = new Date(end.getTime() - days * 86400e3);
    return await aeQuery(`SELECT blob1 AS c, toUInt32(timestamp) AS ts FROM vc_traffic WHERE timestamp >= toDateTime('${fmt(start)}') AND timestamp < toDateTime('${fmt(end)}') LIMIT 100000 FORMAT JSON`);
  } catch (_) { return null; } // dataset not created yet / not readable: asset loads "not measured"
}

/** Header shape recorded on page views: "sfm:navigate|al:1|chua:0". Anything else (API rows) = headers unknown. */
export function shapeSignals(shape) {
  const m = /^sfm:([^|]*)\|al:([01])\|chua:([01])/.exec(String(shape || ""));
  return m ? { sfm: m[1] === "-" ? "" : m[1], al: m[2] === "1", chua: m[3] === "1" } : {};
}
const legacyBucket = (r) => {
  const tag = BOT_TAGS.has(r.reason) ? r.reason : "";
  const moz = r.ua === "Mozilla";
  return (moz ? "Mozilla" : r.ua === "none" ? "no UA" : "named client") + (tag ? ` tagged ${tag}` : moz ? " UNLABELED" : "");
};
export function labelRow(r) {
  const stored = Number(r.lab) || 0;
  if (stored > 0) return { label: stored, rule: Number(r.rule) || 0, source: "live" };
  const tag = BOT_TAGS.has(r.reason) ? r.reason : "";
  const product = r.product === "pack" || r.product === "lookup-paid" ? r.product : r.product || "";
  // old rows kept only the UA family ("Mozilla", "node", "none"): rebuild a UA the classifier recognises
  const ua = r.ua === "none" ? "" : r.ua === "Mozilla" || r.ua === "Opera" ? r.ua + "/5.0" : r.ua;
  const c = classify({ ua, ...shapeSignals(r.shape) }, { tag, product, access: r.access, client: r.c, ref: r.ref });
  return { label: c.label, rule: c.rule, source: "backfill" };
}

export function analyse(rows, assetRows = null) {
  const assetsByDay = assetRows ? new Set(assetRows.map((a) => a.c + "|" + new Date(a.ts * 1000).toISOString().slice(0, 10))) : null;
  const day = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
  const L = rows.map((r) => ({ r, ...labelRow(r), w: Number(r.w) || 1, d: day(r.ts), bucket: legacyBucket(r) }));
  // behaviour stage over request-time "human" rows
  const agg = new Map();
  for (const x of L) {
    if (x.label !== LABELS.human) continue;
    const k = x.r.c + "|" + x.d;
    const a = agg.get(k) || { n: 0, perMin: new Map(), paths: new Set(), skipRows: 0, pageViews: 0 };
    a.n++; a.perMin.set(x.r.ts - (x.r.ts % 60), (a.perMin.get(x.r.ts - (x.r.ts % 60)) || 0) + 1); a.paths.add(x.r.ep);
    if (/^\/v1\/skips/.test(x.r.ep) || x.r.verdict === "skip") a.skipRows++;
    if (x.r.product === "view") a.pageViews++;
    agg.set(k, a);
  }
  const demote = new Map();
  for (const [k, a] of agg) {
    const why = behaviourReasons({ n: a.n, maxPerMin: Math.max(...a.perMin.values()), distinctPaths: a.paths.size, skipRows: a.skipRows, assetLoads: assetsByDay ? (assetsByDay.has(k) ? 1 : 0) : null, pageViews: a.pageViews });
    if (why.length) demote.set(k, why);
  }
  const final = (x) => (x.label === LABELS.human && demote.has(x.r.c + "|" + x.d) ? LABELS.likely_bot : x.label);
  const sum = (f) => L.filter(f).reduce((s, x) => s + x.w, 0);
  const real = L.filter((x) => x.rule !== 10); // self-test traffic is reported on its own line, not in the split
  const names = LABEL_NAMES.slice(1);
  const table = {}, byDay = {}, bySource = { live: 0, backfill: 0 };
  for (const x of real) {
    const t = (table[x.bucket] = table[x.bucket] || { total: 0, request_time: {}, after_behaviour: {} });
    t.total += x.w;
    const a = LABEL_NAMES[x.label], b = LABEL_NAMES[final(x)];
    t.request_time[a] = (t.request_time[a] || 0) + x.w; t.after_behaviour[b] = (t.after_behaviour[b] || 0) + x.w;
    const dd = (byDay[x.d] = byDay[x.d] || Object.fromEntries(names.map((n) => [n, 0])));
    dd[b] += x.w; bySource[x.source] += x.w;
  }
  const humanClientDays = [...agg.keys()].length, demoted = demote.size;
  const tot = (key) => Object.fromEntries(names.map((n) => [n, Object.values(table).reduce((s, t) => s + (t[key][n] || 0), 0)]));
  return { rows: rows.length, weighted: sum(() => true), self_test_excluded: sum((x) => x.rule === 10), by_source: bySource, legacy_bucket_vs_label: table, totals_request_time: tot("request_time"), totals_after_behaviour: tot("after_behaviour"), by_day: byDay,
    behaviour: { human_client_days: humanClientDays, demoted_client_days: demoted, reasons: [...demote.values()].flat().reduce((o, w) => ((o[w] = (o[w] || 0) + 1), o), {}), assets_measured: !!assetsByDay } };
}

export function markdown(a, range = "") {
  const names = LABEL_NAMES.slice(1), pct = (n, t) => (t ? (100 * n / t).toFixed(1) + "%" : "-");
  const out = [`# Traffic split ${range}`.trim(), "", `Requests (weighted): ${a.weighted} (self-test excluded from the table: ${a.self_test_excluded}). Rows labelled by the Worker: ${a.by_source.live}; labelled here from stored fields: ${a.by_source.backfill}.`, "",
    "## Before (what the old tag said) vs after (label, then label after the behaviour stage)", "",
    "| before | requests | " + names.map((n) => n + " (request-time)").join(" | ") + " | " + names.map((n) => n + " (after behaviour)").join(" | ") + " |", "|---|---:|" + "---:|".repeat(names.length * 2)];
  for (const [k, t] of Object.entries(a.legacy_bucket_vs_label).sort((x, y) => y[1].total - x[1].total))
    out.push(`| ${k} | ${t.total} | ` + names.map((n) => t.request_time[n] || 0).join(" | ") + " | " + names.map((n) => t.after_behaviour[n] || 0).join(" | ") + " |");
  out.push(`| **all** | ${a.weighted - a.self_test_excluded} | ` + names.map((n) => a.totals_request_time[n]).join(" | ") + " | " + names.map((n) => a.totals_after_behaviour[n]).join(" | ") + " |", "");
  const T = Object.values(a.totals_after_behaviour).reduce((s, n) => s + n, 0);
  out.push("Share after behaviour: " + names.map((n) => `${n} ${pct(a.totals_after_behaviour[n], T)}`).join(", "), "", "## Per UTC day (after behaviour)", "", "| day | " + names.join(" | ") + " |", "|---|" + "---:|".repeat(names.length));
  for (const [d, v] of Object.entries(a.by_day).sort()) out.push(`| ${d} | ` + names.map((n) => v[n]).join(" | ") + " |");
  out.push("", `Behaviour stage: ${a.behaviour.human_client_days} human client-days, ${a.behaviour.demoted_client_days} demoted (${JSON.stringify(a.behaviour.reasons)}). Asset loads ${a.behaviour.assets_measured ? "measured (vc_traffic)" : "not measured (no vc_traffic data)"}.`);
  return out.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  let rows, assets, range = "";
  if (arg("--rows")) { rows = JSON.parse(readFileSync(arg("--rows"), "utf8")); assets = arg("--assets") ? JSON.parse(readFileSync(arg("--assets"), "utf8")) : null; }
  else { const days = Math.min(30, Math.max(1, Number(arg("--days", 7)))); const f = await fetchRows(days); rows = f.rows; assets = await fetchAssets(days); range = `${f.from.toISOString().slice(0, 16)}Z to ${f.to.toISOString().slice(0, 16)}Z`; }
  const a = analyse(rows, assets);
  if (arg("--json")) writeFileSync(arg("--json"), JSON.stringify(a, null, 1));
  console.log(markdown(a, range));
}
