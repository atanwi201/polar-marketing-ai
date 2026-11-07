// Moves the old expense tracker into Hojas. Every business with expenses (or with the tracker switched
// on) gets a "Gastos" sheet holding the same data: date, store, location, category, items, tax, total,
// notes and the receipt photo (the file is shared, not copied).
// Non-destructive: the old records stay in db.expenses, each marked with `movedTo` (the new row) and the
// config with `migratedTo` (the sheet). It runs at every boot and only moves what is not moved yet, so
// an expense saved by an old open page after the switch still arrives, and a rollback keeps the old data.
import { db, now, id } from "./store.mjs";
import * as S from "./sheets.mjs";
import { edb, CATEGORIES } from "./expenses.mjs";

const OPTION_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const optionFor = (loc) => (OPTION_ID.test(loc.id ?? "") ? loc.id : S.keyFrom(loc.name || "local"));

export function migrateExpenses() {
  S.ensureBuiltins();
  const e = edb(), tpl = S.findTemplate("tpl-gastos");
  const report = { sheets: 0, rows: 0 };
  if (!tpl) return report;
  for (const cfg of e.configs) {
    const client = db.clients.find((c) => c.id === cfg.clientId);
    if (!client) continue;
    const pending = e.items.filter((x) => x.clientId === cfg.clientId && !x.movedTo);
    let sheet = cfg.migratedTo ? S.findSheet(cfg.migratedTo) : null;
    if (!sheet) {
      if (cfg.migratedTo) continue;  // the owner removed the migrated sheet on purpose: do not bring it back
      if (!pending.length && !cfg.enabled) continue;
      sheet = S.createSheet(client, tpl, { enabled: cfg.enabled === true, currency: cfg.currency, migratedFrom: "expenses" });
      const local = sheet.fields.find((f) => f.key === "local");
      if (local && Array.isArray(cfg.locations) && cfg.locations.length) {
        local.options = cfg.locations.map((l) => ({ id: optionFor(l), label: { es: l.name || "Local", en: l.name || "Location" } }));
      }
      cfg.migratedTo = sheet.id;
      cfg.migratedAt = now();
      report.sheets++;
    }
    if (!pending.length) continue;
    const local = sheet.fields.find((f) => f.key === "local");
    const locId = (lid) => {
      const loc = (cfg.locations ?? []).find((l) => l.id === lid);
      const oid = loc ? optionFor(loc) : null;
      return oid && local?.options.some((o) => o.id === oid) ? oid : local?.options[0]?.id ?? null;
    };
    for (const x of [...pending].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.createdAt).localeCompare(String(b.createdAt)))) {
      const row = {
        id: "r" + id(), sheetId: sheet.id, clientId: sheet.clientId, n: sheet.nextN++,
        values: {
          fecha: x.date ?? null,
          comercio: x.store || null,
          local: locId(x.locationId),
          categoria: CATEGORIES.includes(x.category) ? x.category : "other",
          articulos: Array.isArray(x.items) ? x.items.map((i) => ({ name: String(i.name ?? ""), qty: Number(i.qty) || 1, priceCents: Math.round(Number(i.priceCents) || 0) })) : [],
          impuesto: { rate: S.TAX_RATES.includes(x.taxRate) ? x.taxRate : 0.07, cents: Number.isFinite(x.taxCents) ? x.taxCents : null, included: x.taxIncluded === true },
          total: Number.isFinite(x.totalCents) ? x.totalCents : 0,
          notas: x.notes || null,
        },
        source: "migration", by: "business",
        createdAt: x.createdAt ?? now(), updatedAt: x.updatedAt ?? now(), legacyId: x.id,
      };
      if (S.photoName(x.photoFile)) row.photoFile = x.photoFile;
      S.sdb().rows.push(row);
      x.movedTo = row.id;
      report.rows++;
    }
    sheet.updatedAt = now();
  }
  return report;
}
