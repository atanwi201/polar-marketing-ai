// Hojas: columns, values, rows, undo, totals, the expense migration, files in/out and the bookkeeper's plan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "sheets-unit-"));
for (const k of ["OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY", "SILICONFLOW_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY", "OPENAI_API_KEY", "PUTER_AUTH_TOKEN", "TOKENHARBOR_API_KEY"]) process.env[k] = "";
process.env.GROQ_API_KEY = "test-groq";
process.env.AI_PROVIDERS = "groq";

const { db } = await import("./store.mjs");
const S = await import("./sheets.mjs");
const IO = await import("./sheets-io.mjs");
const AI = await import("./sheets-ai.mjs");
const { migrateExpenses } = await import("./sheets-migrate.mjs");
const { edb } = await import("./expenses.mjs");
const { complete, runWithProvider } = await import("./openrouter.mjs");

db.clients.push({ id: "c1", name: "Frutería La Gomera", token: "t1" }, { id: "c2", name: "Bar Dos", token: "t2" });
S.ensureBuiltins();
const stock = () => S.createSheet(db.clients[0], S.findTemplate("tpl-stock-kg"), { enabled: true });

test("the Frutería product has exactly the four columns they asked for", () => {
  const t = S.findTemplate("tpl-stock-kg");
  assert.deepEqual(t.fields.map((f) => [f.key, f.label.es, f.type, f.unit ?? null]), [
    ["producto", "Producto", "text", null], ["fecha_entrada", "Fecha de entrada", "date", null],
    ["cantidad", "Cantidad", "quantity", "kg"], ["coste_total", "Coste total", "money", null],
  ]);
  assert.equal(S.monthField(t).key, "fecha_entrada");
});

test("columns: keys from names, unique, one month date, list needs options, one total", () => {
  const f = S.cleanFields([{ label: "Coste total", type: "money" }, { label: "Coste total", type: "money" }, { label: "Día", type: "date" }, { label: "Llegada", type: "date", month: true }]);
  assert.deepEqual(f.map((x) => x.key), ["coste_total", "coste_total_2", "dia", "llegada"]);
  assert.equal(f.find((x) => x.month).key, "llegada");
  assert.throws(() => S.cleanFields([{ label: "Tipo", type: "select", options: [] }]), /option/);
  assert.throws(() => S.cleanFields([{ label: "A", type: "total" }, { label: "B", type: "total" }]), /Only one/);
  assert.throws(() => S.cleanFields([]), /at least one/);
});

test("values: Spanish numbers, money, dates, lists by name in either language", () => {
  const q = { key: "q", label: { es: "Cantidad", en: "Quantity" }, type: "quantity", unit: "kg", decimals: 3 };
  assert.equal(S.cleanValue(q, "12,5 kg"), 12.5);
  assert.equal(S.cleanValue(q, "1.234,567"), 1234.567);
  assert.throws(() => S.cleanValue(q, "doce"), /number/);
  assert.equal(S.cleanValue({ key: "m", label: { es: "Coste", en: "Cost" }, type: "money" }, "1.234,56 €"), 123456);
  assert.equal(S.cleanValue({ key: "d", label: { es: "Fecha", en: "Date" }, type: "date" }, "7/11/2026"), "2026-11-07");
  assert.throws(() => S.cleanValue({ key: "d", label: { es: "Fecha", en: "Date" }, type: "date" }, "mañana"), /date/);
  const sel = S.cleanField({ label: "Categoría", type: "select", options: [{ label: { es: "Alquiler", en: "Rent" } }] });
  assert.equal(S.cleanValue(sel, "rent"), "alquiler");
  assert.equal(S.cleanValue(sel, "Alquiler"), "alquiler");
  assert.equal(S.cleanValue({ key: "c", label: { es: "Pagado", en: "Paid" }, type: "check" }, "sí"), true);
});

test("rows: required columns, today's date by default, numbering, edit, delete and undo per turn", () => {
  const sh = stock();
  assert.throws(() => S.addRows(sh, [{ producto: "Plátano", coste_total: 10 }]), (e) => e.es === 'Rellena "Cantidad".');
  const [a, b] = S.addRows(sh, [{ producto: "Plátano", cantidad: "12,5", coste_total: "18,40" }, { producto: "Papaya", cantidad: 3, coste_total: 7.5 }], { group: "g1", label: "turn" });
  assert.deepEqual([a.n, b.n], [1, 2]);
  assert.equal(a.values.fecha_entrada, S.today());
  assert.equal(a.values.coste_total, 1840);
  S.updateRow(sh, a, { coste_total: 19 }, { group: "g1" });
  assert.equal(a.values.coste_total, 1900);
  assert.equal(S.undo(sh), "turn");              // the whole turn goes: both rows and the edit
  assert.equal(S.rowsOf(sh).length, 0);
  const [c] = S.addRows(sh, [{ producto: "Mango", cantidad: 2, coste_total: 6 }], { label: "add" });
  S.removeRows(sh, [c], { label: "del" });
  assert.equal(S.rowsOf(sh).length, 0);
  S.undo(sh);
  assert.equal(S.rowsOf(sh)[0].values.producto, "Mango");
});

test("months and totals follow the entry date", () => {
  const sh = stock();
  S.addRows(sh, [
    { producto: "Plátano", fecha_entrada: "2026-10-03", cantidad: 10, coste_total: 15 },
    { producto: "Plátano", fecha_entrada: "2026-11-02", cantidad: 12.5, coste_total: 18.4 },
    { producto: "Aguacate", fecha_entrada: "2026-11-05", cantidad: 4, coste_total: 22 },
  ]);
  const nov = S.listRows(sh, { month: "2026-11" });
  assert.deepEqual(nov.map((r) => r.values.producto), ["Aguacate", "Plátano"]);
  assert.deepEqual(S.summarize(sh, nov).sums, { cantidad: 16.5, coste_total: 4040 });
  assert.ok(S.months(sh).includes("2026-10"));
});

test("receipt sheets: the total is items + tax; a printed tax is kept; no items means a typed total", () => {
  const sh = S.createSheet(db.clients[1], S.findTemplate("tpl-gastos"));
  const [r] = S.addRows(sh, [{ fecha: "2026-11-01", comercio: "Spar", articulos: [{ name: "Pan", qty: 2, price: 1 }, { name: "Leche", qty: 1, price: 1.5 }], impuesto: { rate: 0.07 } }]);
  assert.equal(r.values.impuesto.cents, 25);           // 7% of 3.50
  assert.equal(r.values.total, 375);
  S.updateRow(sh, r, { impuesto: { rate: 0.07, amount: 0.3 } });
  assert.equal(r.values.total, 380);                   // the printed tax wins
  assert.throws(() => S.addRows(sh, [{ fecha: "2026-11-01", comercio: "Casero" }]), /total/i);
  const [rent] = S.addRows(sh, [{ fecha: "2026-11-01", comercio: "Casero", total: "650" }]);
  assert.equal(rent.values.total, 65000);
});

test("migration moves every expense once, keeps the originals, and catches late ones", () => {
  const e = edb();
  e.configs.push({ clientId: "c2", enabled: true, currency: "EUR", locations: [{ id: "loc1", name: "Centro" }, { id: "loc2", name: "Playa" }] });
  e.items.push(
    { id: "x1", clientId: "c2", date: "2026-10-02", locationId: "loc2", store: "Makro", category: "supplies", items: [{ name: "Bolsas", qty: 2, priceCents: 620 }], totalCents: 1327, taxCents: 87, taxRate: 0.07, taxIncluded: false, notes: "", source: "scan", photoFile: "exp-x1abcd.jpg", createdAt: "2026-10-02T10:00:00Z", updatedAt: "2026-10-02T10:00:00Z" },
    { id: "x2", clientId: "c2", date: "2026-11-01", locationId: "loc1", store: "Casero", category: "rent", items: [], totalCents: 65000, taxCents: 0, taxRate: 0, notes: "Noviembre", source: "manual", createdAt: "2026-11-01T09:00:00Z", updatedAt: "2026-11-01T09:00:00Z" },
  );
  const first = migrateExpenses();
  assert.deepEqual(first, { sheets: 1, rows: 2 });
  const sh = S.findSheet(e.configs.at(-1).migratedTo);
  assert.equal(sh.enabled, true);
  assert.deepEqual(sh.fields.find((f) => f.key === "local").options.map((o) => o.label.es), ["Centro", "Playa"]);
  const [a, b] = S.listRows(sh).reverse();
  assert.deepEqual([a.n, a.values.local, a.values.categoria, a.values.total, a.values.impuesto.cents, a.photoFile, a.legacyId], [1, "loc2", "supplies", 1327, 87, "exp-x1abcd.jpg", "x1"]);
  assert.equal(b.values.notas, "Noviembre");
  assert.equal(e.items.length, 2, "originals stay");
  assert.ok(e.items.every((x) => x.movedTo));
  assert.deepEqual(migrateExpenses(), { sheets: 0, rows: 0 }, "second run moves nothing");
  e.items.push({ id: "x3", clientId: "c2", date: "2026-11-03", locationId: "loc1", store: "Spar", category: "food", items: [], totalCents: 900, taxCents: 0, taxRate: 0, notes: "", createdAt: "2026-11-03T09:00:00Z", updatedAt: "2026-11-03T09:00:00Z" });
  assert.deepEqual(migrateExpenses(), { sheets: 0, rows: 1 }, "a late expense still arrives");
  assert.equal(S.findRowByN(sh, 3).values.comercio, "Spar");
});

test("files: CSV, Excel and OpenDocument round trips, with a suggested mapping", () => {
  const sh = stock();
  S.addRows(sh, [{ producto: "Plátano; extra", fecha_entrada: "2026-11-02", cantidad: 12.5, coste_total: 18.4 }, { producto: "=SUM(A1)", fecha_entrada: "2026-11-03", cantidad: 1, coste_total: 2 }]);
  const rows = S.listRows(sh).reverse();
  const csv = IO.toCsv(sh, rows, "es");
  assert.match(csv, /^﻿#,Producto,Fecha de entrada,Cantidad \(kg\),Coste total \(EUR\)/);
  assert.match(csv, /"Plátano; extra",2026-11-02,12\.5,18\.40/);
  assert.match(csv, /'=SUM\(A1\)/, "formulas are neutralised");
  for (const [ext, buf] of [["xlsx", IO.toXlsx(sh, [{ title: "2026-11", rows }], "es")], ["ods", IO.toOds(sh, [{ title: "2026-11", rows }], "es")], ["csv", Buffer.from(csv)]]) {
    const parsed = IO.parseFile(`hoja.${ext}`, buf.toString("base64"));
    const map = IO.suggestMapping(sh, parsed.headers);
    assert.deepEqual(map, { producto: 1, fecha_entrada: 2, cantidad: 3, coste_total: 4 }, ext);
    const { inputs, skipped } = IO.buildRows(sh, parsed, map, "es");
    assert.equal(skipped.length, 0, ext);
    assert.equal(inputs.length, 2, ext);
    assert.equal(S.cleanRow(sh, inputs[0]).coste_total, 1840, ext);
    assert.equal(S.cleanRow(sh, inputs[0]).fecha_entrada, "2026-11-02", ext);
  }
  // a Spanish CSV with semicolons, decimal commas, an Excel date number and one bad line
  const es = IO.parseFile("x.csv", Buffer.from("Product;Kilos;Precio total;Día\nMango;2,5;7,20;46333\nPiña;;3;7/11/2026\n").toString("base64"));
  const { inputs, skipped } = IO.buildRows(sh, es, { producto: 0, cantidad: 1, coste_total: 2, fecha_entrada: 3 }, "es");
  assert.equal(inputs.length, 1);
  assert.equal(S.cleanRow(sh, inputs[0]).fecha_entrada, "2026-11-07");
  assert.deepEqual(skipped, [{ line: 3, error: 'Rellena "Cantidad".' }]);
});

test("files: a JSON backup goes back in exactly; a product file round-trips", () => {
  const sh = S.createSheet(db.clients[1], S.findTemplate("tpl-gastos"));
  S.addRows(sh, [{ fecha: "2026-11-01", comercio: "Spar", categoria: "Comida", articulos: [{ name: "Pan", qty: 2, price: 1 }], impuesto: { rate: 0.07 } }]);
  const back = IO.parseFile("b.json", Buffer.from(IO.toJson(sh, S.rowsOf(sh))).toString("base64"));
  const twin = S.createSheet(db.clients[1], S.findTemplate("tpl-gastos"));
  const { inputs } = IO.buildRows(twin, back, {}, "es");
  const [copy] = S.addRows(twin, inputs);
  assert.deepEqual(copy.values, S.rowsOf(sh)[0].values);
  const t = IO.readTemplateFile(IO.templateFile(S.findTemplate("tpl-stock-kg")));
  assert.equal(t.fields.length, 4);
  assert.throws(() => IO.readTemplateFile("{}"), /product file/);
});

test("bookkeeper plan: adds, reports a bad row, edits by number, answers with computed totals", () => {
  const sh = stock();
  const r1 = AI.apply(sh, { reply: "Apuntado.", add: [{ producto: "Plátano", cantidad: "12,5", coste_total: 18.4, photo: 0 }, { producto: "Mango" }] }, { lang: "es", photos: 1 });
  assert.equal(r1.added.length, 1);
  assert.equal(r1.photoOf[r1.added[0].id], 0);
  assert.match(r1.text, /Apuntado\.\nNo he podido guardar: "Cantidad"|Rellena "Cantidad"/);
  const r2 = AI.apply(sh, { reply: "Corregido.", update: [{ n: 1, set: { coste_total: "19,10" } }] }, { lang: "es" });
  assert.equal(r2.actions[0].kind, "updated");
  assert.equal(S.findRowByN(sh, 1).values.coste_total, 1910);
  S.addRows(sh, [{ producto: "Plátano", cantidad: 5, coste_total: 8 }, { producto: "Aguacate", cantidad: 2, coste_total: 9 }]);
  const r3 = AI.apply(sh, { reply: "Esto es lo que llevas:", ask: { sum: "coste_total", group: "producto" } }, { lang: "es" });
  assert.match(r3.text, /Coste total: 36,10\s€ en 3 filas/);
  assert.match(r3.text, /• Plátano: 27,10\s€ \(2\)/);
  const r4 = AI.apply(sh, { ask: { sum: "cantidad", where: { producto: "platano" } } }, { lang: "en" });
  assert.match(r4.text, /Quantity: 17\.5 kg across 2 rows/);
});

test("the system prompt describes the business's own columns", () => {
  const p = AI.systemPrompt({ name: "Frutería La Gomera" }, stock(), { day: "2026-11-07" });
  assert.match(p, /"cantidad" = Cantidad \/ Quantity: number, measured in kg\. REQUIRED/);
  assert.match(p, /Today is Saturday 2026-11-07/);
});

test("a model pinned for one business is tried first", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body).model); return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }); };
  await runWithProvider("groq", () => complete({ key: "-", prompt: "hola", model: "my-pinned-model", fetchImpl }));
  assert.equal(sent[0], "my-pinned-model");
});

test("erasing a business removes its sheets, rows and chat", async () => {
  const sh = stock();
  S.addRows(sh, [{ producto: "Uva", cantidad: 1, coste_total: 3 }]);
  S.addChat(sh, { role: "user", text: "hola" });
  await S.removeClientData("c1");
  assert.equal(S.sdb().sheets.filter((s) => s.clientId === "c1").length, 0);
  assert.equal(S.sdb().rows.filter((r) => r.clientId === "c1").length, 0);
  assert.equal(S.sdb().chat.filter((m) => m.clientId === "c1").length, 0);
});
