// Website visit counter. Counted on the server when a page under /sites/<slug>/ is served: no script, no cookie.
// Only daily totals are stored (db.traffic[clientId][YYYY-MM-DD] = {views, visits}). To count a visitor once a day,
// a salted hash of address + browser is kept in memory only; the salt changes daily, and a restart forgets both.
import { createHash, randomBytes } from "node:crypto";
import { db, save } from "./store.mjs";

const KEEP_DAYS = 400;
const MAX_SEEN = 50000; // memory guard: past this, new addresses count as views only
const FLUSH_MS = 60000; // studio.json is rewritten whole, so never save once per hit
const BOTS = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|monitor|uptime|curl|wget|python|headless|lighthouse/i;
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Atlantic/Canary", year: "numeric", month: "2-digit", day: "2-digit" });
export const dayOf = (at = Date.now()) => dayFormat.format(at);
const daysBefore = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) - n * 864e5).toISOString().slice(0, 10);

let seenDay = "", salt = "", seen = new Set(), timer = null;

export function recordVisit(clientId, { ip, agent = "" }, at = Date.now()) {
  if (!agent || BOTS.test(agent)) return false;
  const day = dayOf(at);
  if (day !== seenDay) { seenDay = day; salt = randomBytes(16).toString("hex"); seen = new Set(); }
  const mine = ((db.traffic ??= {})[clientId] ??= {});
  if (!mine[day]) for (const d of Object.keys(mine)) if (d < daysBefore(day, KEEP_DAYS)) delete mine[d];
  const row = (mine[day] ??= { views: 0, visits: 0 });
  row.views++;
  const who = createHash("sha256").update(`${salt}|${clientId}|${ip}|${agent}`).digest("base64");
  if (!seen.has(who) && seen.size < MAX_SEEN) { seen.add(who); row.visits++; }
  timer ??= setTimeout(() => { timer = null; void save(); }, FLUSH_MS).unref();
  return true;
}

/** Is this Origin the business's own domain? Sites hosted elsewhere report their visits from there. */
export function ownOrigin(client, origin) {
  const host = (u) => { try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, ""); } catch { return ""; } };
  const from = /^https:\/\//.test(origin ?? "") ? host(origin) : "";
  return Boolean(from) && [client.domain, client.websiteUrl].some((u) => u && host(u) === from);
}

/** The line a site hosted elsewhere needs so its visits are counted. */
export const beaconTag = (base, client) => `<script>navigator.sendBeacon("${base.replace(/\/$/, "")}/api/hit/${client.siteSlug || client.id}")</script>`;

/** Online bookings that came in through the website button, per period. */
export function websiteBookings(items, clientId, at = Date.now()) {
  const today = dayOf(at), mine = items.filter((b) => b.clientId === clientId && b.source === "website" && b.status !== "cancelled").map((b) => dayOf(Date.parse(b.createdAt)));
  const count = (n) => mine.filter((d) => d > daysBefore(today, n) && d <= today).length;
  return { today: count(1), week: count(7), month: count(30) };
}

/** Totals for today and the last 7 and 30 days, plus one row per day for the last 30 (oldest first). */
export function trafficSummary(clientId, at = Date.now()) {
  const mine = db.traffic?.[clientId] ?? {}, today = dayOf(at);
  const all = Array.from({ length: 60 }, (_, i) => { const day = daysBefore(today, 59 - i); return { day, views: mine[day]?.views ?? 0, visits: mine[day]?.visits ?? 0 }; });
  const add = (rows) => rows.reduce((t, d) => ({ views: t.views + d.views, visits: t.visits + d.visits }), { views: 0, visits: 0 });
  const since = Object.keys(mine).sort()[0] ?? null;
  // The period before is only comparable when counting already covered all of it.
  const before = (n) => (since && since <= all[60 - 2 * n].day ? add(all.slice(60 - 2 * n, 60 - n)) : null);
  return {
    today: add(all.slice(-1)), week: add(all.slice(-7)), month: add(all.slice(-30)),
    before: { today: before(1), week: before(7), month: before(30) }, days: all.slice(-30), since,
  };
}
