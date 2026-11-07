// Files in and out of Hojas. Exports: CSV, Excel (.xlsx), OpenDocument (.ods) and a full JSON backup.
// Imports: CSV, .xlsx, .ods and JSON, with a suggested column mapping the owner can change.
// Products (templates) travel as small JSON files. No dependency beyond fflate (already used).
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import * as S from "./sheets.mjs";

export const TEMPLATE_FORMAT = "polar-hojas-template";
export const SHEET_FORMAT = "polar-hojas-sheet";
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const xml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const unxml = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
/** A leading = + - @ in text would run as a formula in a spreadsheet: prefix it. */
const safeText = (s) => (/^[=+\-@\t\r]/.test(s) ? "'" + s : s);

// ---------- export ----------

/** One cell per column. Money and amounts stay numbers (major units); dates stay YYYY-MM-DD. */
function cells(sheet, r, lang) {
  return [r.n, ...sheet.fields.map((f) => {
    const v = r.values[f.key];
    if (v === null || v === undefined || v === "") return null;
    if (f.type === "money" || f.type === "total") return { money: v / 100 };
    if (f.type === "number" || f.type === "quantity") return v;
    if (f.type === "date") return { date: v };
    return S.display(f, v, lang, sheet.currency);
  })];
}

export function header(sheet, lang) {
  return ["#", ...sheet.fields.map((f) => {
    const l = f.label[lang] ?? f.label.es;
    return f.type === "quantity" ? `${l} (${f.unit})` : f.type === "money" || f.type === "total" ? `${l} (${sheet.currency})` : l;
  })];
}

function totalsRow(sheet, rows, lang) {
  const sums = S.summarize(sheet, rows).sums;
  return [lang === "en" ? "Total" : "Total", ...sheet.fields.map((f) => (f.key in sums ? (f.type === "money" || f.type === "total" ? { money: sums[f.key] / 100 } : sums[f.key]) : null))];
}

const plain = (c) => (c === null || c === undefined ? "" : typeof c === "object" ? ("money" in c ? c.money.toFixed(2) : c.date) : c);

export function toCsv(sheet, rows, lang = "es") {
  const cell = (v) => {
    const p = plain(v);
    const s = typeof p === "number" ? String(p) : safeText(String(p));
    return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header(sheet, lang), ...rows.map((r) => cells(sheet, r, lang))];
  return "﻿" + lines.map((l) => l.map(cell).join(",")).join("\r\n") + "\r\n";
}

const tableName = (s) => String(s).replace(/[[\]*?:/\\]/g, "-").slice(0, 31) || "Hoja";

/** OpenDocument spreadsheet; `groups` = [{ title, rows }] becomes one tab each. */
export function toOds(sheet, groups, lang = "es") {
  const cur = sheet.currency;
  const cell = (v, head) => {
    if (v === null || v === undefined || v === "") return "<table:table-cell/>";
    if (typeof v === "object" && "money" in v) return `<table:table-cell office:value-type="currency" office:currency="${cur}" office:value="${v.money.toFixed(2)}"><text:p>${v.money.toFixed(2)}</text:p></table:table-cell>`;
    if (typeof v === "object" && "date" in v) return `<table:table-cell office:value-type="date" office:date-value="${v.date}"><text:p>${v.date}</text:p></table:table-cell>`;
    if (typeof v === "number") return `<table:table-cell office:value-type="float" office:value="${v}"><text:p>${v}</text:p></table:table-cell>`;
    return `<table:table-cell office:value-type="string"${head ? ' table:style-name="head"' : ""}><text:p>${xml(v)}</text:p></table:table-cell>`;
  };
  const tables = groups.map(({ title, rows }) => {
    const body = [header(sheet, lang), ...rows.map((r) => cells(sheet, r, lang)), totalsRow(sheet, rows, lang)]
      .map((r, i) => `<table:table-row>${r.map((v) => cell(v, i === 0)).join("")}</table:table-row>`).join("");
    return `<table:table table:name="${xml(tableName(title))}"><table:table-column table:number-columns-repeated="${sheet.fields.length + 1}"/>${body}</table:table>`;
  }).join("");
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
<office:automatic-styles><style:style style:name="head" style:family="table-cell"><style:text-properties fo:font-weight="bold"/></style:style></office:automatic-styles>
<office:body><office:spreadsheet>${tables}</office:spreadsheet></office:body></office:document-content>`;
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>
<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;
  return Buffer.from(zipSync({
    mimetype: [strToU8("application/vnd.oasis.opendocument.spreadsheet"), { level: 0 }],
    "content.xml": strToU8(content),
    "META-INF/manifest.xml": strToU8(manifest),
  }));
}

const colName = (i) => { let s = ""; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
const excelSerial = (d) => (Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 86400000;

/** Excel workbook (.xlsx): real numbers, real dates, money formatted; one tab per group. */
export function toXlsx(sheet, groups, lang = "es") {
  const sheetXml = (rows) => {
    const body = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
      const ref = colName(ci) + (ri + 1);
      if (v === null || v === undefined || v === "") return "";
      if (typeof v === "object" && "money" in v) return `<c r="${ref}" s="2"><v>${v.money}</v></c>`;
      if (typeof v === "object" && "date" in v) return `<c r="${ref}" s="1"><v>${excelSerial(v.date)}</v></c>`;
      if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
      return `<c r="${ref}" t="inlineStr"${ri === 0 ? ' s="3"' : ""}><is><t xml:space="preserve">${xml(safeText(String(v)))}</t></is></c>`;
    }).join("")}</row>`).join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${body}</sheetData></worksheet>`;
  };
  const files = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${groups.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${groups.map((g, i) => `<sheet name="${xml(tableName(g.title))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${groups.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${groups.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="4" applyNumberFormat="1"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>`,
  };
  groups.forEach((g, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml([header(sheet, lang), ...g.rows.map((r) => cells(sheet, r, lang)), totalsRow(sheet, g.rows, lang)]);
  });
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
}

/** Full backup of one sheet: its columns and every row, as stored. Re-importable. */
export function toJson(sheet, rows) {
  return JSON.stringify({
    format: SHEET_FORMAT, version: 1, exportedAt: new Date().toISOString(),
    sheet: { name: sheet.name, icon: sheet.icon, currency: sheet.currency, instructions: sheet.instructions, fields: sheet.fields },
    rows: rows.map((r) => ({ n: r.n, values: r.values, source: r.source, createdAt: r.createdAt })),
  }, null, 1);
}

export const templateFile = (t) => JSON.stringify({ format: TEMPLATE_FORMAT, version: 1, template: { name: t.name, description: t.description, instructions: t.instructions, icon: t.icon, fields: t.fields } }, null, 1);

/** Read a product file (ours, or a sheet backup whose columns become the product). */
export function readTemplateFile(text) {
  let j;
  try { j = typeof text === "string" ? JSON.parse(text) : text; } catch { throw new S.SheetError("That is not a product file.", "Ese no es un archivo de producto."); }
  const t = j?.format === TEMPLATE_FORMAT ? j.template : j?.format === SHEET_FORMAT ? j.sheet : null;
  if (!t) throw new S.SheetError("That is not a product file.", "Ese no es un archivo de producto.");
  return S.cleanTemplate(t);
}

// ---------- import ----------

/** Parse CSV with quotes; the separator (, ; or tab) is detected from the first line. */
export function parseCsv(text) {
  const s = String(text).replace(/^﻿/, "");
  const first = s.split(/\r?\n/, 1)[0] ?? "";
  const sep = [";", "\t", ","].map((c) => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cur); rows.push(row); row = []; cur = "";
    } else cur += c;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ""));
}

function parseXlsx(buf) {
  const z = unzipSync(new Uint8Array(buf));
  const read = (p) => (z[p] ? strFromU8(z[p]) : "");
  const shared = [...read("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unxml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  // The first sheet in the workbook (by its relationship), else sheet1.
  const rid = /<sheet [^>]*r:id="([^"]+)"/.exec(read("xl/workbook.xml"))?.[1];
  const target = rid ? new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${rid}"`).exec(read("xl/_rels/workbook.xml.rels")) : null;
  const path = target ? "xl/" + (target[1] ?? target[2]).replace(/^\/?xl\//, "").replace(/^\//, "") : "xl/worksheets/sheet1.xml";
  const out = [];
  for (const rm of read(path).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1], inner = cm[2] ?? "";
      const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? "";
      const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
      const t = /t="([^"]+)"/.exec(attrs)?.[1] ?? "n";
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let val;
      if (t === "s") val = shared[Number(v)] ?? "";
      else if (t === "inlineStr") val = unxml([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join(""));
      else if (t === "str" || t === "e") val = unxml(v ?? "");
      else if (t === "b") val = v === "1";
      else val = v === undefined ? "" : Number(v);
      while (row.length < col) row.push("");
      row[col] = val;
    }
    out.push(row);
  }
  return out.filter((r) => r.some((x) => String(x).trim() !== ""));
}

function parseOds(buf) {
  const z = unzipSync(new Uint8Array(buf));
  const content = z["content.xml"] ? strFromU8(z["content.xml"]) : "";
  const table = /<table:table [\s\S]*?<\/table:table>/.exec(content)?.[0] ?? "";
  const out = [];
  for (const rm of table.matchAll(/<table:table-row([^>]*)>([\s\S]*?)<\/table:table-row>/g)) {
    const row = [];
    for (const cm of rm[2].matchAll(/<table:(?:covered-)?table-cell([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/g)) {
      const a = cm[1], inner = cm[2] ?? "";
      const rep = Math.min(Number(/table:number-columns-repeated="(\d+)"/.exec(a)?.[1] ?? 1), 64);
      const type = /office:value-type="([^"]+)"/.exec(a)?.[1];
      let val;
      if (type === "float" || type === "currency" || type === "percentage") val = Number(/office:value="([^"]+)"/.exec(a)?.[1]);
      else if (type === "date") val = (/office:date-value="([^"]+)"/.exec(a)?.[1] ?? "").slice(0, 10);
      else if (type === "boolean") val = /office:boolean-value="true"/.test(a);
      else val = unxml([...inner.matchAll(/<text:p[^>]*>([\s\S]*?)<\/text:p>/g)].map((p) => p[1].replace(/<[^>]+>/g, "")).join("\n"));
      for (let i = 0; i < rep; i++) row.push(val ?? "");
    }
    while (row.length && (row.at(-1) === "" || row.at(-1) === undefined)) row.pop();
    out.push(row);
  }
  return out.filter((r) => r.some((x) => String(x).trim() !== ""));
}

/**
 * Read an uploaded file into { headers, rows, backup }.
 * `name` decides the format; `data` is base64 (from the browser) or text.
 */
export function parseFile(name, data) {
  const ext = String(name ?? "").toLowerCase().split(".").pop();
  const buf = Buffer.from(String(data ?? "").replace(/^data:[^,]*,/, ""), "base64");
  if (buf.length > 8e6) throw new S.SheetError("That file is too large (8 MB max).", "Ese archivo es demasiado grande (máx. 8 MB).", 413);
  let table, backup = null;
  try {
    if (ext === "xlsx") table = parseXlsx(buf);
    else if (ext === "ods") table = parseOds(buf);
    else if (ext === "json") {
      const j = JSON.parse(buf.toString("utf8"));
      if (j?.format === SHEET_FORMAT && Array.isArray(j.rows)) backup = j;
      const list = backup ? [] : Array.isArray(j) ? j : Array.isArray(j?.rows) ? j.rows : [];
      const heads = [...new Set(list.flatMap((o) => (o && typeof o === "object" ? Object.keys(o) : [])))];
      table = [heads, ...list.map((o) => heads.map((h) => o?.[h] ?? ""))];
    } else if (ext === "csv" || ext === "txt" || ext === "tsv") table = parseCsv(buf.toString("utf8"));
    else throw new S.SheetError("Use a CSV, Excel (.xlsx), OpenDocument (.ods) or JSON file.", "Usa un archivo CSV, Excel (.xlsx), OpenDocument (.ods) o JSON.");
  } catch (e) {
    if (e instanceof S.SheetError) throw e;
    throw new S.SheetError("That file could not be read. Save it again as CSV or Excel and try once more.", "No se ha podido leer ese archivo. Guárdalo de nuevo como CSV o Excel y prueba otra vez.");
  }
  if (backup) return { headers: [], rows: [], backup, count: backup.rows.length };
  const [headers = [], ...rows] = table;
  return { headers: headers.map((h) => String(h ?? "").trim()).slice(0, 60), rows: rows.slice(0, 20000), backup: null, count: rows.length };
}

/** Which file column feeds which sheet column: by name in either language, or by key. */
export function suggestMapping(sheet, headers) {
  const map = {}, used = new Set();
  const heads = headers.map((h) => fold(h).replace(/\s*\(.*\)$/, "").trim());
  for (const f of sheet.fields) {
    const names = [f.key.replace(/_/g, " "), fold(f.label.es), fold(f.label.en)];
    let i = heads.findIndex((h, j) => !used.has(j) && names.includes(h));
    if (i < 0) i = heads.findIndex((h, j) => !used.has(j) && h && names.some((n) => n && (h.startsWith(n) || n.startsWith(h))));
    if (i >= 0) { map[f.key] = i; used.add(i); }
  }
  return map;
}

const serialToDate = (n) => new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);

/** Turn a stored value back into input (for re-importing a backup). */
function toInput(f, v) {
  if (v === null || v === undefined) return v;
  if (f.type === "money" || f.type === "total") return v / 100;
  return v;
}

/**
 * Build row inputs from a parsed file and a mapping { fieldKey: columnIndex }.
 * Returns { inputs, skipped: [{ line, error }] } after validating every row.
 */
export function buildRows(sheet, parsed, mapping = {}, lang = "es") {
  const inputs = [], skipped = [];
  const say = (e) => (e instanceof S.SheetError ? (lang === "en" ? e.message : e.es) : String(e?.message ?? e));
  if (parsed.backup) {
    // Our own backup: columns match by key (falling back to the name).
    const src = parsed.backup.sheet?.fields ?? [];
    parsed.backup.rows.forEach((r, i) => {
      const b = {};
      for (const f of sheet.fields) {
        const from = src.find((x) => x.key === f.key) ?? src.find((x) => fold(x.label?.es) === fold(f.label.es));
        if (from && r.values && from.key in r.values) b[f.key] = toInput(f, r.values[from.key]);
      }
      try { S.cleanRow(sheet, b); inputs.push(b); } catch (e) { skipped.push({ line: i + 1, error: say(e) }); }
    });
    return { inputs, skipped };
  }
  // Our own exports end with a "Total" line under the "#" column: that is not data.
  const ownExport = parsed.headers[0] === "#";
  parsed.rows.forEach((cellsOfRow, i) => {
    if (ownExport && /^total/i.test(String(cellsOfRow[0] ?? ""))) return;
    const b = {};
    for (const f of sheet.fields) {
      const col = mapping[f.key];
      if (!Number.isInteger(col) || col < 0) continue;
      let v = cellsOfRow[col];
      // Excel keeps dates as day numbers; a CSV copied from Excel can carry them as text.
      const serial = typeof v === "number" ? v : /^\d{5}(\.\d+)?$/.test(String(v ?? "").trim()) ? Number(v) : NaN;
      if (f.type === "date" && serial > 20000 && serial < 80000) v = serialToDate(serial);
      if (typeof v === "string") v = v.trim();
      if (v !== "" && v !== undefined) b[f.key] = v;
    }
    if (!Object.keys(b).length) return;
    try { S.cleanRow(sheet, b); inputs.push(b); } catch (e) { skipped.push({ line: i + 2, error: say(e) }); }  // +2: header line, 1-based
  });
  return { inputs, skipped };
}
