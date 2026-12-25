// Investigations (section G) and the template narrative (section H): data mapping and rules, apart from the components so Vitest
// can check them. Ported from service/static/assets/js/investigations.js and assistant.js. Every number shown comes from the API.
import {api, pages, voidedSeqs} from "./api";

export const enc = encodeURIComponent;
export const words = (s: unknown) => String(s ?? "").replace(/_/g, " ");
export const PRIOS = ["critical", "high", "medium", "low"];
export const STAGES = ["open", "in_progress", "pending", "pending_closure", "closed"];

export type Inv = Record<string, any>;
export type Me = {analyst: string; role: string} | null;

export const TABS: Array<[string, string, (c: Inv) => boolean]> = [
  ["open", "Open", (c) => !["pending_closure", "closed"].includes(c.status)],
  ["pending", "Pending close", (c) => c.status === "pending_closure"],
  ["closed", "Closed", (c) => c.status === "closed"],
  ["critical", "Critical", (c) => c.priority === "critical" && c.status !== "closed"],
  ["sla", "SLA at risk or overdue", (c) => ["at_risk", "overdue"].includes(slaOf(c).state)],
  ["all", "All", () => true],
];
export const tabOf = (k: string | null) => TABS.find((t) => t[0] === k) ?? TABS[0];

export const shortTime = (t: unknown) => String(t || "").replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, " UTC");
/** A ledger "YYYY-MM-DD HH:MM" time as ISO, so it sorts with the others. */
export const iso = (t: unknown) => (/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(String(t || "")) ? String(t).replace(" ", "T") + ":00Z" : String(t || ""));

function span(ms: number) {
  const m = Math.round(Math.abs(ms) / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}

/** SLA state from the backend's sla_due: overdue past it, at risk in the last quarter of the window since opening. */
export function slaOf(c: Inv, now = Date.now()): {state: "closed" | "none" | "overdue" | "at_risk" | "due"; label: string} {
  if (c.status === "closed") return {state: "closed", label: "closed"};
  const due = Date.parse(c.sla_due || "");
  if (Number.isNaN(due)) return {state: "none", label: "no SLA"};
  const left = due - now, total = due - Date.parse(c.created_at || "");
  if (left < 0 || c.sla_breached) return {state: "overdue", label: `overdue by ${span(left)}`};
  if (total > 0 && left < total / 4) return {state: "at_risk", label: `at risk: due in ${span(left)}`};
  return {state: "due", label: `due in ${span(left)}`};
}
export const SLA_CLS = {overdue: "p-bad", at_risk: "p-warn", due: "p-ok", closed: "", none: ""};
export const STATUS_CLS: Record<string, string> = {open: "p-info", in_progress: "p-info", pending: "p-warn", pending_closure: "p-warn", closed: "p-ok"};
export const stageOf = (status: string) => Math.max(0, STAGES.indexOf(status)) + 1;

/** The create form's body, or the reason it cannot be sent. */
export function createBody(f: {title: string; priority: string; summary: string; alertIds: string[]}): {body?: Record<string, unknown>; error?: string} {
  const title = f.title.trim(), summary = f.summary.trim();
  if (!title) return {error: "A title is needed."};
  if (!f.alertIds.length) return {error: "Choose at least one alert."};
  const body: Record<string, unknown> = {title, alert_ids: f.alertIds, priority: f.priority};
  if (summary) body.summary = summary;
  return {body};
}

/** Maker-checker close: the requester cannot decide their own closure. Unknown identity (no key, or a key that is not demo) leaves it to the server. */
export function closureGate(inv: Inv, me: Me) {
  const cl = inv.closure || {};
  const isRequester = !!me && cl.requested_by === me.analyst;
  return {closed: inv.status === "closed", pending: inv.status === "pending_closure", isRequester, canReopen: !me || me.role === "supervisor"};
}

/** One POST body per form: only filled fields, SLA as a number. */
export function actionBody(action: string, f: FormData | Record<string, string>): Record<string, unknown> {
  const body: Record<string, unknown> = {action};
  for (const [k, v] of f instanceof FormData ? [...f.entries()] : Object.entries(f)) {
    const t = String(v).trim();
    if (t) body[k] = k === "sla_hours" ? Number(t) : t;
  }
  return body;
}
export const postAction = (id: string, body: Record<string, unknown>) => api(`/v2/investigations/${enc(id)}/actions`, {method: "POST", body});

// ---- the ledger

export type Audit = {entries: any[]; chainValid: boolean; total: number};
/** Every ledger page by the `before` cursor, oldest first. chain_valid is the server's check of the entries appended since its last check. */
export async function fetchAudit(): Promise<Audit> {
  let rows: any[] = [], valid = true, total = 0;
  for await (const page of pages("/v2/audit", (p) => { valid = valid && p.chain_valid === true; total = p.total ?? total; })) rows = page.concat(rows);
  return {entries: rows, chainValid: valid, total};
}
export const CHAIN_NOTE = "Chain check: the entries appended since the last check verified (the server re-hashes only the new entries plus the checked prefix's last hash).";

/** The case's own ledger entries, those of its alerts, and the deletes (which name no case) of files uploaded to it. Entries oldest first. */
export function caseLedger(entries: any[], caseId: string, alertIds: Iterable<string>) {
  const mine = new Set(alertIds);
  const files = new Set<string>();
  return entries.filter((e) => {
    if (e.type === "evidence_upload" && e.case_id === caseId) files.add(e.sha256);
    return e.case_id === caseId || mine.has(e.alert_id) || (e.type === "evidence_delete" && files.has(e.sha256));
  });
}
/** Who made a ledger entry; evidence uploads and deletes name them under their own fields. */
export const actorOf = (e: any): string | undefined => e.analyst || (e.type === "evidence_upload" ? e.uploader : e.type === "evidence_delete" ? e.by : undefined);
/** What a ledger entry records; an AI report's steps are named as such, since a bare "approve" reads as a decision on the case. */
export const entryText = (e: any) => (e.type === "ai_report" ? "AI report: " : "") + words(e.action || e.type);
export const voidLabel = (voided: Map<number, string | undefined>, seq: number) => (voided.has(seq) ? `voided (${voided.get(seq)})` : null);
export {voidedSeqs};

// ---- the merged timeline

const payLine = (p: any, money: (v: unknown, c?: string) => string) => `${money(p.amount_paid, p.payment_currency)} from ${p.from_bank}:${p.from_account} to ${p.to_bank}:${p.to_account}`;
export const detailText = (d: any) => Object.entries(d || {}).filter(([, v]) => v != null && v !== "").map(([k, v]) =>
  `${words(k)}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`).join(" · ");

export type TlEvent = {t: string; kind: string; who: string; text: string; link?: {href: string; label: string}; voided?: string | null};
/** Payments, the alerts' ledger entries, case actions and comments, newest first. */
export function timeline(inv: Inv, alerts: Inv[], txns: Map<string, any>, money: (v: unknown, c?: string) => string): TlEvent[] {
  const ev: TlEvent[] = [];
  const voided = voidedSeqs([...txns.values()].flatMap((d) => d.timeline || []));
  for (const a of alerts) {
    if (a.payment) ev.push({t: iso(a.payment.timestamp), kind: "payment", who: "", text: payLine(a.payment, money), link: {href: `#/transactions/${enc(a.event_id || a.alert_id)}`, label: a.event_id || a.alert_id}});
  }
  for (const d of txns.values()) for (const e of d.timeline || []) {
    ev.push({t: e.at, kind: words(e.type), who: e.analyst || "", text: String(e.decision || e.action || ""),
      link: e.alert_id ? {href: `#/alerts/${enc(e.alert_id)}`, label: e.alert_id} : undefined, voided: voidLabel(voided, e.seq)});
  }
  for (const h of inv.history || []) ev.push({t: h.at, kind: "case: " + words(h.action), who: h.analyst, text: detailText(h.detail)});
  for (const c of inv.comments || []) ev.push({t: c.at, kind: "comment", who: c.analyst, text: c.text});
  return ev.sort((a, b) => (a.t < b.t ? 1 : a.t > b.t ? -1 : 0));
}

/** Account seeds of the case's payments (one per bank:account), for the network excerpt links. */
export function seedAccounts(alerts: Inv[]) {
  const seeds = new Map<string, {bank: string; account: string}>();
  for (const a of alerts) if (a.payment) for (const s of ["from", "to"]) seeds.set(`${a.payment[s + "_bank"]}:${a.payment[s + "_account"]}`, {bank: a.payment[s + "_bank"], account: a.payment[s + "_account"]});
  return [...seeds.values()];
}

// ---- the template narrative (H)

export const TYPE_LABEL: Record<string, string> = {observed_fact: "Fact", model_output: "Model output", rule_finding: "Rule finding",
  interpretation: "Interpretation", analyst_conclusion: "Analyst conclusion"};
export const NOTICE = "Draft — requires analyst review. AI-assisted interpretations are not conclusions.";
export const TEMPLATE_LABEL = "Template-generated, not AI";
export const COMMENT_MAX = 1000;

/** Where a source lives in the workspace: href, label and the in-page focus key ("" when it is another page). */
export function sourceLink(caseId: string, s: Record<string, any>): {href: string; label: string; focus: string} {
  const ws = (f: string) => `#/investigations/${enc(caseId)}?focus=${enc(f)}`;
  switch (s.kind) {
    case "alert": return {href: `#/alerts/${enc(s.id)}`, label: `alert ${s.id}`, focus: ""};
    case "transaction": return {href: `#/transactions/${enc(s.id)}`, label: `txn ${s.id}`, focus: ""};
    case "ledger": return {href: ws(`ledger-${s.seq}`), label: `ledger #${s.seq}`, focus: `ledger-${s.seq}`};
    case "evidence_pack": return {href: ws(`pack-${s.alert_id}`), label: `pack ${String(s.pack_hash).slice(0, 10)}… (${s.alert_id})`, focus: `pack-${s.alert_id}`};
    case "comment": return {href: ws(`comment-${s.index}`), label: `comment ${s.index + 1}`, focus: `comment-${s.index}`};
    default: return {href: "", label: String(s.kind), focus: ""};
  }
}

/** A first text for the analyst to edit: the summary and interpretations, cut to the comment limit. */
export function acceptText(n: Record<string, any>): string {
  const pick = (n.statements || []).filter((s: any) => s.section === "summary" || s.type === "interpretation");
  const head = `Narrative draft accepted after review (${n.generated_by}, digest ${String(n.digest).slice(0, 12)}): `;
  const t = head + pick.map((s: any) => `[${TYPE_LABEL[s.type]}] ${s.text}`).join(" ");
  return t.length > COMMENT_MAX ? t.slice(0, COMMENT_MAX - 1) + "…" : t;
}

/** Statements of one section. */
export const statementsOf = (n: Record<string, any>, sec: string): any[] => (n.statements || []).filter((s: any) => s.section === sec);

/**
 * GET /v2/ai/status, asked only when /openapi.json lists the route (the copilot backend is a separate branch): probing a missing
 * route would log a 404 in the browser console. Null (entry point hidden) when the route is absent or the call fails.
 */
export type AiStatus = {configured?: boolean; [k: string]: unknown};
export async function aiStatus(): Promise<AiStatus | null> {
  try {
    const r = await fetch("/openapi.json", {headers: {accept: "application/json"}, credentials: "same-origin"});
    const spec = r.ok ? JSON.parse(await r.text()) : null;
    if (!spec?.paths?.["/api/v2/ai/status"]) return null;
    return (await api<AiStatus>("/v2/ai/status")) ?? null;
  } catch { return null; }
}
