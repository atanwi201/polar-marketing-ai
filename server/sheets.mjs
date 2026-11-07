// Hojas (smart sheets): spreadsheets with the columns each business needs, kept up to date by an AI
// bookkeeper. The owner designs a product (a template: fields, types, units), adds it to a business and
// turns it on; the business works in its portal by chat, voice, receipt photos or by hand.
// Hojas replaces the old expense tracker: its data is copied into a "Gastos" sheet (sheets-migrate.mjs)
// and the original records are left untouched.
// Data lives in db.sheets (see docs/data-model.md). Routes: sheets-routes.mjs. AI: sheets-ai.mjs.
import { join } from "node:path";
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { db, id, now } from "./store.mjs";
import { toCents, itemsTotal, taxOf, totalOf, validDate, RECEIPT_DIR } from "./expenses.mjs";

/** An error the business can read. Messages are English; `es` is the Spanish one (routes pick by x-lang). */
export class SheetError extends Error {
  constructor(message, es = "", status = 400, code = "") {
    super(message);
    this.es = es || message;
    this.status = status;
    if (code) this.code = code;
  }
}

export const TYPES = ["text", "number", "quantity", "money", "date", "select", "check", "items", "tax", "total"];
export const UNITS = ["kg", "g", "l", "ml", "ud", "caja", "docena", "m", "h"];
export const TAX_RATES = [0.07, 0.21, 0]; // IGIC (Canarias), IVA, none
export const CURRENCIES = ["EUR", "USD", "GBP"];
const KEY = /^[a-z][a-z0-9_]{0,31}$/;
const OPTION_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_FIELDS = 30, MAX_OPTIONS = 60, MAX_ROWS_PER_SHEET = 20000, MAX_CHAT = 200, MAX_HISTORY = 40;

export const validMonth = (m) => typeof m === "string" && MONTH.test(m);
export const today = () => new Date().toISOString().slice(0, 10);
const str = (v, n = 200) => (typeof v === "string" ? v.trim().slice(0, n) : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** A label in both languages. A plain string fills both. */
export function bilingual(v, n = 80) {
  if (typeof v === "string" || typeof v === "number") { const s = str(String(v), n); return { es: s, en: s }; }
  const es = str(v?.es, n), en = str(v?.en, n);
  return { es: es || en, en: en || es };
}

/** A stable column key from a label: "Coste total" -> "coste_total". */
export function keyFrom(label) {
  let k = fold(label).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  if (!/^[a-z]/.test(k)) k = ("f_" + k).slice(0, 32);
  return k.replace(/_+$/, "") || "campo";
}

export function sdb() {
  const s = (db.sheets ??= {});
  for (const k of ["templates", "sheets", "rows", "chat", "history"]) s[k] ??= [];
  return s;
}

// ---------- fields ----------

function cleanOptions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(), out = [];
  for (const o of list.slice(0, MAX_OPTIONS)) {
    const label = bilingual(o?.label ?? o, 60);
    if (!label.es) continue;
    let oid = OPTION_ID.test(o?.id ?? "") ? o.id : keyFrom(label.es);
    while (seen.has(oid)) oid = `${oid.slice(0, 36)}_${seen.size}`;
    seen.add(oid);
    out.push({ id: oid, label });
  }
  return out;
}

const clampInt = (v, lo, hi, dflt) => (Number.isInteger(Number(v)) && v !== "" && v !== null ? Math.min(hi, Math.max(lo, Number(v))) : dflt);

/** Validate one column definition. `taken` keeps keys unique inside a sheet. */
export function cleanField(f = {}, taken = new Set()) {
  const type = TYPES.includes(f.type) ? f.type : "text";
  const label = bilingual(f.label, 60);
  if (!label.es) throw new SheetError("Every column needs a name.", "Cada columna necesita un nombre.");
  let key = KEY.test(f.key ?? "") ? f.key : keyFrom(label.es);
  for (let i = 2; taken.has(key); i++) key = `${key.slice(0, 28)}_${i}`;
  taken.add(key);
  const out = { key, label, type, required: f.required === true };
  const hint = bilingual(f.hint ?? "", 240);
  if (hint.es) out.hint = hint;
  if (type === "number" || type === "quantity") out.decimals = clampInt(f.decimals, 0, 4, type === "quantity" ? 3 : 2);
  if (type === "quantity") out.unit = str(f.unit, 12) || "kg";
  if (type === "select") {
    out.options = cleanOptions(f.options);
    if (!out.options.length) throw new SheetError(`Add at least one option to "${label.en}".`, `Añade al menos una opción a "${label.es}".`);
  }
  if (type === "date") out.month = f.month === true;
  if (["number", "quantity", "money", "total"].includes(type)) out.sum = f.sum !== false;
  return out;
}

/** Validate a whole set of columns: 1 to 30, unique keys, one month date, at most one items/tax/total. */
export function cleanFields(list) {
  if (!Array.isArray(list) || !list.length) throw new SheetError("Add at least one column.", "Añade al menos una columna.");
  if (list.length > MAX_FIELDS) throw new SheetError(`Up to ${MAX_FIELDS} columns.`, `Hasta ${MAX_FIELDS} columnas.`);
  const taken = new Set();
  const out = list.map((f) => cleanField(f, taken));
  for (const t of ["items", "tax", "total"]) {
    if (out.filter((f) => f.type === t).length > 1) throw new SheetError(`Only one "${t}" column per sheet.`, `Solo una columna de tipo "${t}" por hoja.`);
  }
  // Exactly one date splits the sheet into months: the one marked, else the first date.
  const dates = out.filter((f) => f.type === "date");
  const pick = dates.find((f) => f.month) ?? dates[0];
  for (const f of dates) f.month = f === pick;
  return out;
}

export const monthField = (sheet) => sheet.fields.find((f) => f.type === "date" && f.month) ?? sheet.fields.find((f) => f.type === "date");
/** The money column that represents "how much": the total, else the first money column. */
export const mainMoney = (sheet) => sheet.fields.find((f) => f.type === "total") ?? sheet.fields.find((f) => f.type === "money");

// ---------- values ----------

/** A number from 12.5, "12,5", "1.234,56", "12 kg"; null when empty; NaN when not a number. */
export function parseNumber(v, decimals = 2) {
  if (v === null || v === undefined || v === "") return null;
  let n;
  if (typeof v === "number") n = v;
  else {
    let s = String(v).replace(/[^\d.,-]/g, "");
    if (!/\d/.test(s)) return NaN;
    const comma = s.lastIndexOf(","), dot = s.lastIndexOf(".");
    if (comma > dot) s = s.replace(/\./g, "").replace(",", ".");
    else s = s.replace(/,/g, "");
    n = Number(s);
  }
  if (!Number.isFinite(n) || Math.abs(n) >= 1e9) return NaN;
  const k = 10 ** decimals;
  return Math.round(n * k) / k;
}

/** A date from "2026-11-07", "7/11/2026", "07-11-26"; null when empty; "" when not a date. */
export function parseDate(v) {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim();
  if (validDate(s.slice(0, 10))) return s.slice(0, 10);
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    if (validDate(d)) return d;
  }
  return "";
}

const TRUE = new Set(["true", "1", "si", "sí", "yes", "y", "x", "ok", "s"]);

function cleanItems(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 200).map((it) => ({
    name: str(it?.name, 120),
    qty: Math.min(99999, Math.max(0, parseNumber(it?.qty, 3) || 1)),
    priceCents: it?.priceCents !== undefined && it?.price === undefined ? Math.round(Number(it.priceCents) || 0) : toCents(it?.price) ?? 0,
  })).filter((it) => it.name);
}

const bad = (f, en, es) => new SheetError(`"${f.label.en}": ${en}`, `"${f.label.es}": ${es}`, 400, "invalid");

/** Clean one value for one column. Empty values become null (or [] for items). */
export function cleanValue(f, v) {
  switch (f.type) {
    case "text": return str(typeof v === "number" ? String(v) : v, 500) || null;
    case "number":
    case "quantity": {
      const n = parseNumber(v, f.decimals ?? 2);
      if (Number.isNaN(n)) throw bad(f, "write a number.", "escribe un número.");
      return n;
    }
    case "money":
    case "total": {
      if (v === null || v === undefined || v === "") return null;
      const c = toCents(v);
      if (c === null) throw bad(f, "write an amount.", "escribe un importe.");
      return c;
    }
    case "date": {
      const d = parseDate(v);
      if (d === "") throw bad(f, "write a date (YYYY-MM-DD).", "escribe una fecha (AAAA-MM-DD).");
      return d;
    }
    case "select": {
      if (v === null || v === undefined || v === "") return null;
      const want = fold(v);
      const hit = f.options.find((o) => fold(o.id) === want || fold(o.label.es) === want || fold(o.label.en) === want)
        ?? f.options.find((o) => fold(o.label.es).startsWith(want) || fold(o.label.en).startsWith(want));
      if (!hit) throw bad(f, `choose one of: ${f.options.map((o) => o.label.en).join(", ")}.`, `elige una de: ${f.options.map((o) => o.label.es).join(", ")}.`);
      return hit.id;
    }
    case "check": return typeof v === "boolean" ? v : TRUE.has(fold(v));
    case "items": return cleanItems(v);
    case "tax": {
      if (v === null || v === undefined || v === "") return null;
      const o = typeof v === "object" ? v : { amount: v };
      const rate = TAX_RATES.includes(Number(o.rate)) ? Number(o.rate) : 0.07;
      const cents = o.cents !== undefined && o.cents !== null ? Math.round(Number(o.cents)) : toCents(o.amount);
      return { rate, cents: Number.isFinite(cents) ? cents : null, included: o.included === true };
    }
    default: return null;
  }
}

const empty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);

/**
 * Build the stored values of a row from an input object (column key -> value), on top of `prev`.
 * The total is never typed when there are line items: it is the items plus the tax (as on a receipt).
 */
export function cleanRow(sheet, input = {}, prev = {}) {
  const values = { ...prev };
  const touched = new Set();
  for (const f of sheet.fields) {
    if (!(f.key in input)) continue;
    values[f.key] = cleanValue(f, input[f.key]);
    touched.add(f.type);
  }
  const itemsF = sheet.fields.find((f) => f.type === "items");
  const taxF = sheet.fields.find((f) => f.type === "tax");
  const totalF = sheet.fields.find((f) => f.type === "total");
  const items = itemsF ? values[itemsF.key] ?? [] : [];
  if (taxF && (touched.has("items") || touched.has("tax") || !(taxF.key in prev))) {
    const t = values[taxF.key] ?? { rate: 0.07, cents: null, included: false };
    const fixed = touched.has("tax") ? t.cents : null;   // a typed tax (printed on a receipt) is kept as typed
    values[taxF.key] = { rate: t.rate, included: t.included === true, cents: taxOf(items, { taxCents: fixed, taxRate: t.rate, taxIncluded: t.included === true }) };
  }
  if (totalF && items.length && (touched.has("items") || touched.has("tax"))) {
    values[totalF.key] = totalOf(items, taxF ? values[taxF.key]?.cents ?? 0 : 0);
  }
  const mf = monthField(sheet);
  if (mf && empty(values[mf.key])) values[mf.key] = today();
  for (const f of sheet.fields) {
    if (f.required && empty(values[f.key])) throw new SheetError(`Fill in "${f.label.en}".`, `Rellena "${f.label.es}".`, 400, "missing");
  }
  if (totalF && (values[totalF.key] === null || values[totalF.key] === undefined)) {
    throw new SheetError(`Enter the ${totalF.label.en.toLowerCase()}.`, `Escribe el ${totalF.label.es.toLowerCase()}.`, 400, "missing");
  }
  return values;
}

// ---------- templates (products the owner sells) ----------

const CATEGORY_OPTIONS = [
  ["food", "Comida", "Food"], ["supplies", "Suministros", "Supplies"], ["utilities", "Suministros básicos", "Utilities"],
  ["rent", "Alquiler", "Rent"], ["transport", "Transporte", "Transport"], ["marketing", "Marketing", "Marketing"],
  ["equipment", "Equipamiento", "Equipment"], ["services", "Servicios", "Services"], ["other", "Otros", "Other"],
].map(([oid, es, en]) => ({ id: oid, label: { es, en } }));

/** Products that ship with Polar. The owner can edit them, duplicate them or make new ones. */
export const BUILTINS = [
  {
    id: "tpl-stock-kg", builtin: "stock-kg", icon: "scale",
    name: { es: "Entradas de género (kg)", en: "Stock in by weight (kg)" },
    description: { es: "Qué producto entra, cuándo, cuántos kilos y cuánto costó. Hecho para fruterías y tiendas que compran a granel.", en: "Which product comes in, when, how many kilos and what it cost. Made for greengrocers and shops that buy loose produce." },
    instructions: { es: "Cada fila es una entrada de mercancía: un producto, su fecha de entrada, los kilos y el coste total de esa entrada. Con un albarán o ticket, añade una fila por cada producto.", en: "Each row is one delivery of one product: its entry date, the kilos and the total cost of that delivery. From a delivery note or receipt, add one row per product." },
    fields: [
      { key: "producto", label: { es: "Producto", en: "Product" }, type: "text", required: true, hint: { es: "Nombre del producto, p. ej. Plátano de Canarias", en: "Product name, e.g. Canary banana" } },
      { key: "fecha_entrada", label: { es: "Fecha de entrada", en: "Entry date" }, type: "date", month: true },
      { key: "cantidad", label: { es: "Cantidad", en: "Quantity" }, type: "quantity", unit: "kg", decimals: 3, required: true, hint: { es: "Kilos comprados", en: "Kilos bought" } },
      { key: "coste_total", label: { es: "Coste total", en: "Total cost" }, type: "money", required: true, hint: { es: "Lo que costó esa entrada, impuestos incluidos", en: "What that delivery cost, tax included" } },
    ],
  },
  {
    id: "tpl-gastos", builtin: "gastos", icon: "receipt",
    name: { es: "Gastos con tickets", en: "Expenses with receipts" },
    description: { es: "Cada gasto del negocio con su ticket: comercio, local, categoría, artículos, IGIC/IVA y total.", en: "Every business expense with its receipt: store, location, category, items, IGIC/VAT and total." },
    instructions: { es: "Cada fila es un gasto (un ticket o una factura). De una foto de ticket, añade una sola fila con todos sus artículos, el impuesto impreso y el total pagado.", en: "Each row is one expense (a receipt or an invoice). From a receipt photo, add a single row with all its items, the printed tax and the total paid." },
    fields: [
      { key: "fecha", label: { es: "Fecha", en: "Date" }, type: "date", month: true },
      { key: "comercio", label: { es: "Comercio", en: "Store" }, type: "text" },
      { key: "local", label: { es: "Local", en: "Location" }, type: "select", options: [{ id: "main", label: { es: "Principal", en: "Main" } }] },
      { key: "categoria", label: { es: "Categoría", en: "Category" }, type: "select", options: CATEGORY_OPTIONS },
      { key: "articulos", label: { es: "Artículos", en: "Items" }, type: "items" },
      { key: "impuesto", label: { es: "Impuesto (IGIC/IVA)", en: "Tax (IGIC/VAT)" }, type: "tax" },
      { key: "total", label: { es: "Total", en: "Total" }, type: "total" },
      { key: "notas", label: { es: "Notas", en: "Notes" }, type: "text" },
    ],
  },
];

export const ICONS = ["table", "scale", "receipt", "package", "shopping-cart", "truck", "wallet", "clipboard-list", "apple", "wrench", "users", "calendar"];

export function cleanTemplate(b = {}, prev = {}) {
  const name = bilingual(b.name ?? prev.name, 80);
  if (!name.es) throw new SheetError("Give the product a name.", "Ponle un nombre al producto.");
  return {
    name,
    description: bilingual(b.description ?? prev.description ?? "", 400),
    instructions: bilingual(b.instructions ?? prev.instructions ?? "", 1500),
    icon: ICONS.includes(b.icon) ? b.icon : prev.icon ?? "table",
    fields: cleanFields(b.fields ?? prev.fields),
  };
}

/** Make sure the built-in products exist (they can be edited, never silently replaced). */
export function ensureBuiltins() {
  const s = sdb();
  for (const t of BUILTINS) {
    if (s.templates.some((x) => x.id === t.id)) continue;
    s.templates.push({ id: t.id, builtin: t.builtin, ...cleanTemplate(t), createdAt: now(), updatedAt: now() });
  }
}

export const findTemplate = (tid) => sdb().templates.find((t) => t.id === tid);
export function addTemplate(b) {
  const t = { id: "tpl-" + id(), ...cleanTemplate(b), createdAt: now(), updatedAt: now() };
  sdb().templates.push(t);
  return t;
}
export function editTemplate(t, b) {
  Object.assign(t, cleanTemplate(b, t), { updatedAt: now() });
  return t;
}
export function removeTemplate(t) {
  if (sdb().sheets.some((s) => s.templateId === t.id)) throw new SheetError("This product is in use. Remove it from those businesses first.", "Este producto está en uso. Quítalo antes de esos negocios.", 409);
  const a = sdb().templates;
  a.splice(a.indexOf(t), 1);
}
export const templateView = (t) => ({
  id: t.id, builtin: t.builtin ?? null, name: t.name, description: t.description, instructions: t.instructions, icon: t.icon, fields: t.fields,
  uses: sdb().sheets.filter((s) => s.templateId === t.id).length, createdAt: t.createdAt, updatedAt: t.updatedAt,
});

// ---------- sheets (one product in one business) ----------

export const AI_DEFAULT = { provider: "auto", model: "" };

export function createSheet(client, template, extra = {}) {
  const s = {
    id: "sh-" + id(), clientId: client.id, templateId: template.id,
    name: bilingual(extra.name ?? template.name, 80), icon: template.icon ?? "table",
    fields: structuredClone(template.fields), instructions: structuredClone(template.instructions ?? { es: "", en: "" }),
    enabled: extra.enabled === true, currency: CURRENCIES.includes(extra.currency) ? extra.currency : "EUR",
    ai: { ...AI_DEFAULT }, voice: { natural: true }, nextN: 1, createdAt: now(), updatedAt: now(),
    ...(extra.migratedFrom ? { migratedFrom: extra.migratedFrom } : {}),
  };
  sdb().sheets.push(s);
  return s;
}

export const findSheet = (sid) => sdb().sheets.find((s) => s.id === sid);
export const sheetsOf = (clientId) => sdb().sheets.filter((s) => s.clientId === clientId);

/** Owner-only settings: on/off, name, columns, currency, instructions and which AI the business uses. */
export function updateSheet(sheet, b = {}) {
  if ("enabled" in b) sheet.enabled = b.enabled === true;
  if ("name" in b) { const n = bilingual(b.name, 80); if (n.es) sheet.name = n; }
  if ("icon" in b && ICONS.includes(b.icon)) sheet.icon = b.icon;
  if ("currency" in b && CURRENCIES.includes(b.currency)) sheet.currency = b.currency;
  if ("instructions" in b) sheet.instructions = bilingual(b.instructions, 1500);
  if ("fields" in b) {
    // Keys of existing columns are kept, so the rows keep their values; a removed column's values stay
    // stored (hidden) and come back if the column is added again with the same key.
    sheet.fields = cleanFields(b.fields);
  }
  if ("ai" in b && b.ai && typeof b.ai === "object") {
    sheet.ai = { provider: str(b.ai.provider, 40) || "auto", model: str(b.ai.model, 120) };
  }
  if ("voice" in b && b.voice && typeof b.voice === "object") sheet.voice = { natural: b.voice.natural !== false };
  sheet.updatedAt = now();
  return sheet;
}

/** Photo files of a sheet's rows, including rows that were deleted but can still be undone. */
function photosOf(sheetIds) {
  const s = sdb(), out = new Set();
  for (const r of s.rows) if (sheetIds.has(r.sheetId) && r.photoFile) out.add(r.photoFile);
  for (const h of s.history) {
    if (!sheetIds.has(h.sheetId)) continue;
    for (const op of h.ops) for (const r of op.rows ?? []) if (r.photoFile) out.add(r.photoFile);
  }
  return [...out];
}

export function removeSheet(sheet) {
  const s = sdb();
  const photos = photosOf(new Set([sheet.id]));
  s.rows = s.rows.filter((r) => r.sheetId !== sheet.id);
  s.chat = s.chat.filter((m) => m.sheetId !== sheet.id);
  s.history = s.history.filter((h) => h.sheetId !== sheet.id);
  s.sheets.splice(s.sheets.indexOf(sheet), 1);
  return photos;
}

export const sheetView = (sh, { owner = false } = {}) => ({
  id: sh.id, clientId: sh.clientId, templateId: sh.templateId, name: sh.name, icon: sh.icon, fields: sh.fields,
  enabled: sh.enabled, currency: sh.currency, voice: sh.voice ?? { natural: true },
  count: sdb().rows.filter((r) => r.sheetId === sh.id).length,
  ...(owner ? { ai: sh.ai ?? AI_DEFAULT, instructions: sh.instructions, migratedFrom: sh.migratedFrom ?? null, createdAt: sh.createdAt, updatedAt: sh.updatedAt } : {}),
});

// ---------- rows ----------

export const rowsOf = (sheet) => sdb().rows.filter((r) => r.sheetId === sheet.id);
export const findRow = (sheet, rid) => sdb().rows.find((r) => r.id === rid && r.sheetId === sheet.id);
export const findRowByN = (sheet, n) => sdb().rows.find((r) => r.sheetId === sheet.id && r.n === Number(n));

/** Record how to undo a change. Changes in one chat turn (same group) undo together. */
function record(sheet, { group = null, label = "Edit" } = {}, op) {
  const s = sdb();
  const last = [...s.history].reverse().find((h) => h.sheetId === sheet.id);
  if (group && last?.group === group) { last.ops.push(op); return; }
  s.history.push({ sheetId: sheet.id, group, label, at: now(), ops: [op] });
  const mine = s.history.filter((h) => h.sheetId === sheet.id);
  if (mine.length > MAX_HISTORY) s.history.splice(s.history.indexOf(mine[0]), 1);
}

export function addRows(sheet, inputs, opts = {}) {
  if (rowsOf(sheet).length + inputs.length > MAX_ROWS_PER_SHEET) throw new SheetError("This sheet is full.", "Esta hoja está llena.", 409);
  const values = inputs.map((b) => cleanRow(sheet, b));   // validate all before adding any
  const t = now();
  const rows = values.map((v) => ({
    id: "r" + id(), sheetId: sheet.id, clientId: sheet.clientId, n: sheet.nextN++, values: v,
    source: ["chat", "scan", "import", "migration", "voice"].includes(opts.source) ? opts.source : "manual",
    by: opts.by === "owner" ? "owner" : "business", createdAt: t, updatedAt: t,
  }));
  sdb().rows.push(...rows);
  record(sheet, opts, { type: "remove", ids: rows.map((r) => r.id) });
  return rows;
}

export function updateRow(sheet, row, input, opts = {}) {
  const before = structuredClone(row);
  const values = cleanRow(sheet, input, row.values);
  if (JSON.stringify(values) === JSON.stringify(row.values)) return row;
  record(sheet, opts, { type: "restore", rows: [before] });
  Object.assign(row, { values, updatedAt: now() });
  return row;
}

/** Remove rows; returns them (photos are kept until the undo history forgets them). */
export function removeRows(sheet, rows, opts = {}) {
  if (!rows.length) return [];
  const s = sdb(), ids = new Set(rows.map((r) => r.id));
  record(sheet, opts, { type: "restore", rows: structuredClone(rows) });
  s.rows = s.rows.filter((r) => !ids.has(r.id));
  return rows;
}

export function lastUndo(sheet) {
  const h = [...sdb().history].reverse().find((x) => x.sheetId === sheet.id);
  return h ? { label: h.label, at: h.at } : null;
}

export function undo(sheet) {
  const s = sdb();
  const h = [...s.history].reverse().find((x) => x.sheetId === sheet.id);
  if (!h) return null;
  for (const op of [...h.ops].reverse()) {
    if (op.type === "remove") { const ids = new Set(op.ids); s.rows = s.rows.filter((r) => !ids.has(r.id)); }
    if (op.type === "restore") {
      for (const old of op.rows) {
        const i = s.rows.findIndex((r) => r.id === old.id);
        if (i >= 0) s.rows[i] = old; else s.rows.push(old);
      }
    }
  }
  s.history.splice(s.history.indexOf(h), 1);
  return h.label;
}

export const rowMonth = (sheet, r) => {
  const f = monthField(sheet), d = f ? r.values[f.key] : null;
  return typeof d === "string" && d ? d.slice(0, 7) : r.createdAt.slice(0, 7);
};

/** Rows of a sheet, newest first (by the month date, then by row number), optionally one month. */
export function listRows(sheet, { month = "" } = {}) {
  const f = monthField(sheet);
  return rowsOf(sheet)
    .filter((r) => !month || rowMonth(sheet, r) === month)
    .sort((a, b) => String(f ? b.values[f.key] ?? "" : "").localeCompare(String(f ? a.values[f.key] ?? "" : "")) || b.n - a.n);
}

/** Months (YYYY-MM, newest first) with rows, plus the current month. */
export function months(sheet) {
  const set = new Set([today().slice(0, 7)]);
  for (const r of rowsOf(sheet)) set.add(rowMonth(sheet, r));
  return [...set].sort().reverse();
}

/** Totals: every summable column, and the main amount split by each list column. */
export function summarize(sheet, rows) {
  const sums = {};
  for (const f of sheet.fields) {
    if (!f.sum) continue;
    let t = 0;
    for (const r of rows) t += Number(r.values[f.key]) || 0;
    sums[f.key] = f.type === "money" || f.type === "total" ? Math.round(t) : Math.round(t * 1000) / 1000;
  }
  const main = mainMoney(sheet), by = {};
  if (main) {
    for (const f of sheet.fields.filter((x) => x.type === "select")) {
      const m = new Map();
      for (const r of rows) { const k = r.values[f.key] ?? ""; m.set(k, (m.get(k) ?? 0) + (Number(r.values[main.key]) || 0)); }
      by[f.key] = [...m.entries()].map(([k, cents]) => ({ id: k, cents })).sort((a, b) => b.cents - a.cents);
    }
  }
  return { count: rows.length, sums, by, main: main?.key ?? null };
}

export const rowView = (r) => ({ id: r.id, n: r.n, values: r.values, hasPhoto: !!photoName(r.photoFile), source: r.source, by: r.by, createdAt: r.createdAt, updatedAt: r.updatedAt });

/** A value as plain text, for prompts, CSV and the chat. */
export function display(f, v, lang = "es", currency = "EUR") {
  if (v === null || v === undefined || v === "") return "";
  const money = (c) => `${(c / 100).toFixed(2)} ${currency}`;
  switch (f.type) {
    case "money": case "total": return money(v);
    case "quantity": return `${v} ${f.unit ?? ""}`.trim();
    case "select": return f.options.find((o) => o.id === v)?.label[lang] ?? String(v);
    case "check": return v ? (lang === "en" ? "yes" : "sí") : (lang === "en" ? "no" : "no");
    case "items": return v.map((i) => `${i.qty !== 1 ? i.qty + "× " : ""}${i.name} ${(i.priceCents / 100).toFixed(2)}`).join("; ");
    case "tax": return v.cents === null ? "" : `${money(v.cents)}${v.rate ? ` (${Math.round(v.rate * 100)}%)` : ""}`;
    default: return String(v);
  }
}

// ---------- chat log ----------

export const chatOf = (sheet, limit = 80) => sdb().chat.filter((m) => m.sheetId === sheet.id).slice(-limit);
export function addChat(sheet, m) {
  const s = sdb();
  const msg = {
    id: "m" + id(), sheetId: sheet.id, clientId: sheet.clientId, role: m.role === "assistant" ? "assistant" : "user",
    text: str(m.text, 4000), photos: Math.min(6, Number(m.photos) || 0), actions: Array.isArray(m.actions) ? m.actions.slice(0, 20) : [],
    voice: m.voice === true, error: m.error === true, at: now(),
  };
  s.chat.push(msg);
  const mine = s.chat.filter((x) => x.sheetId === sheet.id);
  if (mine.length > MAX_CHAT) { const drop = new Set(mine.slice(0, mine.length - MAX_CHAT)); s.chat = s.chat.filter((x) => !drop.has(x)); }
  return msg;
}
export function clearChat(sheet) { const s = sdb(); s.chat = s.chat.filter((m) => m.sheetId !== sheet.id); }

// ---------- receipt photos (private: data/receipts, served only through the sheets API) ----------

const PHOTO_NAME = /^(exp|row)-[a-z0-9]{4,40}\.(jpg|jpeg|png|webp)$/;
export const PHOTO_URL = /^data:image\/(jpeg|png|webp|heic|heif);base64,[A-Za-z0-9+/=]+$/;
export const photoName = (f) => (typeof f === "string" && PHOTO_NAME.test(f) ? f : "");

export async function savePhoto(dataUrl, rowId) {
  if (!PHOTO_URL.test(dataUrl ?? "")) throw new SheetError("Send a JPEG, PNG or WebP photo.", "Envía una foto JPEG, PNG o WebP.");
  if (dataUrl.length > 12e6) throw new SheetError("That photo is too large. Try a smaller one.", "Esa foto es demasiado grande. Prueba con una más pequeña.", 413);
  const m = /^data:image\/(jpeg|png|webp|heic|heif);base64,(.+)$/.exec(dataUrl);
  const buf = Buffer.from(m[2], "base64");
  let out = buf, ext = m[1] === "png" ? "png" : m[1] === "webp" ? "webp" : "jpg";
  try {
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const img = await loadImage(buf);
    const k = Math.min(1, 1400 / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
    const cv = createCanvas(w, h), g = cv.getContext("2d");
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, w, h);
    g.drawImage(img, 0, 0, w, h);
    out = cv.toBuffer("image/jpeg", 82);
    ext = "jpg";
  } catch { /* no canvas or not decodable: keep the original bytes */ }
  await mkdir(RECEIPT_DIR, { recursive: true, mode: 0o700 });
  const file = `row-${String(rowId ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 40) || id()}.${ext}`;
  await writeFile(join(RECEIPT_DIR, file), out);
  return file;
}
export async function readPhoto(file) {
  if (!photoName(file)) return null;
  try { return await readFile(join(RECEIPT_DIR, file)); } catch { return null; }
}
export async function removePhoto(file) {
  if (!photoName(file)) return;
  // A migrated row shares its photo with the old expense record: keep the file while either uses it.
  if (db.expenses?.items?.some((x) => x.photoFile === file) || sdb().rows.some((r) => r.photoFile === file)) return;
  await unlink(join(RECEIPT_DIR, file)).catch(() => {});
}

// ---------- erasure (retention.mjs) ----------

export async function removeClientData(clientId) {
  const s = sdb();
  const ids = new Set(s.sheets.filter((x) => x.clientId === clientId).map((x) => x.id));
  const photos = photosOf(ids);
  const count = s.rows.filter((r) => r.clientId === clientId).length;
  s.rows = s.rows.filter((r) => r.clientId !== clientId);
  s.chat = s.chat.filter((m) => m.clientId !== clientId);
  s.history = s.history.filter((h) => !ids.has(h.sheetId));
  s.sheets = s.sheets.filter((x) => x.clientId !== clientId);
  for (const f of photos) await removePhoto(f);
  return count;
}
