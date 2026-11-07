// Types and fetch helpers for Hojas (owner scope: /api/studio/sheets/..., see server/sheets-routes.mjs).
import { call, readToken, type Result } from "./studio-api";

export type Lang = "es" | "en";
export type L = { es: string; en: string };
export type FieldType = "text" | "number" | "quantity" | "money" | "date" | "select" | "check" | "items" | "tax" | "total";
export interface SOption { id: string; label: L }
export interface SField {
  key: string; label: L; type: FieldType; required?: boolean; hint?: L;
  unit?: string; decimals?: number; options?: SOption[]; month?: boolean; sum?: boolean;
}
export interface STemplate {
  id: string; builtin: string | null; name: L; description: L; instructions: L; icon: string; fields: SField[];
  uses: number; createdAt?: string; updatedAt?: string;
}
export interface SAi { provider: string; model: string }
export interface SSheet {
  id: string; clientId: string; templateId: string; name: L; icon: string; fields: SField[]; enabled: boolean;
  currency: string; voice: { natural: boolean }; count: number;
  ai?: SAi; instructions?: L; migratedFrom?: string | null; createdAt?: string; updatedAt?: string;
  clientName?: string; lastAt?: string;
}
export interface SProvider { id: string; label: string; paid: boolean; configured: boolean }
export interface Overview {
  templates: STemplate[]; sheets: SSheet[]; businesses: { id: string; name: string; aiProvider: string }[];
  providers: SProvider[]; types: FieldType[]; units: string[]; icons: string[]; voice: boolean;
}
export type Value = string | number | boolean | null | { name: string; qty: number; priceCents: number }[] | { rate: number; cents: number | null; included: boolean };
export interface SRow { id: string; n: number; values: Record<string, Value>; hasPhoto: boolean; source: string; by: string; createdAt: string; updatedAt: string }
export interface SSummary { count: number; sums: Record<string, number>; by: Record<string, { id: string; cents: number }[]>; main: string | null }
export interface SChat { id: string; role: "user" | "assistant"; text: string; photos: number; actions: { kind: string; ids: string[]; ns: number[]; cents: number | null }[]; voice: boolean; error: boolean; at: string }
export interface SheetData { sheet: SSheet; rows: SRow[]; months: string[]; month: string; summary: SSummary; undo: { label: string; at: string } | null; chat: SChat[]; voice: boolean }
export interface ImportPreview { headers: string[]; sample: unknown[][]; mapping: Record<string, number>; count: number; valid: number; skipped: { line: number; error: string }[]; backup: boolean }

export const scall = <T,>(method: string, path: string, body?: unknown): Promise<Result<T>> => call<T>(method, "/sheets" + path, body);

export const serr = (r: Exclude<Result<unknown>, { kind: "ok" }>) =>
  r.kind === "error" ? r.message : r.kind === "auth" ? "Please sign in again." : "The server is not reachable. Check it is running and try again.";

export const TYPE_LABEL: Record<FieldType, string> = {
  text: "Text", number: "Number", quantity: "Quantity (with unit)", money: "Money", date: "Date",
  select: "List of options", check: "Yes / no", items: "Receipt lines", tax: "Tax (IGIC/VAT)", total: "Total (lines + tax)",
};

export const fmtMoney = (cents: number, currency: string) => {
  try { return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(cents / 100); } catch { return (cents / 100).toFixed(2) + " " + currency; }
};
export const fmtMonth = (m: string) => (m ? new Date(m + "-01T12:00:00").toLocaleDateString("en-GB", { month: "long", year: "numeric" }) : "All months");

/** A stored value as text for the table. */
export function show(f: SField, v: Value | undefined, currency: string): string {
  if (v === null || v === undefined || v === "") return "";
  switch (f.type) {
    case "money": case "total": return fmtMoney(Number(v), currency);
    case "quantity": return `${v} ${f.unit ?? ""}`.trim();
    case "date": return new Date(String(v) + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    case "select": return f.options?.find((o) => o.id === v)?.label.en ?? String(v);
    case "check": return v ? "Yes" : "No";
    case "items": return Array.isArray(v) ? `${v.length} line${v.length === 1 ? "" : "s"}` : "";
    case "tax": return typeof v === "object" && !Array.isArray(v) && v.cents != null ? fmtMoney(v.cents, currency) : "";
    default: return String(v);
  }
}

/** A stored value as what the edit form shows (money in units, not cents). */
export function toInput(f: SField, v: Value | undefined): string {
  if (v === null || v === undefined) return "";
  if (f.type === "money" || f.type === "total") return (Number(v) / 100).toFixed(2);
  if (f.type === "check") return v ? "true" : "";
  if (f.type === "items" || f.type === "tax") return "";
  return String(v);
}

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = {};
  const tok = readToken();
  if (tok) h["x-admin-token"] = tok;
  return h;
}

/** Authenticated download (the admin token travels in a header, so a plain link would not work). */
export async function download(path: string, filename: string) {
  const r = await fetch("/api/studio/sheets" + path, { headers: authHeaders(), credentials: "same-origin" });
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** A receipt photo as a blob URL (same reason: the token cannot go in an <img> link). */
export async function photoUrl(sheetId: string, rowId: string): Promise<string> {
  const r = await fetch(`/api/studio/sheets/sheets/${encodeURIComponent(sheetId)}/photo/${encodeURIComponent(rowId)}`, { headers: authHeaders(), credentials: "same-origin" });
  return r.ok ? URL.createObjectURL(await r.blob()) : "";
}

/** Read a picked file as base64 (what the import endpoints take). */
export const fileBase64 = (file: File) => new Promise<string>((ok, fail) => {
  const fr = new FileReader();
  fr.onload = () => ok(String(fr.result).replace(/^data:[^,]*,/, ""));
  fr.onerror = () => fail(fr.error);
  fr.readAsDataURL(file);
});
export const fileText = (file: File) => file.text();

/** Models a provider offers (the owner picks one per business). */
export async function providerModels(provider: string): Promise<string[]> {
  const r = await call<{ models: (string | { id: string })[] }>("GET", `/settings/ai/models?p=${encodeURIComponent(provider)}`);
  return r.kind === "ok" ? r.data.models.map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean) : [];
}
