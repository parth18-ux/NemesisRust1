// Reports and evidence (section I): data mapping and the verify flow, apart from the components so Vitest can check them.
// Ported from service/static/assets/js/reports.js. Every number shown comes from the API; a failed call is kept as a reason,
// never replaced by a guess, and "Verified" / "Chain valid" appear only when the server says so.
import {api} from "./api";
import {fetchAudit, words, enc, type Audit} from "./cases";
import {money} from "./alerts";

export type Settled<T = any> = {ok: T} | {err: string};
export const okOf = <T,>(s: Settled<T>): T | undefined => ("ok" in s ? s.ok : undefined);
export const errOf = (s: Settled): string => ("err" in s ? s.err : "");

export const reason = (e: any): string => e?.explain || e?.message || String(e);
/** "2026-01-02T03:04:05Z" -> "2026-01-02 03:04:05 UTC". */
export const stamp = (x: unknown) => (x ? String(x).replace("T", " ").replace(/Z$/, " UTC") : "");

export const settle = async <T,>(p: Promise<T>): Promise<Settled<T>> => p.then((ok) => ({ok}), (e) => ({err: reason(e)}));
const settleAll = <T,>(ps: Promise<T>[]) => Promise.all(ps.map(settle));

export type Verdict = {ok: boolean; text: string};

/** The body POST /v2/verify checks: the server signs {pack_hash, alert_id}; it does not recompute the hash. */
export const verifyBody = (pack: any, alertId: string) => ({signed_fields: {pack_hash: pack.pack_hash, alert_id: alertId}, signature: pack.signature?.signature || ""});

export function packVerdict(pack: Settled, v: Settled): Verdict {
  const p = okOf(pack), r = okOf(v);
  if (r?.valid === true) return {ok: true, text: `Verified: POST /api/v2/verify accepted the ${p?.signature?.alg} signature (key ${p?.signature?.key_id}).`};
  if (r) return {ok: false, text: "Not verified: POST /api/v2/verify answered valid: false."};
  return {ok: false, text: `Not verified: ${errOf(v)}`};
}
export function chainVerdict(audit: Settled<Audit>): Verdict {
  const a = okOf(audit);
  if (a?.chainValid === true) return {ok: true, text: `Chain valid: the entries appended since the last check verified (GET /api/v2/audit, chain_valid: true; the full chain of ${a.total} entries is verified by tests and verify_chain).`};
  if (a) return {ok: false, text: "Not verified: GET /api/v2/audit answered chain_valid: false (an entry was changed or removed)."};
  return {ok: false, text: `Not verified: ${errOf(audit)}`};
}

export type Gathered = {d: any; alerts: any[]; txns: Settled[]; packs: Settled[]; narr: Settled; audit: Settled<Audit>; verify: Settled[]; renderedAt: string};

/** Everything the report shows, fetched now, with each pack's signature checked by the server. */
export async function gather(id: string): Promise<Gathered> {
  const d = await api(`/v2/investigations/${enc(id)}`);
  const alerts: any[] = (d.alerts || []).filter((a: any) => !a.missing);
  const [txns, packs, narr, audit] = await Promise.all([
    settleAll(alerts.map((a) => api("/v2/transactions/" + enc(a.event_id || a.alert_id)))),
    settleAll(alerts.map((a) => api(`/v2/alerts/${enc(a.alert_id)}/evidence`))),
    settle(api(`/v2/investigations/${enc(id)}/narrative`)),
    settle(fetchAudit()),
  ]);
  const verify = await Promise.all(packs.map((p, i) => settle("ok" in p
    ? api("/v2/verify", {method: "POST", body: verifyBody(p.ok, alerts[i].alert_id)})
    : Promise.reject(new Error(`evidence pack not loaded: ${p.err}`)))));
  return {d, alerts, txns, packs, narr, audit, verify, renderedAt: new Date().toISOString()};
}

/** Each account's role across the case's payments, and the accounts one stored payment away (from the transaction details). */
export function relationships(alerts: any[], txns: Settled[]) {
  const roles = new Map<string, {paid: number; received: number; out: number; in: number; alerts: Set<string>}>();
  for (const a of alerts) {
    const p = a.payment || {};
    for (const [side, rel] of [["from", "paid"], ["to", "received"]] as const) {
      const k = `${p[side + "_bank"]}/${p[side + "_account"]}`;
      const r = roles.get(k) || {paid: 0, received: 0, out: 0, in: 0, alerts: new Set<string>()};
      r[rel]++; r[side === "from" ? "out" : "in"] += p.amount_paid || 0; r.alerts.add(a.alert_id); roles.set(k, r);
    }
  }
  const near = new Map<string, any>();
  for (const x of txns) for (const r of okOf(x)?.related_accounts || []) if (!roles.has(r.account.replace(":", "/"))) near.set(r.account + "|" + r.relation, r);
  return {roles, near: [...near.values()]};
}
export const roleText = (r: {paid: number; received: number; out: number; in: number}) =>
  [r.paid ? `paid ${r.paid} (${money(r.out)})` : "", r.received ? `received ${r.received} (${money(r.in)})` : ""].filter(Boolean).join("; ");
/** The network snapshot's seeds: one per account of the roles map. */
export const seedsOf = (roles: Map<string, unknown>) => [...roles.keys()].map((k) => { const [bank, account] = k.split("/"); return {bank, account}; });

export type Note = {at: string; who: string; text: string; where: string};
export function notesOf(inv: any, alerts: any[], packs: Settled[]): Note[] {
  const notes: Note[] = [];
  for (const c of inv.comments || []) notes.push({at: c.at, who: c.analyst, text: c.text, where: "case comment"});
  if (inv.closure?.reason) notes.push({at: inv.closure.requested_at, who: inv.closure.requested_by, text: inv.closure.reason, where: "closure reason"});
  packs.forEach((p, i) => { for (const a of okOf(p)?.alert?.actions || []) if (a.note) notes.push({at: a.at || "", who: a.analyst, text: a.note, where: `alert ${alerts[i].alert_id}: ${words(a.action)}`}); });
  return notes;
}

/** The ledger rows of this case and its alerts (the case's own entries when the audit call failed). */
export function reportLedger(audit: Settled<Audit>, inv: any, alerts: any[], own: any[]) {
  const a = okOf(audit), mine = new Set(alerts.map((x) => x.alert_id));
  return a ? a.entries.filter((e) => e.case_id === inv.case_id || mine.has(e.alert_id)) : own;
}

/** "Download JSON" saves exactly the data the report shows. */
export function reportData(R: Gathered, ledger: any[], chain: Verdict, verdicts: Verdict[]) {
  const inv = R.d.investigation;
  const or = (x: Settled) => okOf(x) ?? {error: errOf(x)};
  return {report: "RuseTect investigation report", case_id: inv.case_id, rendered_at: R.renderedAt, investigation: inv, alerts: R.alerts,
    transactions: R.txns.map(or), evidence_packs: R.packs.map(or), narrative: or(R.narr), audit_entries: ledger,
    verification: {ledger_chain: chain, packs: R.alerts.map((a, i) => ({alert_id: a.alert_id, pack_hash: okOf(R.packs[i])?.pack_hash ?? null, ...verdicts[i]}))}};
}

/** The headline: verified only when the chain and every pack are. */
export const allVerified = (chain: Verdict, verdicts: Verdict[]) => chain.ok && verdicts.length > 0 && verdicts.every((v) => v.ok);

// ---- the reports page: STR list and signing key

export type StrRow = {id: string; time: string; to: string; amount: string; status: string};
/** One row per alert: the STR draft (GET /v2/alerts/{id}/str) is built on request, so each alert can have one. */
export const strRows = (alerts: any[]): StrRow[] => alerts.map((a) => {
  const p = a.payment || {};
  return {id: a.alert_id, time: p.timestamp || "", to: `${p.to_bank ?? "?"}/${p.to_account ?? "?"}`, amount: money(p.amount_paid, p.payment_currency), status: words(a.status)};
});

export const fetchStr = (id: string) => api(`/v2/alerts/${enc(id)}/str`);
export const fetchKey = () => api("/v2/keys/public");
export const keyRows = (k: any): Array<[string, string]> => [["Algorithm", k.alg], ["Key id", k.key_id], ["Public key (base64)", k.public_key_b64], ["Ephemeral", k.ephemeral ? "yes (a new key each start)" : "no"]];

/** The newest `n` ledger entries of an audit page, newest first. */
export const latest = (entries: any[], n: number) => entries.slice(-n).reverse();

/** A server value as text: none for null, a list joined, an object as JSON. */
export const show = (v: unknown): string => (v == null || v === "" ? "none" : Array.isArray(v) ? (v.length ? v.join(", ") : "none") : typeof v === "object" ? JSON.stringify(v) : String(v));

/** The draft's lettered sections under readable names. */
export function strSections(s: any) {
  const x = s.sections || {};
  return {entity: x.A_reporting_entity, transactions: (x.B_transactions || []) as any[], linked: (x.C_linked_accounts_and_alerts || {}) as Record<string, unknown>,
    grounds: (x.D_grounds_of_suspicion || []) as string[], actions: (x.E_action_taken || []) as string[], attachments: (x.F_attachments || {}) as Record<string, unknown>};
}
