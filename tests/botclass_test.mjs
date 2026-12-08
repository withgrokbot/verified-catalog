// Traffic labels (worker/src/botclass.js): rules, point labelling, the env wrapper, the asset ping, and "measurement only".
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, labelPoint, withTrafficLabel, requestSignals, behaviourReasons, LABELS, FLAGS } from "../worker/src/botclass.js";
import worker from "../worker/src/index.js";
import { assetPing } from "../worker/src/lib.js";

const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const nav = { sfm: "navigate", al: true, chua: true, hp: "HTTP/2", asn: 5089, org: "Virgin Media Limited" };
const name = (r) => Object.keys(LABELS).find((k) => LABELS[k] === r.label);

test("Cloudflare verified bot wins, including AI crawlers and a crawler UA tag", () => {
  assert.equal(name(classify({ ua: "Mozilla/5.0 (compatible; GPTBot/1.2)", vbc: "AI Crawler" }, { tag: "crawler" })), "verified_bot");
  assert.equal(classify({ ua: BROWSER, bm: { score: 99, verified: true } }).rule, 20);
});
test("a crawler UA that Cloudflare did not verify is likely_bot (could be spoofed)", () => {
  assert.equal(name(classify({ ua: "Mozilla/5.0 (compatible; Googlebot/2.1)", asn: 15169 }, { tag: "crawler", product: "view" })), "likely_bot");
});
test("Enterprise bot score and trust score are used when present", () => {
  assert.equal(classify({ ...nav, ua: BROWSER, bm: { score: 3, verified: false } }, { product: "view" }).rule, 25);
  assert.equal(classify({ ...nav, ua: BROWSER, trust: 10 }, { product: "view" }).rule, 25);
  assert.equal(name(classify({ ...nav, ua: BROWSER, bm: { score: 90, verified: false } }, { product: "view" })), "human");
});
test("payment header, paid or MCP routes are agents", () => {
  assert.equal(name(classify({ ua: "node", pay: true }, { product: "spot" })), "agent");
  assert.equal(classify({ ua: "node" }, { product: "mcp" }).rule, 30);
  assert.equal(classify({ ua: BROWSER, ...nav }, { product: "spot", access: "paid" }).rule, 30);
});
test("a browser with browser headers on a page from a home network is human", () => {
  const r = classify({ ua: BROWSER, ...nav }, { product: "view", access: "view-receipts" });
  assert.equal(name(r), "human"); assert.equal(r.rule, 80);
  assert.ok(r.flags & FLAGS.BROWSER_HEADERS); assert.ok(!(r.flags & FLAGS.DATACENTER));
});
test("browser UA from a data center, over HTTP/1.1, headless, or without browser headers is likely_bot", () => {
  assert.equal(classify({ ua: BROWSER, ...nav, asn: 16509, org: "Amazon.com, Inc." }, { product: "view" }).rule, 60);
  assert.equal(classify({ ua: BROWSER, ...nav, org: "Some Cloud Hosting Ltd" }, { product: "view" }).rule, 60);
  assert.equal(classify({ ua: BROWSER, ...nav, hp: "HTTP/1.1" }, { product: "view" }).rule, 63);
  assert.equal(classify({ ua: BROWSER.replace("Chrome", "HeadlessChrome"), ...nav }, { product: "view" }).rule, 50);
  assert.equal(classify({ ua: BROWSER, sfm: "", al: false, chua: false, hp: "HTTP/2" }, { product: "view" }).rule, 50);
  assert.equal(classify({ ua: "", hp: "HTTP/2" }, { product: "view" }).rule, 55);
});
test("a browser UA on an API route without browser headers is likely_bot; with navigation headers it stays human", () => {
  assert.equal(classify({ ua: BROWSER, sfm: "", al: false, chua: false }, { product: "spot", access: "free" }).rule, 70);
  assert.equal(name(classify({ ua: BROWSER, ...nav }, { product: "spot", access: "free" })), "human");
});
test("named SDK clients are agents; named monitors and unnamed readers are not", () => {
  assert.equal(name(classify({ ua: "node" }, { product: "spot", access: "free" })), "agent");
  assert.equal(name(classify({ ua: "python-requests/2.31" }, { product: "view" })), "agent");
  assert.equal(name(classify({ ua: "x402station/1.0" }, { product: "spot" })), "agent");
  assert.equal(name(classify({ ua: "NullClear-Canary-Auditor/1" }, { product: "spot" })), "likely_bot");
  assert.equal(name(classify({ ua: "SomethingNew/1" }, { product: "view" })), "likely_bot");
  assert.equal(name(classify({ ua: "SomethingNew/1" }, { product: "spot" })), "agent");
});
test("tags the Worker already uses map to likely_bot; self-test traffic is an agent", () => {
  for (const tag of ["uptime", "indexer", "scanner", "example-param", "ssrf-probe"]) assert.equal(classify({ ua: "curl/8" }, { tag, product: "spot" }).rule, 40, tag);
  assert.equal(classify({ ua: "withgrokbot", }, { tag: "self" }).rule, 10);
});
test("old rows: headers unknown never count as 'no browser headers', and nothing throws on junk", () => {
  const r = classify({ ua: "Mozilla" }, { product: "view", access: "view-docs-home" });
  assert.ok(r.flags & FLAGS.HEADERS_UNKNOWN);
  assert.doesNotThrow(() => classify(undefined, undefined));
  assert.doesNotThrow(() => classify({ ua: null }, { tag: 5 }));
});

test("labelPoint adds doubles 7-9 and leaves every existing blob and double alone", () => {
  const dp = { indexes: ["h:abc"], blobs: Array.from({ length: 20 }, (_, i) => (i === 15 ? "view" : i === 0 ? "h:abc" : i === 3 ? "/v1/receipts/x" : "")), doubles: [0, 0, 200, 1, 0, -1] };
  const out = labelPoint(dp, { ua: BROWSER, ...nav });
  assert.deepEqual(out.blobs, dp.blobs); assert.deepEqual(out.indexes, dp.indexes);
  assert.deepEqual(out.doubles.slice(0, 6), dp.doubles);
  assert.equal(out.doubles.length, 9);
  assert.equal(out.doubles[6], LABELS.human);
  assert.equal(dp.doubles.length, 6, "input untouched");
  assert.equal(labelPoint({ blobs: [], doubles: [1, 2, 3] }, {}).doubles.length, 3, "unknown shapes pass through");
  assert.equal(labelPoint(null, {}), null);
});

test("requestSignals reads the Free-plan fields and tolerates the Enterprise ones being absent", () => {
  const req = new Request("https://402xagent.com/", { headers: { "user-agent": BROWSER, "sec-fetch-mode": "navigate", "accept-language": "en" } });
  Object.defineProperty(req, "cf", { value: { asn: 209366, asOrganization: "SEMrush CY LTD", verifiedBotCategory: "Search Engine Optimization", httpProtocol: "HTTP/1.1", tlsClientExtensionsSha1: "abc" } });
  const s = requestSignals(req);
  assert.equal(s.vbc, "Search Engine Optimization"); assert.equal(s.hp, "HTTP/1.1"); assert.equal(s.bm, null); assert.equal(s.trust, 0); assert.equal(s.sfm, "navigate");
  assert.equal(classify(s, { product: "view" }).rule, 20);
});

test("withTrafficLabel: points written through the wrapped env carry the label; without a binding env is returned as is", () => {
  const pts = [];
  const env = { LOOKUPS: { writeDataPoint: (p) => pts.push(p) }, OTHER: 1 };
  const req = new Request("https://402xagent.com/", { headers: { "user-agent": "node" } });
  const w = withTrafficLabel(req, env);
  assert.equal(w.OTHER, 1);
  w.LOOKUPS.writeDataPoint({ blobs: Array(20).fill(""), doubles: [0, 0, 200, 0, 0, -1] });
  assert.equal(pts[0].doubles.length, 9);
  const bare = { A: 1 };
  assert.equal(withTrafficLabel(req, bare), bare);
  const thrower = withTrafficLabel(req, { LOOKUPS: { writeDataPoint() { throw new Error("AE down"); } } });
  assert.throws(() => thrower.LOOKUPS.writeDataPoint({ blobs: [], doubles: [] }), /AE down/, "the caller's own try/catch stays in charge");
});

test("measurement only: the same request gets the same status, headers and body with and without labelling", async () => {
  const mk = (extra) => ({ DATA_BASE_URL: "https://data.fixture/", CLIENT_SALT: "s", ...extra });
  const pts = [], wait = [];
  const req = () => new Request("https://402xagent.com/llms.txt", { headers: { "user-agent": BROWSER, "cf-connecting-ip": "198.51.100.9", "sec-fetch-mode": "navigate", "accept-language": "en" } });
  const a = await worker.fetch(req(), mk({}), { waitUntil() {} });
  const b = await worker.fetch(req(), mk({ LOOKUPS: { writeDataPoint: (p) => pts.push(p) } }), { waitUntil: (p) => wait.push(p) });
  await Promise.all(wait);
  assert.equal(b.status, a.status);
  assert.equal(await b.text(), await a.text());
  assert.deepEqual([...b.headers].sort(), [...a.headers].sort());
  assert.equal(pts.length, 1);
  assert.equal(pts[0].doubles.length, 9);
  assert.ok(pts[0].doubles[6] >= 1 && pts[0].doubles[6] <= 4);
});

test("asset ping: /brand/ loads go to vc_traffic with the salted client id; never throws; nothing without the binding", async () => {
  const pts = [], wait = [];
  const env = { CLIENT_SALT: "s", TRAFFIC: { writeDataPoint: (p) => pts.push(p) } };
  const res = await worker.fetch(new Request("https://402xagent.com/brand/logo-light.png", { headers: { "user-agent": BROWSER, "cf-connecting-ip": "198.51.100.9" } }), env, { waitUntil: (p) => wait.push(p) });
  await Promise.all(wait);
  assert.equal(res.status, 200);
  assert.equal(pts.length, 1);
  assert.match(pts[0].blobs[0], /^h:[0-9a-f]+$/); assert.equal(pts[0].blobs[1], "/brand/logo-light.png");
  assert.ok(!JSON.stringify(pts[0]).includes("198.51.100.9"), "no raw IP");
  assert.equal(await assetPing(new Request("https://x/brand/a.png"), {}, new URL("https://x/brand/a.png")), false);
  assert.equal(await assetPing(new Request("https://x/brand/a.png"), { TRAFFIC: { writeDataPoint() { throw new Error("x"); } } }, new URL("https://x/brand/a.png")), false);
  const none = await worker.fetch(new Request("https://402xagent.com/llms.txt"), { CLIENT_SALT: "s", TRAFFIC: { writeDataPoint: (p) => pts.push(p) } }, { waitUntil() {} });
  assert.equal(pts.length, 1, "other routes write no asset point");
  assert.ok(none.status);
});

test("behaviour reasons: rate, sweep, skip-heavy and no-asset", () => {
  assert.deepEqual(behaviourReasons({ n: 3, maxPerMin: 2, distinctPaths: 3, skipRows: 0, assetLoads: null, pageViews: 3 }), []);
  assert.deepEqual(behaviourReasons({ n: 40, maxPerMin: 15, distinctPaths: 30, skipRows: 0, assetLoads: null, pageViews: 40 }), ["rate", "sweep"]);
  assert.deepEqual(behaviourReasons({ n: 12, maxPerMin: 2, distinctPaths: 2, skipRows: 11, assetLoads: null, pageViews: 0 }), ["skip_heavy"]);
  assert.deepEqual(behaviourReasons({ n: 4, maxPerMin: 1, distinctPaths: 4, skipRows: 0, assetLoads: 0, pageViews: 4 }), ["no_assets"]);
  assert.deepEqual(behaviourReasons({ n: 4, maxPerMin: 1, distinctPaths: 4, skipRows: 0, assetLoads: 2, pageViews: 4 }), []);
});
