import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { blankedEnv, freePort, waitReady } from "./test-harness.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "traffic-"));
const { recordVisit, trafficSummary, websiteBookings } = await import("./traffic.mjs");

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
