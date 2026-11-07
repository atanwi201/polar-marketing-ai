// Hojas: the products (sheet templates) the studio sells, and every business's sheets: columns, AI, data, files.
// Server side: server/sheets-routes.mjs (owner scope /api/studio/sheets).
import { useCallback, useEffect, useRef, useState } from "react";
import { Page, Card, Button, Badge, Field, Input, TextArea, Select, Tabs, Table, Empty, Modal, ConfirmButton, Stat, Stats, toast } from "../core/ui";
import { useRoute, navigate } from "../core/nav";
import {
  scall, serr, download, fileBase64, fileText, providerModels, photoUrl, show, toInput, fmtMoney, fmtMonth, TYPE_LABEL,
  type Overview, type STemplate, type SSheet, type SField, type FieldType, type SheetData, type SRow, type ImportPreview, type L,
} from "./sheets-api";

type Load<T> = { state: "loading" } | { state: "error"; message: string } | { state: "ok"; data: T };
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "");
const slug = (s: string) => fold(s).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "sheet";
const CURRENCIES = ["EUR", "USD", "GBP"];

function useOverview() {
  const [s, setS] = useState<Load<Overview>>({ state: "loading" });
  const load = useCallback(() => {
    void scall<Overview>("GET", "").then((r) => setS(r.kind === "ok" ? { state: "ok", data: r.data } : { state: "error", message: serr(r) }));
  }, []);
  useEffect(load, [load]);
  return [s, load] as const;
}

function Loading() {
  return <div className="loy-skel-wrap" aria-busy="true" aria-label="Loading"><div className="loy-skel" style={{ height: 120 }} /><div className="loy-skel" style={{ height: 240 }} /></div>;
}

export default function Sheets() {
  const route = useRoute();
  const id = route.split("/")[1];
  return id ? <SheetScreen key={id} id={id} /> : <SheetsHome />;
}

// ---------- home: businesses and products ----------

function SheetsHome() {
  const [s, reload] = useOverview();
  const [tab, setTab] = useState<"businesses" | "products">("businesses");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<STemplate | "new" | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  const importProduct = async (file?: File) => {
    if (!file) return;
    const r = await scall<STemplate>("POST", "/templates/import", { file: await fileText(file) });
    if (r.kind !== "ok") return toast(serr(r));
    toast(`Product "${r.data.name.en}" imported.`);
    setTab("products");
    reload();
  };

  if (s.state === "loading") return <Page title="Hojas"><Loading /></Page>;
  if (s.state === "error") return <Page title="Hojas"><Empty action={<Button onClick={reload}>Try again</Button>}>{s.message}</Empty></Page>;
  const o = s.data;
  const providerName = (id: string) => o.providers.find((p) => p.id === id)?.label ?? id;

  return (
    <Page
      title="Hojas"
      intro="Smart sheets your clients keep by chat, voice or receipt photos. Design products with the columns each kind of business needs, add them to a business, choose its AI, and see or move its data."
      actions={<>
        <Button onClick={() => importRef.current?.click()}>Import product file</Button>
        <Button onClick={() => setEditing("new")}>New product</Button>
        <Button kind="primary" onClick={() => setAdding(true)}>Add to a business</Button>
        <input ref={importRef} type="file" accept=".json,application/json" hidden onChange={(e) => { void importProduct(e.target.files?.[0]); e.target.value = ""; }} />
      </>}
    >
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "businesses", label: "Businesses", count: o.sheets.length }, { id: "products", label: "Products", count: o.templates.length }]} />
      {tab === "businesses" ? (
        <Card>
          <Table
            rows={[...o.sheets].sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))}
            rowKey={(x) => x.id}
            onRow={(x) => navigate(`sheets/${x.id}`)}
            empty="No business has a sheet yet. Add a product to a business to start."
            cols={[
              { label: "Business", render: (x) => <span className="strong">{x.clientName || "—"}</span> },
              { label: "Sheet", render: (x) => <>{x.name.en}{x.migratedFrom === "expenses" && <span className="small faint"> (from Expenses)</span>}</> },
              { label: "Rows", num: true, render: (x) => x.count },
              { label: "AI", render: (x) => (x.ai?.provider && x.ai.provider !== "auto" ? `${providerName(x.ai.provider)}${x.ai.model ? `: ${x.ai.model}` : ""}` : "Auto, free first") },
              { label: "Status", render: (x) => <Badge tone={x.enabled ? "good" : "neutral"}>{x.enabled ? "On" : "Off"}</Badge> },
              { label: "Last activity", render: (x) => day(x.lastAt) },
            ]}
          />
        </Card>
      ) : (
        <div className="stack">
          {o.templates.map((t) => (
            <Card key={t.id} title={<>{t.name.en} <span className="small faint">{t.name.es}</span></>}
              aside={<>
                <Badge tone={t.uses ? "info" : "neutral"}>{t.uses} {t.uses === 1 ? "business" : "businesses"}</Badge>
                <Button small onClick={() => setEditing(t)}>Edit</Button>
                <Button small onClick={async () => { const r = await scall<STemplate>("POST", `/templates/${t.id}/duplicate`); if (r.kind !== "ok") return toast(serr(r)); toast("Duplicated."); reload(); }}>Duplicate</Button>
                <Button small onClick={() => download(`/templates/${t.id}/export`, `producto-${slug(t.name.es)}.json`).catch((e) => toast(e.message))}>Export file</Button>
                {!t.uses && <ConfirmButton label="Delete" confirm="Delete product" onConfirm={async () => { const r = await scall("DELETE", `/templates/${t.id}`); if (r.kind !== "ok") return toast(serr(r)); toast("Product deleted."); reload(); }} />}
              </>}>
              <div className="stack-sm">
                {t.description.en && <p className="small muted">{t.description.en}</p>}
                <div className="row wrap">{t.fields.map((f) => <Badge key={f.key}>{f.label.en} · {TYPE_LABEL[f.type]}{f.unit ? ` (${f.unit})` : ""}{f.required ? " *" : ""}</Badge>)}</div>
              </div>
            </Card>
          ))}
        </div>
      )}
      {adding && <AddToBusiness o={o} onClose={() => setAdding(false)} />}
      {editing && <TemplateModal o={o} template={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setTab("products"); reload(); }} />}
    </Page>
  );
}

function AddToBusiness({ o, onClose, clientId }: { o: Overview; onClose: () => void; clientId?: string }) {
  const [biz, setBiz] = useState(clientId ?? o.businesses[0]?.id ?? "");
  const [tpl, setTpl] = useState(o.templates[0]?.id ?? "");
  const [on, setOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const r = await scall<SSheet>("POST", "/sheets", { clientId: biz, templateId: tpl, enabled: on });
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    toast(on ? "Added and switched on. The business sees it in its portal." : "Added. Switch it on when it is ready.");
    navigate(`sheets/${r.data.id}`);
  };
  return (
    <Modal open title="Add a product to a business" onClose={onClose}
      footer={<><Button kind="ghost" onClick={onClose}>Cancel</Button><Button kind="primary" busy={busy} disabled={!biz || !tpl} onClick={save}>Add sheet</Button></>}>
      <div className="stack">
        {!clientId && <Field label="Business"><Select id="sh-biz" value={biz} onChange={setBiz} options={o.businesses.map((b) => ({ value: b.id, label: b.name || b.id }))} /></Field>}
        <Field label="Product" hint="The business gets its own copy of the columns, which you can change later for this business only.">
          <Select id="sh-tpl" value={tpl} onChange={setTpl} options={o.templates.map((t) => ({ value: t.id, label: t.name.en }))} />
        </Field>
        <label className="row"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /><span>Switch it on now (the business sees it in its portal)</span></label>
      </div>
    </Modal>
  );
}

// ---------- products ----------

function TemplateModal({ o, template, onClose, onSaved }: { o: Overview; template: STemplate | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState<L>(template?.name ?? { es: "", en: "" });
  const [desc, setDesc] = useState<L>(template?.description ?? { es: "", en: "" });
  const [instr, setInstr] = useState<L>(template?.instructions ?? { es: "", en: "" });
  const [icon, setIcon] = useState(template?.icon ?? "table");
  const [fields, setFields] = useState<SField[]>(template?.fields ?? [{ key: "", label: { es: "", en: "" }, type: "text", required: true }]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const body = { name, description: desc, instructions: instr, icon, fields };
    const r = template ? await scall<STemplate>("PUT", `/templates/${template.id}`, body) : await scall<STemplate>("POST", "/templates", body);
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    toast(template ? "Product saved. Businesses that already have it keep their own columns." : "Product created.");
    onSaved();
  };
  return (
    <Modal open title={template ? `Edit ${template.name.en}` : "New product"} onClose={onClose}
      footer={<><Button kind="ghost" onClick={onClose}>Cancel</Button><Button kind="primary" busy={busy} onClick={save}>{template ? "Save product" : "Create product"}</Button></>}>
      <div className="stack">
        <div className="grid-2">
          <Field label="Name (Spanish)"><Input id="tp-name-es" value={name.es} onChange={(v) => setName({ ...name, es: v })} placeholder="Entradas de género (kg)" /></Field>
          <Field label="Name (English)"><Input id="tp-name-en" value={name.en} onChange={(v) => setName({ ...name, en: v })} placeholder="Stock in by weight" /></Field>
          <Field label="What it is for (Spanish)"><TextArea id="tp-desc-es" rows={2} value={desc.es} onChange={(v) => setDesc({ ...desc, es: v })} /></Field>
          <Field label="What it is for (English)"><TextArea id="tp-desc-en" rows={2} value={desc.en} onChange={(v) => setDesc({ ...desc, en: v })} /></Field>
        </div>
        <Field label="How the assistant should use it" hint="For example: one row per product from a delivery note. Written in English or Spanish; the assistant reads it on every message.">
          <TextArea id="tp-instr" rows={3} value={instr.en || instr.es} onChange={(v) => setInstr({ es: v, en: v })} />
        </Field>
        <Field label="Icon"><Select id="tp-icon" value={icon} onChange={setIcon} options={o.icons} /></Field>
        <FieldsEditor fields={fields} onChange={setFields} o={o} />
      </div>
    </Modal>
  );
}

/** Edit columns: names in both languages, type, unit, options, required, the month date, a hint for the AI. */
function FieldsEditor({ fields, onChange, o }: { fields: SField[]; onChange: (f: SField[]) => void; o: Overview }) {
  const set = (i: number, patch: Partial<SField>) => onChange(fields.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const move = (i: number, d: number) => { const a = [...fields]; const [x] = a.splice(i, 1); a.splice(i + d, 0, x); onChange(a); };
  const optionsText = (f: SField) => (f.options ?? []).map((op) => (op.label.en && op.label.en !== op.label.es ? `${op.label.es} | ${op.label.en}` : op.label.es)).join("\n");
  const readOptions = (f: SField, text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean).map((line) => {
    const [es, en] = line.split("|").map((x) => x.trim());
    const prev = f.options?.find((op) => fold(op.label.es) === fold(es));
    return { id: prev?.id ?? "", label: { es, en: en || es } };
  });
  return (
    <div className="stack-sm">
      <span className="field-label">Columns</span>
      {fields.map((f, i) => (
        <div className="loy-box stack-sm" key={i}>
          <div className="grid-2">
            <Field label="Name (Spanish)"><Input id={`fd-es-${i}`} value={f.label.es} onChange={(v) => set(i, { label: { ...f.label, es: v } })} placeholder="Coste total" /></Field>
            <Field label="Name (English)"><Input id={`fd-en-${i}`} value={f.label.en} onChange={(v) => set(i, { label: { ...f.label, en: v } })} placeholder="Total cost" /></Field>
            <Field label="Type"><Select id={`fd-type-${i}`} value={f.type} onChange={(v: FieldType) => set(i, { type: v })} options={o.types.map((t) => ({ value: t, label: TYPE_LABEL[t] }))} /></Field>
            {f.type === "quantity" && <Field label="Unit"><Select id={`fd-unit-${i}`} value={f.unit ?? "kg"} onChange={(v) => set(i, { unit: v })} options={o.units} /></Field>}
            {(f.type === "number" || f.type === "quantity") && <Field label="Decimals"><Input id={`fd-dec-${i}`} type="number" min={0} step={1} value={f.decimals ?? (f.type === "quantity" ? 3 : 2)} onChange={(v) => set(i, { decimals: Number(v) })} /></Field>}
            <Field label="Help for the assistant (optional)"><Input id={`fd-hint-${i}`} value={f.hint?.en ?? ""} onChange={(v) => set(i, { hint: { es: v, en: v } })} placeholder="e.g. what was paid, tax included" /></Field>
          </div>
          {f.type === "select" && (
            <Field label="Options, one per line" hint='Spanish | English, e.g. "Alquiler | Rent". Rows keep their option when you rename it.'>
              <TextArea id={`fd-opt-${i}`} rows={4} value={optionsText(f)} onChange={(v) => set(i, { options: readOptions(f, v) })} />
            </Field>
          )}
          <div className="row wrap">
            <label className="row"><input type="checkbox" checked={!!f.required} onChange={(e) => set(i, { required: e.target.checked })} /><span className="small">Required</span></label>
            {f.type === "date" && <label className="row"><input type="checkbox" checked={!!f.month} onChange={(e) => onChange(fields.map((x, j) => (x.type === "date" ? { ...x, month: j === i ? e.target.checked : false } : x)))} /><span className="small">Splits the sheet into months</span></label>}
            <span style={{ flex: 1 }} />
            <Button small kind="ghost" disabled={i === 0} onClick={() => move(i, -1)}>Up</Button>
            <Button small kind="ghost" disabled={i === fields.length - 1} onClick={() => move(i, 1)}>Down</Button>
            <Button small kind="ghost" disabled={fields.length <= 1} onClick={() => onChange(fields.filter((_, j) => j !== i))}>Remove</Button>
          </div>
        </div>
      ))}
      <div><Button small onClick={() => onChange([...fields, { key: "", label: { es: "", en: "" }, type: "text" }])}>Add column</Button></div>
    </div>
  );
}

// ---------- one business's sheet ----------

function SheetScreen({ id }: { id: string }) {
  const [ov] = useOverview();
  const [s, setS] = useState<Load<SheetData>>({ state: "loading" });
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const seq = useRef(0);
  const load = useCallback(() => {
    const n = ++seq.current;
    void scall<SheetData>("GET", `/sheets/${id}?month=${encodeURIComponent(month)}`).then((r) => {
      if (n !== seq.current) return;
      setS(r.kind === "ok" ? { state: "ok", data: r.data } : { state: "error", message: serr(r) });
    });
  }, [id, month]);
  useEffect(load, [load]);

  if (s.state === "loading" || ov.state === "loading") return <Page title="Sheet"><Loading /></Page>;
  if (s.state === "error") return <Page title="Sheet"><Empty action={<Button onClick={() => navigate("sheets")}>Back to Hojas</Button>}>{s.message}</Empty></Page>;
  if (ov.state === "error") return <Page title="Sheet"><Empty>{ov.message}</Empty></Page>;
  const d = s.data, o = ov.data, sh = d.sheet;
  const biz = o.businesses.find((b) => b.id === sh.clientId);
  return (
    <Page
      title={sh.name.en}
      intro={<>{biz?.name ?? "Business"}: {sh.count} rows. <Badge tone={sh.enabled ? "good" : "neutral"}>{sh.enabled ? "On in the portal" : "Off"}</Badge></>}
      actions={<><Button kind="ghost" onClick={() => navigate("sheets")}>All sheets</Button><Button onClick={() => navigate(`business/${sh.clientId}`)}>Open business</Button></>}
    >
      <div className="stack">
        <SettingsCard sheet={sh} o={o} onSaved={load} />
        <DataCard data={d} month={month} setMonth={setMonth} onChanged={load} bizName={biz?.name ?? ""} />
        <AssistantCard data={d} onChanged={load} />
        <ColumnsCard sheet={sh} o={o} onSaved={load} />
        <Card title="Remove this sheet">
          <div className="row wrap">
            <p className="small muted" style={{ flex: 1 }}>Deletes the sheet, its rows, its chat and its receipt photos for this business. Download a JSON backup first if you may want it back.</p>
            <ConfirmButton label="Remove sheet" confirm="Remove sheet and its data" onConfirm={async () => { const r = await scall("DELETE", `/sheets/${sh.id}`); if (r.kind !== "ok") return toast(serr(r)); toast("Sheet removed."); navigate("sheets"); }} />
          </div>
        </Card>
      </div>
    </Page>
  );
}

function SettingsCard({ sheet, o, onSaved }: { sheet: SSheet; o: Overview; onSaved: () => void }) {
  const [name, setName] = useState<L>(sheet.name);
  const [currency, setCurrency] = useState(sheet.currency);
  const [provider, setProvider] = useState(sheet.ai?.provider ?? "auto");
  const [model, setModel] = useState(sheet.ai?.model ?? "");
  const [natural, setNatural] = useState(sheet.voice?.natural !== false);
  const [instr, setInstr] = useState(sheet.instructions?.en || sheet.instructions?.es || "");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setModels([]); if (provider !== "auto") void providerModels(provider).then(setModels); }, [provider]);
  const put = async (body: unknown, msg: string) => {
    setBusy(true);
    const r = await scall<SSheet>("PUT", `/sheets/${sheet.id}`, body);
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    toast(msg); onSaved();
  };
  const configured = o.providers.filter((p) => p.configured);
  return (
    <Card title="Settings" aside={<Badge tone={sheet.enabled ? "good" : "neutral"}>{sheet.enabled ? "On" : "Off"}</Badge>}>
      <div className="stack">
        <div className="loy-box">
          <label className="row"><input type="checkbox" checked={sheet.enabled} disabled={busy} onChange={() => void put({ enabled: !sheet.enabled }, sheet.enabled ? "Switched off. The business no longer sees it." : "Switched on. The business sees it in its portal.")} />
            <span className="strong">Show this sheet in the business's portal</span></label>
        </div>
        <div className="grid-2">
          <Field label="Name (Spanish)"><Input id="ss-name-es" value={name.es} onChange={(v) => setName({ ...name, es: v })} /></Field>
          <Field label="Name (English)"><Input id="ss-name-en" value={name.en} onChange={(v) => setName({ ...name, en: v })} /></Field>
          <Field label="AI provider" hint="Auto uses the free providers first, in your order. Pin one to control what this business uses (and costs).">
            <Select id="ss-prov" value={provider} onChange={(v) => { setProvider(v); setModel(""); }} options={[{ value: "auto", label: "Auto, free first" }, ...configured.map((p) => ({ value: p.id, label: `${p.label}${p.paid ? " (paid)" : ""}` }))]} />
          </Field>
          <Field label="Model" hint={provider === "auto" ? "Pick a provider to choose a model." : "Tried first; the provider's other models follow if it fails."}>
            <input className="input" id="ss-model" list="ss-models" value={model} disabled={provider === "auto"} placeholder={provider === "auto" ? "" : "Default for this provider"} onChange={(e) => setModel(e.target.value)} />
            <datalist id="ss-models">{models.map((m) => <option key={m} value={m} />)}</datalist>
          </Field>
          <Field label="Currency"><Select id="ss-cur" value={currency} onChange={setCurrency} options={CURRENCIES} /></Field>
          <Field label="Voice of the replies">
            <Select id="ss-voice" value={natural ? "natural" : "device"} onChange={(v) => setNatural(v === "natural")} options={[{ value: "natural", label: "Natural voice (free first, via OpenRouter)" }, { value: "device", label: "The phone's own voice (free)" }]} />
          </Field>
        </div>
        <Field label="How the assistant should use this sheet" hint="Read on every message, e.g. one row per product from a delivery note.">
          <TextArea id="ss-instr" rows={3} value={instr} onChange={setInstr} />
        </Field>
        <div className="row wrap"><Button kind="primary" busy={busy} onClick={() => void put({ name, currency, ai: { provider, model }, voice: { natural }, instructions: { es: instr, en: instr } }, "Settings saved.")}>Save settings</Button></div>
      </div>
    </Card>
  );
}

function ColumnsCard({ sheet, o, onSaved }: { sheet: SSheet; o: Overview; onSaved: () => void }) {
  const [fields, setFields] = useState<SField[]>(sheet.fields);
  const [busy, setBusy] = useState(false);
  useEffect(() => setFields(sheet.fields), [sheet.fields]);
  const dirty = JSON.stringify(fields) !== JSON.stringify(sheet.fields);
  const save = async () => {
    setBusy(true);
    const r = await scall<SSheet>("PUT", `/sheets/${sheet.id}`, { fields });
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    toast("Columns saved for this business."); onSaved();
  };
  return (
    <Card title="Columns for this business" aside={<Button kind="primary" small disabled={!dirty} busy={busy} onClick={save}>Save columns</Button>}>
      <p className="small muted">Changes here only affect this business. A removed column keeps its values hidden; add it back with the same name and they return.</p>
      <FieldsEditor fields={fields} onChange={setFields} o={o} />
    </Card>
  );
}

function DataCard({ data, month, setMonth, onChanged, bizName }: { data: SheetData; month: string; setMonth: (m: string) => void; onChanged: () => void; bizName: string }) {
  const sh = data.sheet;
  const [edit, setEdit] = useState<SRow | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const base = `${slug(sh.name.es)}-${slug(bizName)}-${month || "todo"}`;
  const exp = (fmt: string) => download(`/sheets/${sh.id}/export?format=${fmt}&month=${month || "all"}`, `${base}.${fmt}`).catch((e) => toast(e.message));
  const undo = async () => { const r = await scall<{ undone: string }>("POST", `/sheets/${sh.id}/undo`); if (r.kind !== "ok") return toast(serr(r)); toast(`Undone: ${r.data.undone}`); onChanged(); };
  const sums = sh.fields.filter((f) => f.key in data.summary.sums);
  return (
    <Card title="Data" aside={<>
      <Select id="sd-month" value={month} onChange={setMonth} options={[{ value: "", label: "All months" }, ...data.months.map((m) => ({ value: m, label: fmtMonth(m) }))]} />
      {data.undo && <Button small onClick={undo} title={`Undo: ${data.undo.label}`}>Undo</Button>}
      <Button small onClick={() => setImporting(true)}>Import</Button>
      <Button small onClick={() => void exp("xlsx")}>Excel</Button>
      <Button small onClick={() => void exp("csv")}>CSV</Button>
      <Button small onClick={() => void exp("ods")}>ODS</Button>
      <Button small onClick={() => void exp("json")}>JSON backup</Button>
      <Button small kind="primary" onClick={() => setEdit("new")}>Add row</Button>
    </>}>
      <div className="stack">
        <Stats>
          <Stat label={month ? fmtMonth(month) : "All months"} value={data.summary.count} sub="rows" />
          {sums.slice(0, 3).map((f) => <Stat key={f.key} label={f.label.en} value={f.type === "money" || f.type === "total" ? fmtMoney(data.summary.sums[f.key], sh.currency) : `${data.summary.sums[f.key]}${f.unit ? " " + f.unit : ""}`} />)}
        </Stats>
        <Table
          rows={data.rows}
          rowKey={(r) => r.id}
          onRow={(r) => setEdit(r)}
          empty={month ? `No rows in ${fmtMonth(month)}.` : "No rows yet."}
          cols={[
            { label: "#", num: true, width: "48px", render: (r) => r.n },
            ...sh.fields.map((f) => ({ label: f.label.en, num: ["number", "quantity", "money", "total"].includes(f.type), render: (r: SRow) => show(f, r.values[f.key], sh.currency) })),
            { label: "Photo", render: (r: SRow) => (r.hasPhoto ? "Yes" : "") },
          ]}
        />
      </div>
      {edit && <RowModal sheet={sh} row={edit === "new" ? null : edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); onChanged(); }} />}
      {importing && <ImportModal sheet={sh} onClose={() => setImporting(false)} onDone={() => { setImporting(false); onChanged(); }} />}
    </Card>
  );
}

function RowModal({ sheet, row, onClose, onSaved }: { sheet: SSheet; row: SRow | null; onClose: () => void; onSaved: () => void }) {
  const [vals, setVals] = useState<Record<string, string | boolean>>(() => Object.fromEntries(sheet.fields.map((f) => [f.key, f.type === "check" ? !!row?.values[f.key] : toInput(f, row?.values[f.key])])));
  const [busy, setBusy] = useState(false);
  const [photo, setPhoto] = useState("");
  useEffect(() => { let url = ""; if (row?.hasPhoto) void photoUrl(sheet.id, row.id).then((u) => { url = u; setPhoto(u); }); return () => { if (url) URL.revokeObjectURL(url); }; }, [row?.id]);
  const editable = sheet.fields.filter((f) => f.type !== "items" && f.type !== "tax");
  const save = async () => {
    setBusy(true);
    const values = Object.fromEntries(editable.map((f) => [f.key, vals[f.key]]));
    const r = row ? await scall("PATCH", `/sheets/${sheet.id}/rows/${row.id}`, { values }) : await scall("POST", `/sheets/${sheet.id}/rows`, { values });
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    toast(row ? `Row ${row.n} saved.` : "Row added."); onSaved();
  };
  const del = async () => { if (!row) return; const r = await scall("DELETE", `/sheets/${sheet.id}/rows/${row.id}`); if (r.kind !== "ok") return toast(serr(r)); toast(`Row ${row.n} deleted. Undo is in the Data card.`); onSaved(); };
  return (
    <Modal open title={row ? `Row ${row.n}` : "New row"} onClose={onClose}
      footer={<>{row && <ConfirmButton label="Delete row" confirm="Delete" onConfirm={() => void del()} />}<span style={{ flex: 1 }} /><Button kind="ghost" onClick={onClose}>Cancel</Button><Button kind="primary" busy={busy} onClick={save}>Save</Button></>}>
      <div className="stack">
        <div className="grid-2">
          {sheet.fields.map((f) => {
            const id = `rw-${f.key}`, label = `${f.label.en}${f.unit ? ` (${f.unit})` : ""}${f.required ? " *" : ""}`;
            if (f.type === "items" || f.type === "tax") return <Field key={f.key} label={f.label.en}><span className="small muted">{show(f, row?.values[f.key], sheet.currency) || "—"}</span></Field>;
            if (f.type === "check") return <label key={f.key} className="row"><input type="checkbox" checked={!!vals[f.key]} onChange={(e) => setVals({ ...vals, [f.key]: e.target.checked })} /><span>{f.label.en}</span></label>;
            if (f.type === "select") return <Field key={f.key} label={label}><Select id={id} value={String(vals[f.key] ?? "")} onChange={(v) => setVals({ ...vals, [f.key]: v })} options={[{ value: "", label: "—" }, ...(f.options ?? []).map((op) => ({ value: op.id, label: op.label.en }))]} /></Field>;
            return <Field key={f.key} label={label}><Input id={id} type={f.type === "date" ? "date" : "text"} value={String(vals[f.key] ?? "")} onChange={(v) => setVals({ ...vals, [f.key]: v })} /></Field>;
          })}
        </div>
        {photo && <a href={photo} target="_blank" rel="noopener"><img src={photo} alt="Receipt photo" style={{ maxWidth: 220, borderRadius: 10 }} /></a>}
      </div>
    </Modal>
  );
}

function ImportModal({ sheet, onClose, onDone }: { sheet: SSheet; onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<{ name: string; data: string } | null>(null);
  const [pre, setPre] = useState<ImportPreview | null>(null);
  const [mapping, setMapping] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const pick = async (f?: File) => {
    if (!f) return;
    const data = await fileBase64(f);
    setFile({ name: f.name, data }); setBusy(true);
    const r = await scall<ImportPreview>("POST", `/sheets/${sheet.id}/import/preview`, { name: f.name, data });
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    setPre(r.data); setMapping(r.data.mapping);
  };
  const go = async () => {
    if (!file) return;
    setBusy(true);
    const r = await scall<{ added: number; skipped: { line: number; error: string }[] }>("POST", `/sheets/${sheet.id}/import`, { ...file, mapping });
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    toast(`Imported ${r.data.added} rows${r.data.skipped.length ? `, skipped ${r.data.skipped.length}` : ""}. Undo is in the Data card.`);
    onDone();
  };
  return (
    <Modal open title="Import rows" onClose={onClose}
      footer={<><Button kind="ghost" onClick={onClose}>Cancel</Button><Button kind="primary" busy={busy} disabled={!pre} onClick={go}>Import</Button></>}>
      <div className="stack">
        <Field label="File" hint="CSV, Excel (.xlsx), OpenDocument (.ods), or a JSON backup from Hojas. The first row must be the column names.">
          <input className="input" type="file" accept=".csv,.xlsx,.ods,.json,.tsv,.txt" onChange={(e) => void pick(e.target.files?.[0])} />
        </Field>
        {pre && pre.backup && <p className="small">A Hojas backup with {pre.count} rows: columns match by name. {pre.valid} rows are ready to import.</p>}
        {pre && !pre.backup && (
          <>
            <p className="small muted">{pre.count} rows found. Choose which file column fills each sheet column.</p>
            <div className="grid-2">
              {sheet.fields.filter((f) => f.type !== "items" && f.type !== "tax").map((f) => (
                <Field key={f.key} label={`${f.label.en}${f.required ? " *" : ""}`}>
                  <Select id={`im-${f.key}`} value={String(mapping[f.key] ?? -1)} onChange={(v) => setMapping({ ...mapping, [f.key]: Number(v) })}
                    options={[{ value: "-1", label: "Do not import" }, ...pre.headers.map((h, i) => ({ value: String(i), label: h || `Column ${i + 1}` }))]} />
                </Field>
              ))}
            </div>
          </>
        )}
        {pre && pre.skipped.length > 0 && (
          <div className="loy-box"><span className="small strong">Rows that will be skipped</span>
            {pre.skipped.slice(0, 6).map((x) => <p key={x.line} className="small muted">Line {x.line}: {x.error}</p>)}
          </div>
        )}
      </div>
    </Modal>
  );
}

function AssistantCard({ data, onChanged }: { data: SheetData; onChanged: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    if (!text.trim()) return;
    setBusy(true);
    const r = await scall("POST", `/sheets/${data.sheet.id}/chat`, { text, lang: "es" });
    setBusy(false);
    if (r.kind !== "ok") return toast(serr(r));
    setText(""); onChanged();
  };
  return (
    <Card title="Assistant" aside={data.chat.length ? <ConfirmButton label="Clear chat" confirm="Clear" onConfirm={async () => { await scall("DELETE", `/sheets/${data.sheet.id}/chat`); onChanged(); }} /> : undefined}>
      <div className="stack-sm">
        {data.chat.length === 0 && <p className="small muted">No conversation yet. What the business says to the bookkeeper shows here.</p>}
        {data.chat.slice(-12).map((m) => (
          <div key={m.id} className="loy-box" style={{ marginLeft: m.role === "user" ? 0 : 24 }}>
            <span className="small faint">{m.role === "user" ? (m.voice ? "Business, by voice" : "Business") : "Bookkeeper"}{m.photos ? ` · ${m.photos} photo${m.photos > 1 ? "s" : ""}` : ""} · {day(m.at)}</span>
            <p className="small" style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}>{m.text}</p>
            {m.actions.length > 0 && <p className="small faint" style={{ margin: "4px 0 0" }}>{m.actions.map((a) => `${a.kind} row ${a.ns.join(", ")}`).join("; ")}</p>}
          </div>
        ))}
        <div className="row">
          <input className="input" value={text} placeholder="Try it as the business would: 12 kg de plátano, 18,40" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void ask(); }} />
          <Button kind="primary" busy={busy} onClick={ask}>Send</Button>
        </div>
        <span className="small faint">Messages sent here change this business's sheet, like theirs do. Undo is in the Data card.</span>
      </div>
    </Card>
  );
}

// ---------- the Hojas tab inside one business ----------

export function BusinessSheets({ clientId }: { clientId: string }) {
  const [s, reload] = useOverview();
  const [adding, setAdding] = useState(false);
  if (s.state === "loading") return <Loading />;
  if (s.state === "error") return <Empty action={<Button onClick={reload}>Try again</Button>}>{s.message}</Empty>;
  const mine = s.data.sheets.filter((x) => x.clientId === clientId);
  return (
    <Card title="Hojas" aside={<Button small kind="primary" onClick={() => setAdding(true)}>Add a product</Button>}>
      <Table rows={mine} rowKey={(x) => x.id} onRow={(x) => navigate(`sheets/${x.id}`)}
        empty="This business has no sheets. Add a product: for example stock in by weight, or expenses with receipts."
        cols={[
          { label: "Sheet", render: (x) => <span className="strong">{x.name.en}</span> },
          { label: "Rows", num: true, render: (x) => x.count },
          { label: "AI", render: (x) => (x.ai?.provider && x.ai.provider !== "auto" ? `${x.ai.provider}${x.ai.model ? `: ${x.ai.model}` : ""}` : "Auto, free first") },
          { label: "Status", render: (x) => <Badge tone={x.enabled ? "good" : "neutral"}>{x.enabled ? "On" : "Off"}</Badge> },
        ]} />
      {adding && <AddToBusiness o={s.data} clientId={clientId} onClose={() => setAdding(false)} />}
    </Card>
  );
}
