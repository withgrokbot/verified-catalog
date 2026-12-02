// Human /status page reads the same payload as /health; /health stays JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { VERSION } from "../worker/src/lib.js";
import { HOME_CSP } from "../worker/src/home.js";

const env = { CLIENT_SALT: "t", ENDPOINT_REPORT: "1", WATCHTOWER: "1" };
const get = (p, accept = "text/html,application/xhtml+xml,*/*;q=0.8") =>
  worker.fetch(new Request("https://402xagent.com" + p, { headers: { accept, "user-agent": "Mozilla/5.0" } }), env, { waitUntil() {} });

test("/health stays machine JSON; /status is a human page of the same facts", async () => {
  const h = await get("/health", "application/json");
  assert.equal(h.status, 200);
  assert.match(h.headers.get("content-type"), /application\/json/);
  assert.deepEqual(await h.json(), { ok: true, version: VERSION });

  const s = await get("/status");
  assert.equal(s.status, 200);
  assert.match(s.headers.get("content-type"), /text\/html/);
  assert.equal(s.headers.get("content-security-policy"), HOME_CSP);
  assert.equal(s.headers.get("cache-control"), "no-store");
  const t = await s.text();
  assert.match(t, /<title>Status · 402xAgent<\/title>/);
  assert.match(t, /All systems up\./);
  assert.ok(t.includes(`Version <code>${VERSION}</code>`));
  assert.match(t, /Health: <code>ok: true<\/code>/);
  assert.match(t, /href="\/health"/);
  assert.ok(!t.includes("<h4>"), "footer headings are not h4");
  assert.match(t, /content="summary_large_image"/);
  assert.match(t, /og:image" content="https:\/\/402xagent\.com\/og\.png"/);
});

test("sitemap lists /status; /health is not replaced", async () => {
  const sm = await (await get("/sitemap.xml", "*/*")).text();
  assert.match(sm, /<loc>https:\/\/402xagent\.com\/status<\/loc>/);
  const h = await get("/health", "text/html");
  assert.match(h.headers.get("content-type"), /application\/json/);
});
