// Hojas routes: owner vs portal scope, off until switched on, tenant isolation, pending businesses,
// the assistant with a mocked provider (and a pinned model), voice, undo, exports and imports.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock OpenRouter: free model list, chat completions (answers from a queue) and the audio endpoints.
let replies = [], lastChat = null;
const mock = http.createServer((req, res) => {
  let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => {
    if (req.url.includes("/audio/transcriptions")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ text: "doce kilos de plátano a dieciocho cuarenta", language: "spanish" })); }
    if (req.url.includes("/audio/speech")) { res.writeHead(200, { "Content-Type": "audio/mpeg" }); return res.end(Buffer.from("ID3fake-mp3")); }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "free/model:free", pricing: { prompt: "0", completion: "0" }, architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, context_length: 100000 }] }));
    lastChat = JSON.parse(s);
    res.end(JSON.stringify({ model: lastChat.models?.[0] ?? "free/model:free", choices: [{ message: { content: JSON.stringify(replies.shift() ?? { reply: "Vale." }) } }] }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "SILICONFLOW_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY", "OPENAI_API_KEY", "PUTER_AUTH_TOKEN", "TOKENHARBOR_API_KEY", "NAGAAI_API_KEY"]) process.env[k] = "";
process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.OPENROUTER_API_KEY = "test-key";
process.env.AI_PROVIDERS = "openrouter";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "sheets-e2e-"));

const { db } = await import("./store.mjs");
const { handleSheets } = await import("./sheets-routes.mjs");
db.clients.push({ id: "c1", name: "Frutería La Gomera", token: "portal-one" }, { id: "c2", name: "Bar Dos", token: "portal-two" }, { id: "c3", name: "Nuevo", token: "portal-three", approval: { status: "pending" } });
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((ok, fail) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => { try { ok(JSON.parse(s || "{}")); } catch { fail(Object.assign(new Error("Invalid JSON"), { status: 400 })); } }); });
const ctx = { send, readBody, isAdmin: (r) => r.headers["x-admin-token"] === "secret", clientByToken: (t) => db.clients.find((c) => c.token === t), clientIp: (r) => String(r.headers["x-test-ip"] ?? "1.1.1.1") };
let server, base, n = 0;
before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try { if (!(await handleSheets(req, res, url, url.pathname.split("/").filter(Boolean), ctx))) send(res, 404, { error: "nope" }); } catch (e) { send(res, 500, { error: e.message }); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); mock.close(); });
const call = async (method, path, body, headers = {}) => {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", "x-test-ip": `10.3.0.${++n % 250}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = r.headers.get("content-type") ?? "";
  return { status: r.status, headers: r.headers, body: ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};
const owner = (m, p, b) => call(m, "/api/studio/sheets" + p, b, { "x-admin-token": "secret" });
const portal = (tok, m, p, b, lang = "es") => call(m, `/api/portal/${tok}/sheets` + p, b, { "x-lang": lang });

let sheetId;
test("owner overview needs the owner and lists the built-in products", async () => {
  assert.equal((await call("GET", "/api/studio/sheets")).status, 401);
  const r = await owner("GET", "");
  assert.equal(r.status, 200);
  assert.ok(r.body.templates.some((t) => t.id === "tpl-stock-kg"));
  assert.ok(r.body.providers.some((p) => p.id === "openrouter" && p.configured));
});

test("a sheet is invisible to the business until the owner switches it on; other businesses get 404", async () => {
  const made = await owner("POST", "/sheets", { clientId: "c1", templateId: "tpl-stock-kg" });
  assert.equal(made.status, 201);
  sheetId = made.body.id;
  assert.deepEqual((await portal("portal-one", "GET", "")).body.sheets, []);
  assert.equal((await portal("portal-one", "GET", `/sheets/${sheetId}`)).status, 403);
  assert.equal((await owner("PUT", `/sheets/${sheetId}`, { enabled: true })).body.enabled, true);
  assert.equal((await portal("portal-one", "GET", "")).body.sheets[0].id, sheetId);
  assert.equal((await portal("portal-two", "GET", `/sheets/${sheetId}`)).status, 404);
  assert.equal((await portal("nope", "GET", "")).status, 404);
  // the business cannot change settings (owner only)
  assert.equal((await portal("portal-one", "PUT", `/sheets/${sheetId}`, { enabled: false })).status, 404);
});

test("rows by hand: validation in Spanish, edit, delete, undo", async () => {
  const bad = await portal("portal-one", "POST", `/sheets/${sheetId}/rows`, { values: { producto: "Mango" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'Rellena "Cantidad".');
  const ok = await portal("portal-one", "POST", `/sheets/${sheetId}/rows`, { values: { producto: "Mango", fecha_entrada: "2026-11-02", cantidad: "2,5", coste_total: "7,20" } });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.values.coste_total, 720);
  const ed = await portal("portal-one", "PATCH", `/sheets/${sheetId}/rows/${ok.body.id}`, { values: { coste_total: 8 } });
  assert.equal(ed.body.values.coste_total, 800);
  assert.equal((await portal("portal-one", "DELETE", `/sheets/${sheetId}/rows/${ok.body.id}`)).status, 200);
  assert.equal((await portal("portal-one", "POST", `/sheets/${sheetId}/undo`)).status, 200);
  const list = await portal("portal-one", "GET", `/sheets/${sheetId}?month=2026-11`);
  assert.equal(list.body.rows.length, 1);
  assert.equal(list.body.summary.sums.coste_total, 800);
});

test("the assistant adds rows from what is said, answers with computed totals, and undoes per turn", async () => {
  replies.push({ reply: "Apuntado.", add: [{ producto: "Plátano", fecha_entrada: "2026-11-05", cantidad: "12,5", coste_total: 18.4 }] });
  const r = await portal("portal-one", "POST", `/sheets/${sheetId}/chat`, { text: "doce kilos y medio de plátano, 18,40" });
  assert.equal(r.status, 200);
  assert.equal(r.body.reply.actions[0].kind, "added");
  assert.match(lastChat.messages[0].content, /"cantidad" = Cantidad/);   // the business's own columns
  replies.push({ reply: "Esto llevas en noviembre:", ask: { sum: "coste_total", from: "2026-11-01", to: "2026-11-30" } });
  const q = await portal("portal-one", "POST", `/sheets/${sheetId}/chat`, { text: "¿cuánto llevo este mes?" });
  assert.match(q.body.reply.text, /Coste total: 26,40\s€ en 2 filas/);
  const before = (await portal("portal-one", "GET", `/sheets/${sheetId}`)).body.rows.length;
  replies.push({ reply: "Borradas.", delete: [1, 2] });
  await portal("portal-one", "POST", `/sheets/${sheetId}/chat`, { text: "borra todo" });
  assert.equal((await portal("portal-one", "GET", `/sheets/${sheetId}`)).body.rows.length, before - 2);
  await portal("portal-one", "POST", `/sheets/${sheetId}/undo`);
  assert.equal((await portal("portal-one", "GET", `/sheets/${sheetId}`)).body.rows.length, before);
  const chat = (await portal("portal-one", "GET", `/sheets/${sheetId}`)).body.chat;
  assert.equal(chat.filter((m) => m.role === "user").length, 3);
});

test("a model the owner pins for the business is asked first", async () => {
  await owner("PUT", `/sheets/${sheetId}`, { ai: { provider: "openrouter", model: "vendor/pinned-model" } });
  replies.push({ reply: "Vale." });
  await portal("portal-one", "POST", `/sheets/${sheetId}/chat`, { text: "hola" });
  assert.equal(lastChat.models[0], "vendor/pinned-model");
  const view = await owner("GET", `/sheets/${sheetId}`);
  assert.deepEqual(view.body.sheet.ai, { provider: "openrouter", model: "vendor/pinned-model" });
});

test("a photo is kept with the rows read from it and only its business can open it", async () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
  replies.push({ reply: "Leído.", add: [{ producto: "Piña", cantidad: 3, coste_total: 6, photo: 0 }, { producto: "Papaya", cantidad: 2, coste_total: 5, photo: 0 }] });
  const r = await portal("portal-one", "POST", `/sheets/${sheetId}/chat`, { text: "", images: [png] });
  const ids = r.body.reply.actions[0].ids;
  const rows = (await portal("portal-one", "GET", `/sheets/${sheetId}`)).body.rows.filter((x) => ids.includes(x.id));
  assert.ok(rows.every((x) => x.hasPhoto));
  const pic = await portal("portal-one", "GET", `/sheets/${sheetId}/photo/${ids[0]}`);
  assert.equal(pic.status, 200);
  assert.equal((await portal("portal-two", "GET", `/sheets/${sheetId}/photo/${ids[0]}`)).status, 404);
});

test("voice: a recording becomes text and a reply can be heard", async () => {
  const heard = await portal("portal-one", "POST", `/sheets/${sheetId}/transcribe`, { audio: "data:audio/webm;base64,GkXfo0AgQoaBAUL3gQFC8oEEQvOBCEKCQAR3ZWJtQoeBAkKFgQIYU4BnQI0VSalmQCgq17FAAw9CQE2AQAZ3aGFtbXlXQUAGd2hhbW15RIlACECPQAAAAAAAFlSua0AxrkAu14EBY8WBAZyBACK1nEADdW5khkAFVl9WUDglhohAA1ZQOIOBAeBABrCBCLqBCB9DtnVAIueBAKNAHIEAAIAwAQCdASoIAAgAAUAmJaQAA3AA/vz0AAA=" });
  assert.equal(heard.status, 200);
  assert.match(heard.body.text, /plátano/);
  assert.equal(heard.body.language, "es");
  const say = await portal("portal-one", "GET", `/sheets/${sheetId}/speech?text=${encodeURIComponent("Apuntado, fila 3")}&lang=es`);
  assert.equal(say.status, 200);
  assert.equal(say.headers.get("content-type"), "audio/mpeg");
});

test("a business still waiting for approval cannot use the assistant", async () => {
  const sh = await owner("POST", "/sheets", { clientId: "c3", templateId: "tpl-stock-kg", enabled: true });
  const r = await portal("portal-three", "POST", `/sheets/${sh.body.id}/chat`, { text: "hola" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "pending");
});

test("exports in four formats and an import with a preview and a mapping", async () => {
  for (const [f, type] of [["csv", "text/csv"], ["xlsx", "spreadsheetml"], ["ods", "opendocument"], ["json", "application/json"]]) {
    const r = await portal("portal-one", "GET", `/sheets/${sheetId}/export?format=${f}&month=all`);
    assert.equal(r.status, 200, f);
    assert.match(r.headers.get("content-type"), new RegExp(type), f);
    assert.match(r.headers.get("content-disposition"), new RegExp(`entradas-de-genero-kg-fruteria-la-gomera-todo\\.${f}`), f);
  }
  const csv = Buffer.from("Producto;Kilos;Coste;Fecha\nUva;1,5;4,20;2026-11-06\nKiwi;;2;2026-11-06\n").toString("base64");
  const pre = await portal("portal-one", "POST", `/sheets/${sheetId}/import/preview`, { name: "albaran.csv", data: csv });
  assert.deepEqual(pre.body.headers, ["Producto", "Kilos", "Coste", "Fecha"]);
  assert.equal(pre.body.mapping.producto, 0);
  const mapping = { producto: 0, cantidad: 1, coste_total: 2, fecha_entrada: 3 };
  const imp = await portal("portal-one", "POST", `/sheets/${sheetId}/import`, { name: "albaran.csv", data: csv, mapping });
  assert.equal(imp.body.added, 1);
  assert.equal(imp.body.skipped[0].line, 3);
});

test("products: export, import, duplicate; a product in use cannot be deleted", async () => {
  const file = await owner("GET", "/templates/tpl-stock-kg/export");
  assert.equal(file.status, 200);
  const imported = await owner("POST", "/templates/import", { file: JSON.stringify(file.body) });
  assert.equal(imported.status, 201);
  assert.equal(imported.body.fields.length, 4);
  const dup = await owner("POST", `/templates/${imported.body.id}/duplicate`);
  assert.match(dup.body.name.es, /copia/);
  const mine = await owner("POST", "/templates", { name: { es: "Pedidos", en: "Orders" }, fields: [{ label: { es: "Cliente", en: "Customer" }, type: "text", required: true }, { label: "Importe", type: "money" }] });
  assert.equal(mine.status, 201);
  assert.deepEqual(mine.body.fields.map((f) => f.key), ["cliente", "importe"]);
  assert.equal((await owner("DELETE", "/templates/tpl-stock-kg")).status, 409);
  assert.equal((await owner("DELETE", `/templates/${dup.body.id}`)).status, 200);
});

test("the owner can change a business's columns; old values are kept", async () => {
  const view = await owner("GET", `/sheets/${sheetId}`);
  const fields = [...view.body.sheet.fields, { label: { es: "Proveedor", en: "Supplier" }, type: "text" }];
  const r = await owner("PUT", `/sheets/${sheetId}`, { fields });
  assert.equal(r.body.fields.at(-1).key, "proveedor");
  const rows = (await owner("GET", `/sheets/${sheetId}`)).body.rows;
  assert.ok(rows.every((x) => typeof x.values.producto === "string"));
});
