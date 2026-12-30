// Transaction intelligence (section B): data mapping, kept apart from the components so Vitest can check it. Ported from
// service/static/assets/js/transactions.js, plus scoring (POST /v2/payment, /v2/assess) and the batch upload. Every figure
// shown is read from an API answer; the model facts (L1 threshold, feature names, code tables) come from the committed
// service/models/cascade_config.json, never typed here.
import cascade from "../../../service/models/cascade_config.json";
import {voidReasons} from "./api";

export const PAGE = 50;
export const FILTERS = ["account", "bank", "band", "source", "typology", "format", "currency", "min_amount", "max_amount", "from", "to"] as const;
export type Filters = Partial<Record<(typeof FILTERS)[number], string>>;
export const BANDS = ["allow", "verify", "hold", "block", "shadow_review"];
export const SOURCES = ["live", "assess", "demo_stream"];
export const MOTIFS = ["cycle", "scatter_gather", "pass_through", "fan_in", "fan_out"];
export const CFG_FILE = "service/models/cascade_config.json";
export const L1_THRESHOLD: number = cascade.l1_threshold;
export const FORMATS = Object.keys(cascade.fmt_codes);
export const CURRENCIES = Object.keys(cascade.cur_codes);
export const CSV_MAX_BYTES = 5 * 1024 * 1024; // refused before the file is read
export const BATCH_MAX = 20000; // the server's limit (POST /v2/payments/batch)

const enc = encodeURIComponent;
export const words = (s: unknown) => String(s ?? "").replace(/_/g, " ");
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString("en-US") : "n/a");
export const fixed = (v: unknown, d = 3) => (typeof v === "number" ? v.toFixed(d) : "n/a");
export const money = (v: unknown, cur?: string) => (typeof v === "number" ? v.toLocaleString("en-US", {maximumFractionDigits: 2}) + (cur ? " " + cur : "") : "n/a");
export const txnHref = (id: string) => "#/transactions/" + enc(id);
export const netHref = (bank: string | null | undefined, account: string) => "#/network?" + new URLSearchParams({account, bank: bank ?? ""});
export const payerHref = (bank: string, account: string) => "#/transactions?" + new URLSearchParams({account, bank});
/** "bank:account" as the backend writes it. */
export function split(k: string): [string, string] {
  const i = String(k).indexOf(":");
  return i < 0 ? ["", k] : [k.slice(0, i), k.slice(i + 1)];
}

// ---- list

export const toInput = (t?: string) => (t ? t.replace(" ", "T") : "");
export const fromInput = (v: string) => (v ? v.replace("T", " ") : "");

export type Sort = {key: string; dir: 1 | -1};
/** The columns the server sorts by (its `sort` values). */
export const SORT_COLS = ["time", "amount", "risk"];
export const NEWEST: Sort = {key: "time", dir: -1};
/** New, large or risky first on a first click; a second click flips. */
export const nextSort = (cur: Sort, key: string): Sort => ({key, dir: cur.key === key ? (-cur.dir as 1 | -1) : -1});

export function readQuery(q: URLSearchParams): {f: Filters; sort: Sort; offset: number} {
  const f: Filters = {};
  for (const k of FILTERS) if (q.get(k)) f[k] = q.get(k)!;
  const key = q.get("sort") ?? "";
  return {f, sort: {key: SORT_COLS.includes(key) ? key : "time", dir: q.get("order") === "asc" ? 1 : -1}, offset: Math.max(0, +(q.get("offset") ?? 0) || 0)};
}

export function listPath(f: Filters, s: Sort, offset: number): string {
  return "/v2/transactions?" + new URLSearchParams({...f, sort: s.key, order: s.dir > 0 ? "asc" : "desc", limit: String(PAGE), offset: String(offset)});
}

/** The hash of a search; the filters, the sort and the page offset live in the URL, so a search can be shared and Back works. */
export function searchHash(f: Filters, s: Sort = NEWEST, offset = 0): string {
  const q = new URLSearchParams();
  for (const k of FILTERS) if (f[k]) q.set(k, f[k]!);
  if (s.key !== NEWEST.key || s.dir !== NEWEST.dir) { q.set("sort", s.key); q.set("order", s.dir > 0 ? "asc" : "desc"); }
  if (offset) q.set("offset", String(offset));
  return "#/transactions" + (q.size ? "?" + q : "");
}

/** The filters typed in the form (names as FILTERS), trimmed; empty ones dropped; the date inputs' "T" turned into the API's space. */
export function filtersOf(d: FormData): Filters {
  const f: Filters = {};
  for (const k of FILTERS) {
    const v = String(d.get(k) ?? "").trim();
    if (v) f[k] = k === "from" || k === "to" ? fromInput(v) : v;
  }
  return f;
}

export const pager = (offset: number, shown: number, total: number) => ({
  first: total ? offset + 1 : 0, last: offset + shown, page: Math.floor(offset / PAGE) + 1, pages: Math.max(1, Math.ceil(total / PAGE)), hasNext: offset + shown < total,
});

/** The row's own mark covers the replay; what a demo server was sent through /assess is demonstration data too, as on its alert. */
export const isDemoTxn = (t: any, demoServer: boolean): boolean => !!t.demo || (demoServer && t.source === "assess");

// ---- detail

/** SHAP reason codes as bar rows: `max` is the largest contribution, so `<progress>` shows each one's share. */
export function reasonRows(reasons: any[] | undefined) {
  const rows = (reasons ?? []).map((r) => ({feature: String(r.feature), shown: String(r.display ?? r.value ?? ""), impact: Number(r.impact) || 0}));
  const max = Math.max(1e-9, ...rows.map((r) => Math.abs(r.impact)));
  return rows.map((r) => ({...r, raises: r.impact >= 0, share: Math.abs(r.impact), max}));
}

/** What the server keeps about a live event beyond the payment; other sources do not carry these, so null reads "not available". */
export function liveFacts(t: any): Array<[string, string | null]> {
  const p = t.account_takeover;
  return [["Received", t.received_at ?? null], ["Payment model decision", t.payment_decision ?? null], ["Context band", t.context_band ?? null],
    ["Account-takeover check", p ? `${words(p.decision)} · risk ${fixed(p.risk_score)}${p.raised ? " · raised the final decision" : ""}` : null]];
}

/** A ledger entry's void label ("voided (reason)") when an alert_action_void entry names it, else null. */
export function timelineRows(entries: any[]) {
  const voided = voidReasons(entries);
  return entries.map((e) => ({e, voided: voided.has(e.hash) ? `voided (${voided.get(e.hash)})` : null}));
}

// ---- scoring

export type Stage = {k: string; label: string; value: string; note: string};
/**
 * The cascade's stages for one scored payment (the `payment` object of POST /v2/payment or of /v2/assess): which scores the
 * answer holds, in the order the engine computes them. A stage the payment never reached (an L1 exit skips L2) says so.
 */
export function cascadeStages(p: any): Stage[] {
  const l1 = p.layer_exit === "L1";
  const out: Stage[] = [
    {k: "l1", label: "L1 gatekeeper", value: fixed(p.l1_score, 4), note: `${l1 ? "below" : "at or above"} ${fixed(L1_THRESHOLD, 3)}: ${l1 ? "approved at L1" : "escalated to L2"}`},
    {k: "xgb", label: "L2 XGBoost", value: l1 ? "not run" : fixed(p.l2_xgb, 4), note: l1 ? "payment exited at L1" : "tree model; its SHAP values give the reason codes"},
    {k: "lgbm", label: "L2 LightGBM", value: l1 ? "not run" : fixed(p.l2_lgbm, 4), note: l1 ? "payment exited at L1" : "second tree model"},
  ];
  if (typeof p.cascade_risk === "number") out.push({k: "cascade", label: "Cascade risk", value: fixed(p.cascade_risk, 4), note: "before calibration and hardening"});
  if (typeof p.format_free_risk === "number") out.push({k: "free", label: "Format-free risk", value: fixed(p.format_free_risk, 4), note: "hardening model that ignores the payment format"});
  if (typeof p.pair_risk === "number") out.push({k: "pair", label: "Pair risk", value: fixed(p.pair_risk, 4), note: "same payer and payee in 24 h (structuring defence)"});
  out.push({k: "served", label: "Served risk", value: fixed(p.risk, 4), note: `${p.band ?? "n/a"} band: ${p.decision ?? "n/a"}${typeof p.latency_ms === "number" ? ` · ${p.latency_ms} ms` : ""}`});
  return out;
}

const CODES = {fmt_code: invert(cascade.fmt_codes), cur_code: invert(cascade.cur_codes)} as Record<string, Record<number, string>>;
function invert(m: Record<string, number>) { return Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k])); }
/** The live-path features of a scored payment, in the model's own order, the format and currency codes spelled out. */
export function featureRows(features: Record<string, unknown> | null | undefined): Array<[string, string]> {
  if (!features) return [];
  const known = cascade.features.filter((k) => k in features), extra = Object.keys(features).filter((k) => !cascade.features.includes(k));
  return [...known, ...extra].map((k) => {
    const v = features[k];
    const code = typeof v === "number" ? CODES[k]?.[v] : undefined;
    return [k, code ?? (v == null ? "none" : typeof v === "number" ? String(Number(v.toFixed(4))) : String(v))];
  });
}

export type ScoreBody = {timestamp: string; from_bank: string; from_account: string; to_bank: string; to_account: string; amount_paid: number; payment_currency: string; payment_format: string};
/** The request body from the form, or the sentence saying what is missing. The server validates the rest (formats, time, size). */
export function scoreBody(d: FormData): {body?: ScoreBody; error?: string} {
  const s = (k: string) => String(d.get(k) ?? "").trim();
  for (const [k, label] of [["timestamp", "Time"], ["from_bank", "Payer bank"], ["from_account", "Payer account"], ["to_bank", "Payee bank"], ["to_account", "Payee account"]]) {
    if (!s(k)) return {error: `${label} is needed.`};
  }
  const amount = Number(s("amount_paid"));
  if (!(amount > 0) || !Number.isFinite(amount)) return {error: "Amount must be a number above 0."};
  return {body: {timestamp: s("timestamp").replace("T", " "), from_bank: s("from_bank"), from_account: s("from_account"), to_bank: s("to_bank"), to_account: s("to_account"),
    amount_paid: amount, payment_currency: s("payment_currency"), payment_format: s("payment_format")}};
}

export const MESSAGE_MAX = 5000; // AssessIn.message
/** Session signals POST /v2/assess takes (SessionIn in inputs.rs): yes or no, then numbers of 0 or more. */
export const SESSION_FLAGS: Array<[string, string]> = [["remote_access_app", "Remote access app running"], ["screen_share", "Screen being shared"], ["on_call", "On a phone call"],
  ["video_call", "On a video call"], ["payee_pasted", "Payee details pasted in"], ["typing_anomaly", "Typing does not match the customer"]];
export const SESSION_NUMBERS: Array<[string, string]> = [["call_minutes", "Call length (minutes)"], ["hesitation_s", "Hesitation before confirming (seconds)"],
  ["app_hidden_s", "Bank app in the background (seconds)"], ["sim_swap_hours", "Hours since the last SIM swap"]];
/** The optional part of an assess body: message, consent and session, each only when given; or what is wrong. */
export function assessSignals(d: FormData): {body?: Record<string, unknown>; error?: string} {
  const s = (k: string) => String(d.get(k) ?? "").trim();
  const body: Record<string, unknown> = {}, session: Record<string, unknown> = {};
  const message = s("message");
  if (message.length > MESSAGE_MAX) return {error: `The message can have at most ${num(MESSAGE_MAX)} characters.`};
  if (message && !d.get("consent")) return {error: "The server ignores a message without the payer's consent: tick the consent or clear the message."};
  if (message) { body.message = message; body.consent = true; }
  for (const [k] of SESSION_FLAGS) if (d.get(k)) session[k] = true;
  for (const [k, label] of SESSION_NUMBERS) {
    if (!s(k)) continue;
    const n = Number(s(k));
    if (!(n >= 0) || !Number.isFinite(n)) return {error: `${label} must be a number of 0 or more.`};
    session[k] = n;
  }
  if (Object.keys(session).length) body.session = session;
  return {body};
}

/** The form's default time: now, UTC, to the minute, in the format the engine reads. */
export const nowStamp = (d = new Date()) => d.toISOString().slice(0, 16).replace("T", " ");

// ---- batch upload

export const CSV_COLUMNS = ["timestamp", "from_bank", "from_account", "to_bank", "to_account", "amount_paid", "payment_currency", "payment_format"];

const KNOWN = new Set([...CSV_COLUMNS, "receiving_currency"]);

/** Rows of a CSV (quoted fields, doubled quotes and CRLF handled); blank lines are skipped. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

/** A CSV with a header row of the API's field names (receiving_currency is optional) -> the batch request body, or what is wrong. */
export function batchPayments(text: string): {payments?: Array<Record<string, string | number>>; error?: string} {
  const [head, ...rows] = csvRows(text.replace(/^﻿/, ""));
  if (!head) return {error: "The file is empty."};
  const cols = head.map((h) => h.trim());
  const dup = cols.find((c, i) => cols.indexOf(c) !== i);
  if (dup !== undefined) return {error: `The header row repeats the column "${dup}".`};
  const missing = CSV_COLUMNS.filter((c) => !cols.includes(c));
  if (missing.length) return {error: `The header row is missing: ${missing.join(", ")}.`};
  if (!rows.length) return {error: "The file has a header row but no payment."};
  if (rows.length > BATCH_MAX) return {error: `At most ${num(BATCH_MAX)} payments per upload; this file has ${num(rows.length)}.`};
  const payments: Array<Record<string, string | number>> = [];
  for (const [i, r] of rows.entries()) {
    const o: Record<string, string | number> = {};
    cols.forEach((c, j) => { if (!KNOWN.has(c)) return; const v = (r[j] ?? "").trim(); if (v !== "") o[c] = c === "amount_paid" ? Number(v) : v; });
    if (!(Number(o.amount_paid) > 0)) return {error: `Row ${i + 2}: amount_paid must be a number above 0.`};
    payments.push(o);
  }
  return {payments};
}
