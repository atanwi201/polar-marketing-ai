// The Hojas bookkeeper. The model reads what the business says (typed, dictated or a photo of a
// receipt or delivery note) and answers with ONE JSON object: a short reply plus rows to add, rows to
// change, rows to delete, or a question to compute. The server validates every value against the
// sheet's columns and computes every number in an answer from the stored rows: the model never does
// the maths, so it cannot invent an amount.
// Which AI: the sheet's pinned provider/model (set by the owner), else the business's provider, else
// Polar's free-first chain (openrouter.mjs).
import { complete, aiKey, runWithProvider, withClientAi } from "./openrouter.mjs";
import * as S from "./sheets.mjs";

const str = (v, n = 600) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

function columnsText(sheet) {
  const cur = sheet.currency;
  // Functions, not strings: only the column's own type is described (a list's options exist only on lists).
  const KIND = {
    text: () => "text",
    number: (f) => `number (${f.decimals ?? 2} decimals max)`,
    quantity: (f) => `number, measured in ${f.unit}`,
    money: () => `money in ${cur}: a plain number with a dot, e.g. 12.50`,
    date: (f) => `date YYYY-MM-DD${f.month ? " (splits the sheet into months; today when not said)" : ""}`,
    select: (f) => `exactly one of the ids ${(f.options ?? []).map((o) => `"${o.id}" (${o.label.es} / ${o.label.en})`).join(", ")}`,
    check: () => "true or false",
    items: () => `list of lines [{"name": text, "qty": number, "price": price of ONE unit before tax}]`,
    tax: () => `{"rate": 0.07 for IGIC | 0.21 for IVA | 0, "amount": the tax printed on the receipt, or null}`,
    total: () => `what was paid in ${cur}; leave it out when you give the lines (the app adds lines + tax)`,
  };
  return sheet.fields.map((f) => {
    const kind = (KIND[f.type] ?? KIND.text)(f);
    let t = `- "${f.key}" = ${f.label.es} / ${f.label.en}: ${kind}`;
    if (f.required) t += ". REQUIRED";
    if (f.hint?.en) t += `. ${f.hint.en}`;
    return t;
  }).join("\n");
}

function rowsText(sheet, limit = 25) {
  const rows = S.listRows(sheet).slice(0, limit).reverse();
  if (!rows.length) return "(no rows yet)";
  return rows.map((r) => `#${r.n} | ` + sheet.fields.map((f) => `${f.key}=${S.display(f, r.values[f.key], "en", sheet.currency) || "-"}`).join(" | ")).join("\n");
}

const WEEK = { es: ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"], en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] };

export function systemPrompt(client, sheet, { voice = false, day = S.today() } = {}) {
  const wd = WEEK.en[new Date(day + "T12:00:00Z").getUTCDay()];
  const notes = sheet.instructions?.en || sheet.instructions?.es || "";
  return `You keep the spreadsheet "${sheet.name.es}" for the business "${client.name ?? "the business"}". You talk with its owner.
Today is ${wd} ${day}. Currency: ${sheet.currency}.

Columns ("key" = name: what goes in it):
${columnsText(sheet)}
${notes ? `\nHow this sheet is used: ${notes}\n` : ""}
Reply with ONLY one JSON object, no prose around it:
{"reply": "your short answer to the owner", "add": [{<key>: value, ...}], "update": [{"n": row number, "set": {<key>: value}}], "delete": [row numbers], "ask": null or {"sum": "<key to add up>", "group": "<key to split by, or empty>", "from": "YYYY-MM-DD or empty", "to": "YYYY-MM-DD or empty", "where": {"<key>": "text the value must contain"}}}

Rules:
- When the owner tells you about something to record, put it in "add" straight away. Do not ask for confirmation. Use only the keys above and only values you were told or can read. Never invent a value or a row.
- If a REQUIRED value is missing or unclear, add nothing and ask for it in "reply".
- Resolve dates like "yesterday" or "last Monday" against today.
- Corrections ("that was 12, not 21", "change the last one") go in "update" with the row number from the rows below. Remove rows only when asked, with "delete".
- For questions about totals, amounts, quantities or "how much", fill "ask" and do NOT write any number in "reply": the app computes the exact figures and adds them after your reply. Keep "reply" to a short lead-in.
- Photos: read the receipt or delivery note and add rows as the notes above say. Add "photo": 0 (the index of the photo it came from) to each row that comes from a photo. If a photo is not readable, say so in "reply".
- Do not add a row that is already in the sheet below.
- Write "reply" in the language the owner uses (Spanish or English), in one or two short sentences, without tables.${voice ? "\n- The owner is speaking and will hear the reply: plain spoken sentences, no symbols, no row hashes (say \"fila 12\" / \"row 12\")." : ""}
- Leave out keys you do not use ("add": [] and "ask": null are fine).

Rows in the sheet (newest last):
${rowsText(sheet)}`;
}

/** Run one completion with the AI the owner chose for this sheet (or the business, or Auto). */
async function callAi(client, sheet, opts) {
  if (!aiKey()) throw new S.SheetError("The assistant is not available right now. Add the row by hand.", "El asistente no está disponible ahora. Añade la fila a mano.", 503, "no_ai");
  const model = sheet.ai?.model || undefined;
  const run = () => complete({ key: aiKey(), ...opts, ...(model ? { model } : {}) });
  const pin = sheet.ai?.provider && sheet.ai.provider !== "auto" ? sheet.ai.provider : "";
  if (pin) return runWithProvider(pin, run);
  return withClientAi(() => run())(client);
}

/** Only the sheet's own keys, plus the photo index. */
function pick(sheet, obj) {
  const out = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const f of sheet.fields) if (f.key in obj) out[f.key] = obj[f.key];
  return out;
}

const fmtMoney = (cents, cur, lang) => {
  try { return new Intl.NumberFormat(lang === "en" ? "en-GB" : "es-ES", { style: "currency", currency: cur }).format(cents / 100); }
  catch { return `${(cents / 100).toFixed(2)} ${cur}`; }
};
const fmtNum = (n, lang) => new Intl.NumberFormat(lang === "en" ? "en-GB" : "es-ES", { maximumFractionDigits: 3 }).format(n);
const fmtDay = (d, lang) => new Date(d + "T12:00:00Z").toLocaleDateString(lang === "en" ? "en-GB" : "es-ES", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** Compute the answer to a question. Pure: rows in, text out. */
export function computeAsk(sheet, ask, lang = "es") {
  const sumF = sheet.fields.find((f) => f.key === ask?.sum && f.sum) ?? S.mainMoney(sheet) ?? sheet.fields.find((f) => f.sum);
  const groupF = sheet.fields.find((f) => f.key === ask?.group && f.key !== sumF?.key);
  const mf = S.monthField(sheet);
  const from = S.parseDate(ask?.from) || "", to = S.parseDate(ask?.to) || "";
  let rows = S.rowsOf(sheet);
  if (mf && from) rows = rows.filter((r) => String(r.values[mf.key] ?? "") >= from);
  if (mf && to) rows = rows.filter((r) => String(r.values[mf.key] ?? "") <= to);
  for (const [k, want] of Object.entries(ask?.where && typeof ask.where === "object" ? ask.where : {})) {
    const f = sheet.fields.find((x) => x.key === k);
    const w = fold(want);
    if (!f || !w) continue;
    rows = rows.filter((r) => {
      const v = r.values[f.key];
      if (f.type === "items") return (v ?? []).some((i) => fold(i.name).includes(w));
      return fold(S.display(f, v, "es")).includes(w) || fold(S.display(f, v, "en")).includes(w) || fold(v).includes(w);
    });
  }
  const en = lang === "en";
  const span = from || to ? ` (${from ? fmtDay(from, lang) : "…"} – ${to ? fmtDay(to, lang) : "…"})` : "";
  if (!sumF) return { text: en ? `${rows.length} rows${span}.` : `${rows.length} filas${span}.`, total: null, count: rows.length };
  const money = sumF.type === "money" || sumF.type === "total";
  const show = (v) => (money ? fmtMoney(v, sheet.currency, lang) : `${fmtNum(v, lang)}${sumF.unit ? " " + sumF.unit : ""}`);
  const total = rows.reduce((n, r) => n + (Number(r.values[sumF.key]) || 0), 0);
  const label = sumF.label[lang] ?? sumF.label.es;
  const lines = [en
    ? `${label}: ${show(total)} across ${rows.length} ${rows.length === 1 ? "row" : "rows"}${span}.`
    : `${label}: ${show(total)} en ${rows.length} ${rows.length === 1 ? "fila" : "filas"}${span}.`];
  if (groupF && rows.length) {
    const m = new Map();
    for (const r of rows) {
      const k = S.display(groupF, r.values[groupF.key], lang) || (en ? "(empty)" : "(vacío)");
      const g = m.get(k) ?? { v: 0, n: 0 };
      g.v += Number(r.values[sumF.key]) || 0; g.n++;
      m.set(k, g);
    }
    for (const [k, g] of [...m.entries()].sort((a, b) => b[1].v - a[1].v).slice(0, 10)) lines.push(`• ${k}: ${show(g.v)} (${g.n})`);
  }
  return { text: lines.join("\n"), total, count: rows.length };
}

/**
 * One chat turn. Returns { text, actions, added (rows), photoOf (rowId -> photo index), model }.
 * `group` makes all changes of the turn undo together.
 */
export async function respond(client, sheet, { text = "", images = [], history = [], lang = "es", voice = false, group = "" } = {}) {
  const system = systemPrompt(client, sheet, { voice });
  const convo = history.slice(-10).map((m) => {
    const did = (m.actions ?? []).map((a) => `${a.kind} #${(a.ns ?? []).join(", #")}`).join("; ");
    return `${m.role === "user" ? "Owner" : "You"}: ${m.text}${did ? ` [${did}]` : ""}`;
  }).join("\n");
  const prompt = `${convo ? `Conversation so far:\n${convo}\n\n` : ""}Owner now${images.length ? ` (sent ${images.length} photo${images.length > 1 ? "s" : ""})` : ""}: ${text || "(only the photo)"}\n\nAnswer with the JSON object only.`;
  let out;
  try {
    out = await callAi(client, sheet, { system, prompt, images, json: true, tier: images.length ? "quick" : "default", maxTokens: 2000 });
  } catch (e) {
    if (e instanceof S.SheetError) throw e;
    console.warn("Hojas assistant failed:", e.message);
    throw new S.SheetError("The assistant could not answer right now. Try again in a moment.", "El asistente no ha podido responder ahora. Inténtalo de nuevo en un momento.", 502, "ai_failed");
  }
  return apply(sheet, out.json ?? {}, { lang, group, source: images.length ? "scan" : voice ? "voice" : "chat", photos: images.length, model: out.model });
}

/** Apply the model's plan to the sheet. Pure apart from the sheet itself; exported for tests. */
export function apply(sheet, j, { lang = "es", group = "", source = "chat", photos = 0, model = "" } = {}) {
  const en = lang === "en", actions = [], problems = [];
  const label = en ? "Assistant changes" : "Cambios del asistente";
  const opts = { group: group || `turn-${Date.now()}`, label, source };
  const say = (e) => problems.push(e instanceof S.SheetError ? (en ? e.message : e.es) : String(e?.message ?? e));

  // add: validate each row on its own, so one bad row does not lose the others
  const adds = [], photoIdx = [];
  for (const a of (Array.isArray(j.add) ? j.add : []).slice(0, 60)) {
    const vals = pick(sheet, a);
    if (!Object.keys(vals).length) continue;
    try { S.cleanRow(sheet, vals); adds.push(vals); photoIdx.push(Number.isInteger(a?.photo) && a.photo >= 0 && a.photo < photos ? a.photo : photos === 1 ? 0 : -1); }
    catch (e) { say(e); }
  }
  let added = [];
  if (adds.length) {
    added = S.addRows(sheet, adds, opts);
    actions.push({ kind: "added", ids: added.map((r) => r.id), ns: added.map((r) => r.n), cents: sumMain(sheet, added) });
  }
  const photoOf = Object.fromEntries(added.map((r, i) => [r.id, photoIdx[i]]).filter(([, p]) => p >= 0));

  for (const u of (Array.isArray(j.update) ? j.update : []).slice(0, 30)) {
    const row = S.findRowByN(sheet, u?.n);
    if (!row) { say(en ? `Row ${u?.n} does not exist.` : `La fila ${u?.n} no existe.`); continue; }
    const vals = pick(sheet, u?.set);
    if (!Object.keys(vals).length) continue;
    try { S.updateRow(sheet, row, vals, opts); actions.push({ kind: "updated", ids: [row.id], ns: [row.n], cents: sumMain(sheet, [row]) }); }
    catch (e) { say(e); }
  }

  const del = (Array.isArray(j.delete) ? j.delete : []).slice(0, 30).map((n) => S.findRowByN(sheet, n)).filter(Boolean);
  if (del.length) {
    const gone = S.removeRows(sheet, del, opts);
    actions.push({ kind: "deleted", ids: gone.map((r) => r.id), ns: gone.map((r) => r.n), cents: sumMain(sheet, gone) });
  }

  const answer = j.ask && typeof j.ask === "object" ? computeAsk(sheet, j.ask, lang).text : "";
  let reply = str(j.reply, 1200);
  if (!reply && !answer) reply = actions.length ? (en ? "Done." : "Hecho.") : (en ? "I did not catch that. Could you say it again?" : "No lo he entendido. ¿Me lo repites?");
  const trouble = problems.length ? (en ? "I could not save: " : "No he podido guardar: ") + problems.slice(0, 3).join(" ") : "";
  return { text: [reply, answer, trouble].filter(Boolean).join("\n"), actions, added, photoOf, model };
}

const sumMain = (sheet, rows) => {
  const f = S.mainMoney(sheet);
  return f ? rows.reduce((n, r) => n + (Number(r.values[f.key]) || 0), 0) : null;
};
