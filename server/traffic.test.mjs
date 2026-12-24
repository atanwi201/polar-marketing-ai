import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { blankedEnv, freePort, waitReady } from "./test-harness.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "traffic-"));
const { recordVisit, trafficSummary, websiteBookings, advancedStats } = await import("./traffic.mjs");

const at = Date.parse("2026-12-24T12:00:00Z");
const who = { ip: "203.0.113.5", agent: "Mozilla/5.0 (iPhone)" };

test("one visitor a day, every page view counted", () => {
  recordVisit("a", who, at);
  recordVisit("a", who, at);
  recordVisit("a", { ...who, ip: "203.0.113.6" }, at);
  assert.deepEqual(trafficSummary("a", at).today, { views: 3, visits: 2 });
  assert.deepEqual(trafficSummary("b", at).today, { views: 0, visits: 0 });
});

test("bots and empty user agents are ignored", () => {
  assert.equal(recordVisit("c", { ip: "1", agent: "Googlebot/2.1" }, at), false);
  assert.equal(recordVisit("c", { ip: "1" }, at), false);
});

test("periods add up and end today", () => {
  recordVisit("d", who, at - 10 * 864e5);
  recordVisit("d", who, at);
  const s = trafficSummary("d", at);
  assert.equal(s.week.visits, 1);
  assert.equal(s.month.visits, 2);
  assert.equal(s.days.length, 30);
  assert.equal(s.days.at(-1).day, "2026-12-24");
});

test("page hits on a client site reach their portal, without bots or the business itself", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "traffic-data-")), sites = mkdtempSync(join(tmpdir(), "traffic-sites-"));
  writeFileSync(join(data, "studio.json"), JSON.stringify({ clients: [{ id: "c1", token: "tok123456789", name: "Demo", siteSlug: "demo", domain: "demo.example", site: { status: "ready", url: "/sites/demo/" } }], briefs: [], posts: [], videos: [], messages: [], settings: {} }));
  mkdirSync(join(sites, "demo"));
  writeFileSync(join(sites, "demo", "index.html"), "<p>hi</p>");
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [join(import.meta.dirname, "index.mjs")], { env: { ...process.env, ...blankedEnv(), PORT: String(port), DATA_DIR: data, SITES_DIR: sites }, stdio: "ignore" });
  t.after(() => child.kill());
  await waitReady(base, child);
  for (const headers of [{ "user-agent": "Mozilla/5.0" }, { "user-agent": "Mozilla/5.0" }, { "user-agent": "Googlebot" }, { "user-agent": "Mozilla/5.0", cookie: "isla_client=c1.x" }]) {
    assert.equal((await fetch(`${base}/sites/demo/`, { headers })).status, 200);
  }
  const beacon = (origin) => fetch(`${base}/api/hit/demo`, { method: "POST", headers: { origin, "user-agent": "Mozilla/5.0 (beacon)" } }).then((r) => r.status);
  assert.equal(await beacon("https://someone-else.example"), 204);
  assert.equal(await beacon("https://www.demo.example"), 204);
  const view = await (await fetch(`${base}/api/portal/tok123456789`)).json();
  assert.deepEqual(view.traffic.today, { views: 3, visits: 2 });
});

test("the period before is only shown when fully counted; bookings count website ones only", () => {
  recordVisit("e", who, at - 8 * 864e5);
  assert.equal(trafficSummary("e", at).before.week, null);
  recordVisit("e", who, at - 20 * 864e5);
  assert.deepEqual(trafficSummary("e", at).before.week, { views: 1, visits: 1 });
  const b = (source, status = "confirmed") => ({ clientId: "e", source, status, createdAt: new Date(at).toISOString() });
  assert.equal(websiteBookings([b("website"), b("link"), b("website", "cancelled")], "e", at).week, 1);
});

test("advanced figures: phone share, hours and languages", () => {
  recordVisit("f", { ...who, lang: "de-DE,de;q=0.9" }, at);
  recordVisit("f", { ip: "9", agent: "Mozilla/5.0 (Macintosh)", lang: "es-ES" }, at);
  const a = advancedStats("f", at).week;
  assert.equal(a.phonePct, 50);
  assert.deepEqual(a.hours, [{ hour: 12, visits: 2 }]);
  assert.deepEqual(a.langs.map((x) => x.code).sort(), ["de", "es"]);
  assert.equal(a.pagesPerVisit, 1);
});

test("a like on a dish shows on the menu and in the portal", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "likes-"));
  const item = (id, name) => ({ id, name: { es: name }, description: {}, priceCents: 500, allergens: [], photo: "", available: true });
  writeFileSync(join(data, "studio.json"), JSON.stringify({ clients: [{ id: "c1", token: "tok123456789", name: "Demo" }], briefs: [], posts: [], videos: [], messages: [], settings: {}, menu: { configs: [{ clientId: "c1", enabled: true, code: "abcdefgh", languages: ["es"], currency: "EUR", categories: [{ id: "k", name: { es: "Kebabs" }, items: [item("i1", "Durum"), item("i2", "Falafel")] }] }] } }));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [join(import.meta.dirname, "index.mjs")], { env: { ...process.env, ...blankedEnv(), PORT: String(port), DATA_DIR: data }, stdio: "ignore" });
  t.after(() => child.kill());
  await waitReady(base, child);
  const like = (body) => fetch(`${base}/api/menu/abcdefgh/like`, { method: "POST", body: JSON.stringify(body) });
  assert.deepEqual(await (await like({ item: "i2", like: true })).json(), { ok: true });
  assert.equal((await like({ item: "nope" })).status, 404);
  const html = await (await fetch(`${base}/menu/abcdefgh`, { headers: { "user-agent": "Mozilla/5.0" } })).text();
  assert.match(html, /Lo más gustado[\s\S]*Falafel/);
  new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]); // the inline script must parse
  const view = await (await fetch(`${base}/api/portal/tok123456789`)).json();
  assert.equal(view.menuStats.views.week, 1);
  assert.deepEqual(view.menuStats.top, ["Falafel"]);
  assert.ok(!html.includes("data-n=") && !JSON.stringify(await (await fetch(`${base}/api/menu/abcdefgh`)).json()).includes("likes"));
});

test("a website-only zip needs nothing from this server", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { zipStandalone } = await import("./sitezip.mjs");
  const { unzipSync, strFromU8 } = await import("fflate");
  const { injectBookingCta } = await import("./bookings-links.mjs");
  const { blockReason, weeklyCap } = await import("./limits.mjs");
  const dir = mkdtempSync(join(tmpdir(), "standalone-")), host = "https://studio.example/sites/x";
  writeFileSync(join(dir, "index.html"), injectBookingCta(`<link rel="canonical" href="${host}/"><body><script>navigator.sendBeacon("https://studio.example/api/hit/x")</script></body>`, { booking: { url: "https://studio.example/book/1", kind: "table" } }));
  writeFileSync(join(dir, "sitemap.xml"), host);
  const out = unzipSync(await zipStandalone(dir, { hosted: host }));
  assert.ok(!strFromU8(out["index.html"]).includes("studio.example"));
  assert.ok(out["vercel.json"] && out["render.yaml"] && out["README.md"] && !out["sitemap.xml"]);
  assert.equal(weeklyCap({ plan: "web" }), 0);
  assert.equal(weeklyCap({ plan: "free" }), 2);
  assert.equal(blockReason({ plan: "web" }).code, "static");
});
