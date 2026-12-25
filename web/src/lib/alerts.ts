// Alert management (section F): data mapping and the review flow, kept apart from the components so Vitest can check them.
// Ported from service/static/assets/js/alerts.js. Every number shown comes from the API response.
import {api, ApiError, review, voidReasons, publishWarning} from "./api";

export const PAGE = 25;
export const PRIOS = ["critical", "high", "medium", "low"];
export const STATES = ["new", "in_progress", "escalated", "done"];
export const STATUSES = ["open", "held", "customer_verification", "block_pending_second_approval", "released", "blocked"];
export const BANDS = ["verify", "hold", "block"];
export const REVIEW: Array<[string, string]> = [["hold", "Hold"], ["verify", "Ask customer to verify"], ["release", "Release"], ["approve_block", "Approve block"]];
/** Table column key -> label. `sort` below maps a key to the server's sort parameter. */
export const COLS: Array<[string, string]> = [
  ["id", "Alert"], ["score", "Risk"], ["source", "Source"], ["typology", "Typology"], ["entity", "Entity (payee)"], ["txn", "Transaction"],
  ["time", "Time (UTC)"], ["assignee", "Assignee"], ["status", "Status"], ["prio", "Priority"],
];
const SORT_PARAM: Record<string, string> = {prio: "priority"};

export type Alert = Record<string, any>;
export type Me = {analyst: string; role: string} | null;
export type Row = {
  a: Alert; id: string; score: number | null; band: string; source: string; typology: string; entity: string; payer: string;
  txn: string; time: string; assignee: string; status: string; state: string; prio: string; case: string;
};
export type Filters = {q: string; band: string; status: string; state: string; prio: string; assignee: string};
export type Sort = {key: string; dir: 1 | -1};

export const words = (s: unknown) => String(s ?? "").replace(/_/g, " ");
export const money = (v: unknown, cur?: string) => (typeof v === "number" ? v.toLocaleString("en-US", {maximumFractionDigits: 2}) + (cur ? " " + cur : "") : "n/a");

/** The band of a shown decision (allow, verify, hold, block), as the server's `band` filter reads it; "Hold + recommend block" is block. */
export function bandOf(decision: unknown): string {
  const d = String(decision || "").toLowerCase();
  if (d.includes("block")) return "block";
  if (d.startsWith("hold")) return "hold";
  if (d.startsWith("step") || d.startsWith("verify")) return "verify";
  if (d.startsWith("approve") || d === "allow") return "allow";
  return "";
}

/** A stored payment's band as shown: shadow_review means the payment model did not score it, so there is no decision. */
export const bandLabel = (band: string) => (band === "shadow_review" ? "not scored" : band);
/** Verify, hold or block; a payment without a score is neither flagged nor allowed. */
export const isFlagged = (band?: string) => !!band && band !== "allow" && band !== "shadow_review";

export function toRow(a: Alert, caseOf: Record<string, string> = {}): Row {
  const as = a.assessed || {}, p = a.payment || {}, wf = a.workflow || {};
  const motifs = [...new Set<string>((as.payment?.reasons || []).flatMap((r: any) => r.motifs || []))];
  return {
    a, id: a.alert_id, score: as.risk_score?.score ?? null, band: bandOf(a.shown_decision),
    source: a.event_id ? "live" : "assess", typology: motifs.map(words).join(", "),
    entity: `${p.to_bank ?? "?"}:${p.to_account ?? "?"}`, payer: `${p.from_bank ?? "?"}:${p.from_account ?? "?"}`,
    txn: a.event_id || a.alert_id, time: p.timestamp || "", assignee: wf.assignee || "", status: a.status || "",
    state: wf.state || "new", prio: wf.priority || "", case: caseOf[a.alert_id] || a.case_id || "",
  };
}

/** The list URL: search, filters, sort and order are all the server's (the first page; `pages()` adds `offset` for the next). */
export function listPath(f: Filters, s: Sort): string {
  const p: Record<string, string> = {sort: SORT_PARAM[s.key] || s.key, order: s.dir > 0 ? "asc" : "desc", limit: String(PAGE)};
  for (const [k, v] of [["q", f.q.trim()], ["band", f.band], ["status", f.status], ["state", f.state], ["priority", f.prio], ["assigned_to", f.assignee]]) if (v) p[k] = v;
  return "/v2/alerts?" + new URLSearchParams(p);
}

/** Time, risk and priority sort high or new first on a first click; the rest sort a to z. */
export const nextSort = (cur: Sort, key: string): Sort => ({key, dir: cur.key === key ? (-cur.dir as 1 | -1) : ["time", "score", "prio"].includes(key) ? -1 : 1});

/** Open investigations' alerts -> case id. */
export function caseMap(invs: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const inv of Array.isArray(invs) ? invs : invs?.investigations || invs?.data || []) {
    if (inv.status !== "closed") for (const id of inv.alert_ids || []) out[id] = inv.case_id;
  }
  return out;
}

/** Rows once by alert_id: offset paging while alerts arrive can repeat one. */
export function appendRows(rows: Row[], more: Row[]): Row[] {
  const seen = new Set(rows.map((r) => r.id));
  return rows.concat(more.filter((r) => !seen.has(r.id) && seen.add(r.id)));
}

export const canReview = (me: Me) => !me || me.role === "analyst" || me.role === "supervisor";

/** What the review form shows: why decisions are off (final, wrong role), and whether this analyst already approved the block. */
export function reviewGate(a: Alert, me: Me) {
  const approvals: string[] = a.block_approvals || [];
  const final = a.status === "released" || a.status === "blocked";
  const mine = !!me && approvals.includes(me.analyst);
  const why = final ? `This alert is final (${words(a.status)}); no further decision is taken.`
    : !canReview(me) ? `Your role (${me!.role}) cannot decide alerts; an analyst or supervisor key can.` : "";
  return {approvals, final, mine, why};
}

/** The version a decision is taken on: the number of actions the alert has; the server answers 409 when it has moved on. */
export const versionOf = (a: Alert): number => a.actions?.length ?? 0;

/** The alert as the server holds it now (the list search finds an alert on any page). */
export async function fetchAlert(id: string): Promise<Alert | null> {
  const p = await api(`/v2/alerts?${new URLSearchParams({q: id, limit: "200"})}`).catch(() => null);
  return p?.alerts?.find((x: Alert) => x.alert_id === id) ?? null;
}

/** Who decided last, for the stale message. */
export const lastDecider = (a: Alert | null) => {
  const x = a?.actions?.at(-1);
  return x ? `${x.analyst} (${words(x.action)})` : null;
};

export type Decision =
  | {kind: "ok"; alert: Alert; warning: string | null}
  | {kind: "stale"; alert: Alert | null; by: string | null};

/**
 * One review decision. `expected_version` is always sent. A 409 stale_alert_version is not an error here: the alert is
 * reloaded and the result says who decided it; any other failure is thrown for the caller to show.
 */
export async function decide(alert: Alert, action: string, note: string): Promise<Decision> {
  try {
    const a = await review(alert.alert_id, action, note, versionOf(alert));
    return {kind: "ok", alert: {...a, demo: alert.demo}, warning: publishWarning(a)};
  } catch (e) {
    if (e instanceof ApiError && e.kind === "stale") {
      const fresh = await fetchAlert(alert.alert_id);
      if (!fresh) throw e; // no reload to show: surface the original error rather than an empty status
      return {kind: "stale", alert: {...fresh, demo: alert.demo}, by: lastDecider(fresh)};
    }
    throw e;
  }
}

/** The line under the review form after a decision. */
export function decisionMessage(d: Decision, action: string): {ok: boolean; text: string; warning: string | null} {
  if (d.kind === "ok") return {ok: true, text: `Recorded: ${words(action)}. Status is now ${words(d.alert.status)}.`, warning: d.warning};
  return {ok: false, warning: null, text: `Another analyst decided this alert while you had it open, so your ${words(action)} was not recorded. It is reloaded: status is now ${words(d.alert?.status)}.${d.by ? ` Last decision: ${d.by}.` : ""} Decide again if still needed.`};
}

/** A ledger entry's void label ("voided (reason)") when an alert_action_void entry names it, else null. */
export function timelineRows(entries: any[]) {
  const voided = voidReasons(entries);
  return entries.map((e) => ({e, voided: voided.has(e.hash) ? `voided (${voided.get(e.hash)})` : null}));
}

/** The triage request body from the form values: only what changed, validated. Returns an error text when it cannot be sent. */
export function triageBody(wf: Alert, f: {assignee: string; state: string; priority: string; sla: string; comment: string}): {body?: Record<string, unknown>; error?: string} {
  const body: Record<string, unknown> = {};
  const assignee = f.assignee.trim(), sla = f.sla.trim(), comment = f.comment.trim();
  if (assignee && assignee !== wf.assignee) body.assignee = assignee;
  if (f.state && f.state !== (wf.state || "new")) body.state = f.state;
  if (f.priority && f.priority !== wf.priority) body.priority = f.priority;
  if (sla) {
    const h = Number(sla);
    if (!(h > 0 && h <= 2160)) return {error: "SLA hours must be a number above 0 and at most 2160."};
    body.sla_hours = h;
  }
  if (comment) body.comment = comment;
  return Object.keys(body).length ? {body} : {error: "Nothing changed: pick a new value or write a comment."};
}

export const triage = (id: string, body: unknown) => api(`/v2/alerts/${encodeURIComponent(id)}/triage`, {method: "POST", body});

/** Evidence pack, signature check (POST /v2/verify: "Verified" only when the server answers valid: true) and downloads. */
const enc = encodeURIComponent;
export const fetchPack = (id: string) => api(`/v2/alerts/${enc(id)}/evidence`);
export async function verifyPack(id: string) {
  const pack = await fetchPack(id);
  const r = await api("/v2/verify", {method: "POST", body: {signed_fields: {pack_hash: pack.pack_hash, alert_id: id}, signature: pack.signature?.signature || ""}});
  return {pack, valid: r?.valid === true};
}
/** One sentence when the server left audit entries out of a pack because they were changed or removed in the store. */
export function refusedNote(pack: any): string | null {
  const n = pack?.refused_audit_entries?.length || 0;
  return !n ? null : n === 1 ? "1 audit log entry about this alert was changed or removed in the store and is not in the evidence pack."
    : `${n} audit log entries about this alert were changed or removed in the store and are not in the evidence pack.`;
}
export const fetchDownload = (id: string, kind: "evidence" | "str") => api(`/v2/alerts/${enc(id)}/${kind}`);

export const saveJson = (name: string, data: unknown) => saveBlob(name, new Blob([JSON.stringify(data, null, 2)], {type: "application/json"}));
export function saveBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Demo mode only: replays the fictional mule fixture through POST /v2/assess so the views have demonstration alerts. */
export async function replayMule(progress: (done: number, total: number) => void = () => {}) {
  const F = await api("/v2/fixtures/mule");
  const t0 = Date.parse(F.start.replace(" ", "T") + ":00Z");
  const ts = (m: number) => new Date(t0 + m * 60000).toISOString().slice(0, 16).replace("T", " ");
  const n = F.deposits_inr.length;
  for (const [i, amt] of (F.deposits_inr as number[]).entries()) {
    const v = "V" + String(i + 1).padStart(2, "0"), t = i * F.gap_minutes;
    progress(2 * i + 1, 2 * n);
    await api("/v2/assess", {method: "POST", body: {timestamp: ts(t), from_bank: "01" + String(i + 1).padStart(2, "0"), from_account: v, to_bank: F.mule.bank,
      to_account: F.mule.account, amount_paid: amt, payment_currency: "Rupee", payment_format: "ACH", message: i === 0 ? F.victim_message_for_V01 : null, consent: i === 0}});
    await api("/v2/assess", {method: "POST", body: {timestamp: ts(t + 1), from_bank: F.mule.bank, from_account: F.mule.account, to_bank: F.collector.bank,
      to_account: F.collector.account, amount_paid: Math.round(amt * F.forward_share * 100) / 100, payment_currency: "Rupee", payment_format: "ACH"}});
  }
  return F;
}
