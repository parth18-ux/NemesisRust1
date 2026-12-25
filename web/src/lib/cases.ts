// Investigations (section G) and the template narrative (section H): data mapping and rules, apart from the components so Vitest
// can check them. Ported from service/static/assets/js/investigations.js and assistant.js. Every number shown comes from the API.
import {api, voidReasons} from "./api";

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

/** The server's bounds on case work (TEXT_MAX and SLA_MAX_HOURS in workflow.rs). */
export const COMMENT_MAX = 1000;
export const SLA_MAX = 2160;
export const SLA_MAX_ERROR = `SLA hours must be a number above 0 and at most ${SLA_MAX}.`;
export const slaHours = (t: string): number | null => { const h = Number(t); return h > 0 && h <= SLA_MAX ? h : null; };

/** The create form's body (names as the fields), or the reason it cannot be sent. */
export function createBody(d: FormData, alertIds: string[]): {body?: Record<string, unknown>; error?: string} {
  const s = (k: string) => String(d.get(k) ?? "").trim();
  const title = s("title"), summary = s("summary"), assignee = s("assignee"), sla = s("sla_hours");
  if (!title) return {error: "A title is needed."};
  if (!alertIds.length) return {error: "Choose at least one alert that is not in an investigation yet."};
  if (summary.length > COMMENT_MAX) return {error: `The summary can have at most ${COMMENT_MAX} characters.`};
  const body: Record<string, unknown> = {title, alert_ids: alertIds, priority: s("priority")};
  if (summary) body.summary = summary;
  if (assignee) body.assignee = assignee;
  if (sla) {
    const h = slaHours(sla);
    if (h === null) return {error: SLA_MAX_ERROR};
    body.sla_hours = h;
  }
  return {body};
}

/** Loaded investigations whose id or title has the text. */
export const searchCases = (rows: Inv[], q: string) => {
  const t = q.trim().toLowerCase();
  return t ? rows.filter((c) => `${c.case_id} ${c.title}`.toLowerCase().includes(t)) : rows;
};

/** Why a known role cannot do case work, or "": writes need an analyst or supervisor key, and only the server knows an unknown one. */
export const roleBlock = (me: Me, what: string) => (!me || me.role === "analyst" || me.role === "supervisor" ? ""
  : `Your role (${me.role}) cannot ${what}; an analyst or supervisor key can.`);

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

/** The server's chain check: true, false (an entry was changed or removed), or null while it has not reached the end of the log. */
export type Audit = {chainValid: boolean | null; checked: number; signed: boolean; total: number};
export async function fetchAudit(): Promise<Audit> {
  const p = await api("/v2/audit?limit=1");
  return {chainValid: p.chain_valid, checked: p.chain_checked, signed: p.chain_signed, total: p.total};
}
export const chainState = (valid: boolean | null) => (valid ? "chain valid" : valid === null ? "chain check not finished" : "chain NOT valid");
export const CHAIN_NOTE = "Chain check: the server checks the hash of every entry and its link to the entry before it.";

/** The page key of a ledger entry: entries of several server processes can share a seq, so the start of the hash is in it. */
export const ledgerKey = (seq: unknown, hash: unknown) => `ledger-${seq}-${String(hash ?? "").slice(0, 8)}`;
/** The row a focus key names. A citation knows only the seq ("ledger-12"): it finds that seq's first row, never seq 1 or 120. */
export const focusSelector = (key: string) => (/^ledger-\d+$/.test(key) ? `[data-focus^="${key}-"]` : `[data-focus="${CSS.escape(key)}"]`);
/** Who made a ledger entry; evidence uploads and deletes name them under their own fields. */
export const actorOf = (e: any): string | undefined => e.analyst || (e.type === "evidence_upload" ? e.uploader : e.type === "evidence_delete" ? e.by : undefined);
/** What a ledger entry records; an AI report's steps are named as such, since a bare "approve" reads as a decision on the case. */
export const entryText = (e: any) => (e.type === "ai_report" ? "AI report: " : "") + words(e.action || e.type);
export const voidLabel = (voided: Map<string, string | undefined>, e: any) => (voided.has(e.hash) ? `voided (${voided.get(e.hash)})` : null);
export {voidReasons};

// ---- the merged timeline

const payLine = (p: any, money: (v: unknown, c?: string) => string) => `${money(p.amount_paid, p.payment_currency)} from ${p.from_bank}:${p.from_account} to ${p.to_bank}:${p.to_account}`;
export const detailText = (d: any) => Object.entries(d || {}).filter(([, v]) => v != null && v !== "").map(([k, v]) =>
  `${words(k)}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`).join(" · ");

export type TlEvent = {t: string; kind: string; who: string; text: string; link?: {href: string; label: string}; voided?: string | null};
/** Payments, the alerts' ledger entries, case actions and comments, newest first. */
export function timeline(inv: Inv, alerts: Inv[], txns: Map<string, any>, money: (v: unknown, c?: string) => string): TlEvent[] {
  const ev: TlEvent[] = [];
  const voided = voidReasons([...txns.values()].flatMap((d) => d.timeline || []));
  for (const a of alerts) {
    if (a.payment) ev.push({t: iso(a.payment.timestamp), kind: "payment", who: "", text: payLine(a.payment, money), link: {href: `#/transactions/${enc(a.event_id || a.alert_id)}`, label: a.event_id || a.alert_id}});
  }
  for (const d of txns.values()) for (const e of d.timeline || []) {
    ev.push({t: e.at, kind: words(e.type), who: e.analyst || "", text: String(e.decision || e.action || ""),
      link: e.alert_id ? {href: `#/alerts/${enc(e.alert_id)}`, label: e.alert_id} : undefined, voided: voidLabel(voided, e)});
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
/** Where a source lives in the workspace: href, label and the in-page focus key ("" when it is another page). */
export function sourceLink(caseId: string, s: Record<string, any>): {href: string; label: string; focus: string} {
  const ws = (f: string) => `#/investigations/${enc(caseId)}?focus=${enc(f)}`;
  switch (s.kind) {
    case "alert": return {href: `#/alerts/${enc(s.id)}`, label: `alert ${s.id}`, focus: ""};
    case "transaction": return {href: `#/transactions/${enc(s.id)}`, label: `txn ${s.id}`, focus: ""};
    case "ledger": return {href: ws(ledgerKey(s.seq, s.hash)), label: `ledger #${s.seq}`, focus: ledgerKey(s.seq, s.hash)};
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
