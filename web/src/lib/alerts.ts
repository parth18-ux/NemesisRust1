// Alert management (section F): data mapping and the review flow, kept apart from the components so Vitest can check them.
// Ported from service/static/assets/js/alerts.js. Every number shown comes from the API response.
import {api, ApiError, review, voidReasons, publishWarning} from "./api";
import {SLA_MAX_ERROR, roleBlock, slaHours} from "./cases";

export const PAGE = 25;
export const PRIOS = ["critical", "high", "medium", "low"];
export const STATES = ["new", "in_progress", "escalated", "done"];
/** Every status the server stores on an alert: a new one, the review actions, the customer's answers and a duress hold. */
export const STATUSES = ["open", "held", "customer_verification", "block_pending_second_approval", "cooling_off", "stopped_by_customer", "customer_reverified", "duress_hold", "released", "blocked"];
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
  txn: string; time: string; assignee: string; status: string; state: string; prio: string; case: string; slaDue: string; overdue: boolean;
};
export type Filters = {q: string; band: string; status: string; state: string; prio: string; assignee: string; demo: string};
export const NO_FILTERS: Filters = {q: "", band: "", status: "", state: "", prio: "", assignee: "", demo: ""};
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

/** Released and blocked are final: the server takes no further decision. */
export const isFinal = (a: Alert) => a.status === "released" || a.status === "blocked";

export function toRow(a: Alert, now = new Date().toISOString()): Row {
  const as = a.assessed || {}, p = a.payment || {}, wf = a.workflow || {};
  const motifs = [...new Set<string>((as.payment?.reasons || []).flatMap((r: any) => r.motifs || []))];
  return {
    a, id: a.alert_id, score: as.risk_score?.score ?? null, band: bandOf(a.shown_decision),
    source: a.event_id ? "live" : "assess", typology: motifs.map(words).join(", "),
    entity: `${p.to_bank ?? "?"}:${p.to_account ?? "?"}`, payer: `${p.from_bank ?? "?"}:${p.from_account ?? "?"}`,
    txn: a.event_id || a.alert_id, time: p.timestamp || "", assignee: wf.assignee || "", status: a.status || "",
    state: wf.state || "new", prio: wf.priority || "", case: a.case_id || "",
    slaDue: wf.sla_due || "", overdue: !!wf.sla_due && wf.sla_due < now && !isFinal(a) && wf.state !== "done",
  };
}

/** The dashboard's short list: the alerts with the newest payment time. */
export const RECENT_ALERTS = "/v2/alerts?sort=time&order=desc&limit=8";

/** Where the most urgent alerts are looked for: the server sorts by priority and by risk, not by due time, so both lists are read. */
export const URGENT = ["priority", "score"].map((k) => `/v2/alerts?sort=${k}&order=desc&limit=50`);
const PAGES = 4; // shortcut: a list whose first 200 alerts are all decided shows fewer; an open-only filter on the server would end that
/** Both lists, each read on past decided alerts until it holds enough open ones. */
export async function fetchUrgent(want = 5): Promise<Alert[]> {
  return (await Promise.all(URGENT.map(async (u) => {
    const got: Alert[] = [];
    let at: number | null = 0;
    for (let i = 0; i < PAGES && at !== null; i++) {
      const p: any = await api(u + (at ? `&offset=${at}` : ""));
      got.push(...(p.alerts ?? []));
      at = got.filter((a) => !isFinal(a)).length >= want ? null : p.next ?? null;
    }
    return got;
  }))).flat();
}
/** The alerts not yet released or blocked, most urgent first: overdue, then the nearest due time, then priority, then risk; work marked done comes last. */
export function urgentFirst(alerts: Alert[], now = new Date().toISOString()): Row[] {
  const rows = [...new Map(alerts.map((a) => [a.alert_id, a])).values()].filter((a) => !isFinal(a)).map((a) => toRow(a, now));
  const prio = (r: Row) => (PRIOS.indexOf(r.prio) + 1 || PRIOS.length + 1);
  const done = (r: Row) => +(r.state === "done");
  return rows.sort((a, b) => done(a) - done(b) || (a.slaDue || "9").localeCompare(b.slaDue || "9") || prio(a) - prio(b) || (b.score ?? 0) - (a.score ?? 0) || b.time.localeCompare(a.time));
}

// What each rule and motif code of the engine means, in a sentence for an analyst (context_rules.rs, engine.rs motif_reason).
const PLAIN: Record<string, string> = {
  "account graph: sender_mule_signature": "The payer behaves like a mule: at least 4 accounts paid it in a day, and it sends almost all of it on within 2 minutes",
  "account graph: rapid_pass_through": "The payer sent most of what it had just received on within 10 minutes",
  "account graph: fan_in_4plus": "At least 4 different accounts paid this payee within a day",
  "account graph: coordinated_accounts": "The payee or the device is shared by several flagged accounts",
  "payment check: new_beneficiary": "It is the first payment from this payer to this payee",
  "payment check: amount_deviation": "The amount is more than 3 times what this payer usually sends",
  "payment check: payee_named_in_message": "The payee is named in the message the customer received",
  cycle: "Money is coming back to an account it left", scatter_gather: "Money was split up and is being gathered again through this payer",
  pass_through: "The payer is passing on money it received within a day", fan_in: "Many accounts pay this payee within a day", fan_out: "The payer sends to many accounts within a day",
};
const CUE: Record<string, string> = {
  authority: "it poses as an authority", redirection: "it sends the payment to a new account", pressure: "it uses time pressure or threats", credential: "it asks for an OTP, PIN or password",
  remote_access: "it asks for screen sharing or remote access", refund: "it offers a refund that needs a payment", investment: "it promises very high returns", identity: "it threatens KYC or identity problems",
  secrecy: "it asks to keep the payment secret",
};
const cue = (x: string) => CUE[x] ?? x.replace(/^intent model \((.*)\)$/, "the message model rates it $1 risk").replace(/_/g, " ");
/** Why the alert exists, in plain words: the model's own top reason first when it alone raised the alert, then the rules that fired, strongest first, then the motifs. */
export function plainReasons(a: Alert): string[] {
  const as = a.assessed || {}, ctx: string[] = as.context?.reasons || [], reasons: any[] = as.payment?.reasons || [];
  const order = Object.keys(PLAIN), out = ctx.filter((x) => PLAIN[x]).sort((x, y) => order.indexOf(x) - order.indexOf(y)).map((x) => PLAIN[x]);
  const cues = ctx.filter((x) => x.startsWith("message cue: ")).map((x) => cue(x.slice(13)));
  if (cues.length) out.unshift(`The customer's message looks like a scam: ${cues.join(", ")}`);
  const session = ctx.filter((x) => x.startsWith("session: ")).map((x) => words(x.slice(9)));
  if (session.length) out.push(`The banking session showed ${session.join(", ")}`);
  const has = (k: string) => ctx.includes("account graph: " + k);
  for (const m of new Set<string>(reasons.flatMap((r) => r.motifs || [])))
    if (PLAIN[m] && !(m === "pass_through" && (has("rapid_pass_through") || has("sender_mule_signature"))) && !(m === "fan_in" && has("fan_in_4plus"))) out.push(PLAIN[m]);
  if (has("sender_mule_signature") && has("rapid_pass_through")) out.splice(out.indexOf(PLAIN["account graph: rapid_pass_through"]), 1);
  const top = reasons.find((r) => r.feature && !r.motifs?.length); // `feature` names it, `display` is its value
  if (top && (!out.length || as.raised_by_context === false)) out.unshift(`The payment model's strongest reason is "${top.feature}"${top.display == null ? "" : `: ${top.display}`}`);
  return out;
}

/** Each filter's name in the server's query, used in the page's address too. */
const PARAM: Record<keyof Filters, string> = {q: "q", band: "band", status: "status", state: "state", prio: "priority", assignee: "assigned_to", demo: "demo"};
const KEYS = Object.keys(PARAM) as Array<keyof Filters>;
const filterParams = (f: Filters) => KEYS.flatMap((k) => (f[k].trim() ? [[PARAM[k], f[k].trim()]] : []));

/** The list URL: search, filters, sort and order are all the server's (the first page; `pages()` adds `offset` for the next). */
export const listPath = (f: Filters, s: Sort): string =>
  "/v2/alerts?" + new URLSearchParams([["sort", SORT_PARAM[s.key] || s.key], ["order", s.dir > 0 ? "asc" : "desc"], ["limit", String(PAGE)], ...filterParams(f)]);

/** The queue as its address keeps it: filters, sort and how many pages are loaded, so a filtered queue can be shared and Back returns to it. */
export type Queue = {f: Filters; sort: Sort; page: number};
export const PAGES_MAX = 20; // pages reloaded from an address, one request each
export function readQueue(q: URLSearchParams): Queue {
  const f = {...NO_FILTERS};
  for (const k of KEYS) f[k] = q.get(PARAM[k]) ?? "";
  const key = COLS.some(([k]) => k === q.get("sort")) ? q.get("sort")! : "time";
  const dir = q.get("order") === "asc" ? 1 : -1;
  return {f, sort: {key, dir}, page: Math.min(PAGES_MAX, Math.max(1, Math.floor(Number(q.get("page"))) || 1))};
}
/** The "?..." of an address; what is at its default is left out. */
export function queueQuery({f, sort, page}: Queue): string {
  const p = new URLSearchParams(filterParams(f));
  if (sort.key !== "time" || sort.dir !== -1) { p.set("sort", sort.key); p.set("order", sort.dir > 0 ? "asc" : "desc"); }
  if (page > 1) p.set("page", String(page));
  return p.size ? "?" + p : "";
}

/** Time, risk and priority sort high or new first on a first click; the rest sort a to z. */
export const nextSort = (cur: Sort, key: string): Sort => ({key, dir: cur.key === key ? (-cur.dir as 1 | -1) : ["time", "score", "prio"].includes(key) ? -1 : 1});

/** Rows once by alert_id: offset paging while alerts arrive can repeat one. */
export function appendRows(rows: Row[], more: Row[]): Row[] {
  const seen = new Set(rows.map((r) => r.id));
  return rows.concat(more.filter((r) => !seen.has(r.id) && seen.add(r.id)));
}

/** What the review form shows: why decisions are off (final, wrong role), and whether this analyst already approved the block. */
export function reviewGate(a: Alert, me: Me) {
  const approvals: string[] = a.block_approvals || [];
  const final = isFinal(a);
  const mine = !!me && approvals.includes(me.analyst);
  const why = final ? `This alert is final (${words(a.status)}); no further decision is taken.`
    : roleBlock(me, "decide alerts");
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
  | {kind: "stale"; alert: Alert; was: Alert; by: string | null};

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
      if (!fresh) throw e; // no reload to show: the drawer keeps the decisions off until a reload works
      return {kind: "stale", alert: {...fresh, demo: alert.demo}, was: alert, by: lastDecider(fresh)};
    }
    throw e;
  }
}

/** What a reload changed on an alert: its status, its version and who acted last. */
export function changeText(was: Alert, now: Alert): string {
  const by = lastDecider(now);
  return `It is reloaded: status ${was.status === now.status ? `is still ${words(now.status)}` : `was ${words(was.status)} and is now ${words(now.status)}`}, version ${versionOf(was)} is now ${versionOf(now)}.${by ? ` Last decision: ${by}.` : ""}`;
}

/** The line under the review form after a decision. */
export function decisionMessage(d: Decision, action: string): {ok: boolean; text: string; warning: string | null} {
  if (d.kind === "ok") return {ok: true, text: `Recorded: ${words(action)}. Status is now ${words(d.alert.status)}.`, warning: d.warning};
  return {ok: false, warning: null, text: `Another analyst decided this alert while you had it open, so your ${words(action)} was not recorded. ${changeText(d.was, d.alert)} Decide again if still needed.`};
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
    const h = slaHours(sla);
    if (h === null) return {error: SLA_MAX_ERROR};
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
