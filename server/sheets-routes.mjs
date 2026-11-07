// HTTP routes for Hojas: owner (/api/studio/sheets/...) and business portal (/api/portal/<token>/sheets/...).
// handleSheets(...) returns true when it answered. A declined business never reaches here (gate in index.mjs).
//
// Owner only:   GET  /                         products, every business's sheets, AI providers
//               POST /templates                 new product        POST /templates/import   product file
//               PUT|DELETE /templates/<id>      edit / remove      POST /templates/<id>/duplicate
//               GET  /templates/<id>/export     product file       POST /sheets  {clientId, templateId}
//               PUT|DELETE /sheets/<id>         settings (on/off, columns, AI) / remove with its data
// Both scopes (portal: only its own, switched-on sheets):
//               GET  /sheets/<id>?month=         rows, months, totals, chat
//               POST /sheets/<id>/rows           PATCH|DELETE /sheets/<id>/rows/<rowId>     POST /sheets/<id>/undo
//               GET  /sheets/<id>/photo/<rowId>  POST|DELETE /sheets/<id>/chat
//               POST /sheets/<id>/transcribe     GET  /sheets/<id>/speech?text=&lang=
//               GET  /sheets/<id>/export?format=csv|xlsx|ods|json&month=YYYY-MM|all
//               POST /sheets/<id>/import/preview  POST /sheets/<id>/import
// Portal only:  GET  /                          the business's switched-on sheets
import { db, save } from "./store.mjs";
import { limiter } from "./auth.mjs";
import { approval } from "./limits.mjs";
import { providerList, keySources } from "./openrouter.mjs";
import { transcribe, speak, canTranscribe } from "./voice.mjs";
import * as S from "./sheets.mjs";
import * as IO from "./sheets-io.mjs";
import { respond } from "./sheets-ai.mjs";

export const limits = { manage: limiter(600, 60e3), ai: limiter(60, 3600e3), speech: limiter(240, 3600e3), files: limiter(60, 3600e3) };
const DAILY_AI = 300;  // assistant turns + transcriptions per business per day
const daily = new Map();
const hit = (lim, key) => { if (lim.blocked(key)) return false; lim.fail(key); return true; };
const str = (v, n = 200) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const slug = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40) || "hoja";

function spendDaily(clientId) {
  const key = `${clientId}:${new Date().toISOString().slice(0, 10)}`;
  const n = (daily.get(key) ?? 0) + 1;
  if (daily.size > 5000) daily.clear();
  daily.set(key, n);
  return n <= DAILY_AI;
}

const COMMON_ES = {
  "Sign in first": "Inicia sesión primero.", "Too many tries. Please wait a few minutes.": "Demasiados intentos. Espera unos minutos.",
  "Something went wrong. Please try again.": "Algo ha ido mal. Inténtalo de nuevo.", "Sheet not found": "Hoja no encontrada", "Row not found": "Fila no encontrada",
  "Product not found": "Producto no encontrado", "Choose a business first.": "Elige un negocio primero.", "Choose a valid month.": "Elige un mes válido.",
  "This sheet is not turned on.": "Esta hoja no está activada.", "Nothing to undo": "No hay nada que deshacer", "Write something or send a photo.": "Escribe algo o envía una foto.",
  "No receipt photo": "Esta fila no tiene foto", "Speech is not available right now.": "La voz no está disponible ahora.", "Nothing to say": "No hay nada que decir",
  "Today's assistant allowance is used up. It resets tomorrow.": "Por hoy se ha agotado el asistente. Mañana vuelve a estar disponible.",
  "Your account is waiting for approval.": "Tu cuenta está pendiente de aprobación.", "Unknown portal link": "Enlace del portal no válido", "Request too large": "La petición es demasiado grande.",
  "We could not hear anything. Try again a little closer.": "No hemos oído nada. Prueba otra vez un poco más cerca.",
};
const errorText = (e, es) => (es ? (e instanceof S.SheetError ? e.es : COMMON_ES[e.message] ?? e.message) : e.message);

export async function handleSheets(req, res, url, seg, ctx) {
  const es = req.headers["x-lang"] !== "en";
  try {
    if (seg[0] === "api" && seg[1] === "studio" && seg[2] === "sheets") {
      if (!ctx.isAdmin(req)) return ctx.send(res, 401, { error: es ? COMMON_ES["Sign in first"] : "Sign in first" }), true;
      return await route(req, res, url, seg.slice(3), null, ctx);
    }
    if (seg[0] === "api" && seg[1] === "portal" && seg[2] && seg[3] === "sheets") {
      const c = ctx.clientByToken(seg[2]);
      if (!c) return ctx.send(res, 404, { error: es ? COMMON_ES["Unknown portal link"] : "Unknown portal link" }), true;
      return await route(req, res, url, seg.slice(4), c, ctx);
    }
  } catch (e) {
    if (res.headersSent) { res.end(); return true; }
    const status = e.status ?? 500;
    if (status >= 500 && !(e instanceof S.SheetError)) console.error("sheets:", e);
    const msg = status >= 500 && !(e instanceof S.SheetError) ? new Error("Something went wrong. Please try again.") : e;
    ctx.send(res, status, { error: errorText(msg, es), ...(e.code ? { code: e.code } : {}) });
    return true;
  }
  return false;
}

async function route(req, res, url, rest, client, ctx) {
  const m = req.method, ip = ctx.clientIp(req), owner = client === null, es = req.headers["x-lang"] !== "en", lang = es ? "es" : "en";
  const out = (code, body) => (ctx.send(res, code, body), true);
  const fail = (code, en) => out(code, { error: es ? COMMON_ES[en] ?? en : en });
  if (!hit(limits.manage, ip)) return fail(429, "Too many tries. Please wait a few minutes.");
  S.ensureBuiltins();

  // ---------- portal: the business's switched-on sheets ----------
  if (!owner && rest.length === 0 && m === "GET") {
    return out(200, { sheets: S.sheetsOf(client.id).filter((s) => s.enabled).map((s) => S.sheetView(s)), voice: canTranscribe() });
  }

  // ---------- owner: products and the overview ----------
  if (owner) {
    if (rest.length === 0 && m === "GET") {
      const names = new Map(db.clients.map((c) => [c.id, c.name]));
      const sources = keySources();
      return out(200, {
        templates: S.sdb().templates.map(S.templateView),
        sheets: S.sdb().sheets.map((s) => ({ ...S.sheetView(s, { owner: true }), clientName: names.get(s.clientId) ?? "", lastAt: lastActivity(s) })),
        businesses: db.clients.map((c) => ({ id: c.id, name: c.name, aiProvider: c.aiProvider ?? "" })),
        providers: providerList().map((p) => ({ id: p.id, label: p.label, paid: p.paid, configured: !!sources[p.id] && sources[p.id] !== "none" })),
        types: S.TYPES, units: S.UNITS, icons: S.ICONS, voice: canTranscribe(),
      });
    }
    if (rest[0] === "templates") {
      if (rest.length === 1 && m === "POST") { const t = S.addTemplate(await ctx.readBody(req, 200e3)); await save(); return out(201, S.templateView(t)); }
      if (rest[1] === "import" && rest.length === 2 && m === "POST") {
        if (!hit(limits.files, ip)) return fail(429, "Too many tries. Please wait a few minutes.");
        const b = await ctx.readBody(req, 500e3);
        const t = S.addTemplate(IO.readTemplateFile(typeof b.file === "string" ? b.file : b));
        await save();
        return out(201, S.templateView(t));
      }
      const t = rest[1] ? S.findTemplate(rest[1]) : null;
      if (!t) return fail(404, "Product not found");
      if (rest.length === 2 && m === "PUT") { S.editTemplate(t, await ctx.readBody(req, 200e3)); await save(); return out(200, S.templateView(t)); }
      if (rest.length === 2 && m === "DELETE") { S.removeTemplate(t); await save(); return out(200, { ok: true }); }
      if (rest[2] === "duplicate" && m === "POST") {
        const copy = S.addTemplate({ ...t, name: { es: `${t.name.es} (copia)`, en: `${t.name.en} (copy)` } });
        await save();
        return out(201, S.templateView(copy));
      }
      if (rest[2] === "export" && m === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="producto-${slug(t.name.es)}.json"` });
        return res.end(IO.templateFile(t)), true;
      }
      return false;
    }
    if (rest[0] === "sheets" && rest.length === 1 && m === "POST") {
      const b = await ctx.readBody(req, 50e3);
      const c = db.clients.find((x) => x.id === str(b.clientId, 60));
      if (!c) return fail(400, "Choose a business first.");
      const t = S.findTemplate(str(b.templateId, 60));
      if (!t) return fail(404, "Product not found");
      const sh = S.createSheet(c, t, { enabled: b.enabled === true, currency: b.currency });
      await save();
      return out(201, S.sheetView(sh, { owner: true }));
    }
  }

  // ---------- one sheet ----------
  if (rest[0] !== "sheets" || !rest[1]) return false;
  const sheet = S.findSheet(rest[1]);
  // Another business's sheet is "not found", never "forbidden".
  if (!sheet || (!owner && sheet.clientId !== client.id)) return fail(404, "Sheet not found");
  if (!owner && !sheet.enabled) return out(403, { error: es ? COMMON_ES["This sheet is not turned on."] : "This sheet is not turned on.", code: "disabled" });
  const biz = owner ? db.clients.find((c) => c.id === sheet.clientId) ?? { id: sheet.clientId, name: "" } : client;
  const by = owner ? "owner" : "business";
  const sub = rest.slice(2);
  const q = url.searchParams;

  if (sub.length === 0 && m === "GET") {
    const month = str(q.get("month"), 7);
    if (month && month !== "all" && !S.validMonth(month)) return fail(400, "Choose a valid month.");
    const rows = S.listRows(sheet, { month: month === "all" ? "" : month });
    return out(200, {
      sheet: S.sheetView(sheet, { owner }), rows: rows.map(S.rowView), months: S.months(sheet), month: month || "",
      summary: S.summarize(sheet, rows), undo: S.lastUndo(sheet), chat: S.chatOf(sheet).map(chatView), voice: canTranscribe(),
    });
  }
  if (owner && sub.length === 0 && m === "PUT") {
    S.updateSheet(sheet, await ctx.readBody(req, 200e3));
    await save();
    return out(200, S.sheetView(sheet, { owner: true }));
  }
  if (owner && sub.length === 0 && m === "DELETE") {
    const photos = S.removeSheet(sheet);
    await save();
    for (const f of photos) await S.removePhoto(f);
    return out(200, { ok: true });
  }

  // rows
  if (sub[0] === "rows" && sub.length === 1 && m === "POST") {
    const b = await ctx.readBody(req, 12e6);
    const [row] = S.addRows(sheet, [b.values ?? {}], { by, source: "manual", label: es ? "Añadir fila" : "Add row" });
    if (typeof b.photo === "string" && b.photo) row.photoFile = await S.savePhoto(b.photo, row.id);
    await save();
    return out(201, S.rowView(row));
  }
  if (sub[0] === "rows" && sub.length === 2) {
    const row = S.findRow(sheet, sub[1]);
    if (!row) return fail(404, "Row not found");
    if (m === "PATCH" || m === "PUT") {
      const b = await ctx.readBody(req, 12e6);
      S.updateRow(sheet, row, b.values ?? {}, { label: es ? `Editar fila ${row.n}` : `Edit row ${row.n}` });
      if (typeof b.photo === "string" && b.photo) {
        const old = row.photoFile;
        row.photoFile = await S.savePhoto(b.photo, row.id + "-" + Date.now().toString(36));
        if (old && old !== row.photoFile) await S.removePhoto(old);
      }
      await save();
      return out(200, S.rowView(row));
    }
    if (m === "DELETE") {
      S.removeRows(sheet, [row], { label: es ? `Borrar fila ${row.n}` : `Delete row ${row.n}` });
      await save();
      return out(200, { ok: true, undo: S.lastUndo(sheet) });
    }
  }
  if (sub[0] === "undo" && sub.length === 1 && m === "POST") {
    const label = S.undo(sheet);
    if (!label) return fail(409, "Nothing to undo");
    await save();
    return out(200, { undone: label, undo: S.lastUndo(sheet) });
  }
  if (sub[0] === "photo" && sub.length === 2 && m === "GET") {
    const row = S.findRow(sheet, sub[1]);
    const buf = row ? await S.readPhoto(row.photoFile) : null;
    if (!buf) return fail(404, "No receipt photo");
    const type = row.photoFile.endsWith(".png") ? "image/png" : row.photoFile.endsWith(".webp") ? "image/webp" : "image/jpeg";
    res.writeHead(200, { "Content-Type": type, "Content-Length": buf.length, "Cache-Control": "private, max-age=3600" });
    return res.end(buf), true;
  }

  // the assistant
  const aiGate = () => {
    if (!owner && approval(client) !== "approved") return out(403, { error: es ? COMMON_ES["Your account is waiting for approval."] : "Your account is waiting for approval.", code: "pending" });
    if (!hit(limits.ai, ip)) return fail(429, "Too many tries. Please wait a few minutes.");
    if (!spendDaily(sheet.clientId)) return fail(429, "Today's assistant allowance is used up. It resets tomorrow.");
    return null;
  };
  if (sub[0] === "chat" && sub.length === 1 && m === "POST") {
    if (aiGate()) return true;
    const b = await ctx.readBody(req, 14e6);
    const text = str(b.text, 2000);
    const images = (Array.isArray(b.images) ? b.images : []).filter((x) => typeof x === "string" && S.PHOTO_URL.test(x) && x.length < 9e6).slice(0, 6);
    if (!text && !images.length) return fail(400, "Write something or send a photo.");
    const history = S.chatOf(sheet, 12);
    const user = S.addChat(sheet, { role: "user", text, photos: images.length, voice: b.voice === true });
    let reply;
    try {
      reply = await respond(biz, sheet, { text, images, history, lang: b.lang === "en" ? "en" : b.lang === "es" ? "es" : lang, voice: b.voice === true, group: `turn-${user.id}` });
    } catch (e) {
      const msg = S.addChat(sheet, { role: "assistant", text: e instanceof S.SheetError ? (es ? e.es : e.message) : es ? COMMON_ES["Something went wrong. Please try again."] : "Something went wrong. Please try again.", error: true });
      await save();
      return out(200, { user: chatView(user), reply: chatView(msg) });
    }
    // Keep each photo with the rows read from it (saved once, shared by those rows).
    const saved = new Map();
    for (const row of reply.added) {
      const idx = reply.photoOf[row.id];
      if (idx === undefined) continue;
      if (!saved.has(idx)) saved.set(idx, await S.savePhoto(images[idx], row.id).catch(() => ""));
      if (saved.get(idx)) row.photoFile = saved.get(idx);
    }
    const msg = S.addChat(sheet, { role: "assistant", text: reply.text, actions: reply.actions, voice: b.voice === true });
    await save();
    console.log(JSON.stringify({ event: "hojas_chat", sheet: sheet.id, model: reply.model, actions: reply.actions.length }));
    return out(200, { user: chatView(user), reply: chatView(msg), undo: S.lastUndo(sheet) });
  }
  if (sub[0] === "chat" && sub.length === 1 && m === "DELETE") {
    S.clearChat(sheet);
    await save();
    return out(200, { ok: true });
  }
  if (sub[0] === "transcribe" && sub.length === 1 && m === "POST") {
    if (aiGate()) return true;
    const b = await ctx.readBody(req, 14e6);
    const mm = /^data:(audio\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,(.+)$/i.exec(typeof b.audio === "string" ? b.audio : "");
    if (!mm) return fail(400, "We could not hear anything. Try again a little closer.");
    const heard = await transcribe(Buffer.from(mm[2], "base64"), mm[1], { lang: str(b.lang, 5) });
    if (!heard?.text) return out(200, { text: "", error: es ? COMMON_ES["We could not hear anything. Try again a little closer."] : "We could not hear anything. Try again a little closer." });
    return out(200, { text: heard.text, language: heard.language ?? "", provider: heard.provider });
  }
  if (sub[0] === "speech" && sub.length === 1 && m === "GET") {
    if (!hit(limits.speech, ip)) return fail(429, "Too many tries. Please wait a few minutes.");
    const text = str(q.get("text"), 1200).replace(/[*_`#>]/g, "").replace(/\s+/g, " ");
    if (!text) return fail(400, "Nothing to say");
    const said = await speak(text, str(q.get("lang"), 2) || lang, { max: 1200 });
    if (!said?.buffer?.length) return fail(503, "Speech is not available right now.");
    res.writeHead(200, { "Content-Type": said.ext === "wav" ? "audio/wav" : "audio/mpeg", "Content-Length": said.buffer.length, "Cache-Control": "private, no-store" });
    return res.end(said.buffer), true;
  }

  // files
  if (sub[0] === "export" && sub.length === 1 && m === "GET") {
    const month = str(q.get("month"), 7) || "all";
    if (month !== "all" && !S.validMonth(month)) return fail(400, "Choose a valid month.");
    const format = ["csv", "xlsx", "ods", "json"].includes(q.get("format")) ? q.get("format") : "xlsx";
    const name = `${slug(sheet.name[lang] ?? sheet.name.es)}-${slug(biz.name)}-${month === "all" ? (es ? "todo" : "all") : month}`;
    const rows = S.listRows(sheet, { month: month === "all" ? "" : month }).reverse();
    const groups = month === "all"
      ? [...new Set(rows.map((r) => S.rowMonth(sheet, r)))].sort().map((mo) => ({ title: mo, rows: rows.filter((r) => S.rowMonth(sheet, r) === mo) }))
      : [{ title: month, rows }];
    if (!groups.length) groups.push({ title: sheet.name[lang] ?? sheet.name.es, rows: [] });
    const send = (type, body, ext) => { res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="${name}.${ext}"` }); res.end(body); return true; };
    if (format === "csv") return send("text/csv; charset=utf-8", IO.toCsv(sheet, rows, lang), "csv");
    if (format === "json") return send("application/json; charset=utf-8", IO.toJson(sheet, rows), "json");
    if (format === "ods") return send("application/vnd.oasis.opendocument.spreadsheet", IO.toOds(sheet, groups, lang), "ods");
    return send("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", IO.toXlsx(sheet, groups, lang), "xlsx");
  }
  if (sub[0] === "import" && (sub.length === 1 || (sub.length === 2 && sub[1] === "preview")) && m === "POST") {
    if (!hit(limits.files, ip)) return fail(429, "Too many tries. Please wait a few minutes.");
    const b = await ctx.readBody(req, 12e6);
    const parsed = IO.parseFile(str(b.name, 120), b.data);
    const mapping = b.mapping && typeof b.mapping === "object" ? Object.fromEntries(Object.entries(b.mapping).filter(([, v]) => Number.isInteger(v))) : IO.suggestMapping(sheet, parsed.headers);
    const { inputs, skipped } = IO.buildRows(sheet, parsed, mapping, lang);
    if (sub[1] === "preview") {
      return out(200, { headers: parsed.headers, sample: parsed.rows.slice(0, 5), mapping, count: parsed.count, valid: inputs.length, skipped: skipped.slice(0, 20), backup: !!parsed.backup });
    }
    const added = inputs.length ? S.addRows(sheet, inputs, { by, source: "import", label: es ? `Importar ${inputs.length} filas` : `Import ${inputs.length} rows` }) : [];
    await save();
    return out(200, { added: added.length, skipped: skipped.slice(0, 50), undo: S.lastUndo(sheet) });
  }
  return false;
}

const chatView = (msg) => ({ id: msg.id, role: msg.role, text: msg.text, photos: msg.photos, actions: msg.actions, voice: msg.voice, error: msg.error, at: msg.at });
function lastActivity(sheet) {
  let t = sheet.updatedAt ?? "";
  for (const r of S.sdb().rows) if (r.sheetId === sheet.id && r.updatedAt > t) t = r.updatedAt;
  return t;
}
