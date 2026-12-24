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

/** Totals for today and the last 7 and 30 days, plus one row per day for the last 30 (oldest first). */
export function trafficSummary(clientId, at = Date.now()) {
  const mine = db.traffic?.[clientId] ?? {}, today = dayOf(at);
  const days = Array.from({ length: 30 }, (_, i) => { const day = daysBefore(today, 29 - i); return { day, views: mine[day]?.views ?? 0, visits: mine[day]?.visits ?? 0 }; });
  const sum = (n) => days.slice(-n).reduce((t, d) => ({ views: t.views + d.views, visits: t.visits + d.visits }), { views: 0, visits: 0 });
  return { today: sum(1), week: sum(7), month: sum(30), days, since: Object.keys(mine).sort()[0] ?? null };
}
