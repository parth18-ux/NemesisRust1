// Operations (section J): data mapping for the live endpoints and the committed results, kept apart from the components so
// Vitest can check it. Nothing here holds a number: every value comes from the API response or a results file.

import {lights, type Light} from "./lights";

/** The q-th quantile by rank, as the old pilot view computed it. */
export function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export type Drift = {
  status?: string; warming_up?: boolean; reasons?: string[]; scope?: string;
  score?: {psi?: number | null; n?: number; status?: string};
  features?: Record<string, {psi?: number | null; n?: number; status?: string}>;
};
/** PSI rows: the score first, then the inputs, worst PSI first. */
export function driftRows(d: Drift) {
  const feats = Object.entries(d.features ?? {}).sort((a, b) => (b[1].psi ?? -1) - (a[1].psi ?? -1));
  return [["score", d.score ?? {}] as const, ...feats].map(([name, v]) => ({name, psi: v.psi ?? null, n: v.n ?? null, status: v.status ?? null}));
}

/** Server latency of the latest live decisions (POST /api/v2/events/payment), p50 and p95 in ms; null when there are none.
 * Events the payment model did not score are left out: they skip the scoring work. */
export function latencyStats(all: Array<{latency_ms?: unknown; unscored?: unknown}>) {
  const events = all.filter((e) => !e.unscored);
  const lat = events.map((e) => e.latency_ms).filter((x): x is number => typeof x === "number");
  return {n: events.length, p50: quantile(lat, 0.5), p95: quantile(lat, 0.95)};
}

/** Where the audit log is kept, from GET /health `audit`. What the server leaves out reads "not reported", never 0. */
export function auditState(a: {stored?: boolean; unsaved?: number} | null | undefined) {
  const n = typeof a?.unsaved === "number" ? a.unsaved : null;
  return {kept: a?.stored === true ? "durable store" : a?.stored === false ? "this process only" : "not reported",
    unsaved: n === null ? "unsaved entries not reported" : `${n.toLocaleString("en-US")} unsaved ${n === 1 ? "entry" : "entries"}`, warn: n !== null && n > 0};
}

/** The server lists at most this many payments without a decision. */
export const UNSCORED_MAX = 200;
export type Trouble = {state: "bad" | "warn"; what: string; why: string; at: string};
/** What needs a look now, worst first: the health lights that are not green, entries not saved, signals that did not load, payments without
 * a decision, and committed checks that failed. `at` is the id of the part of the page with the details. */
export function troubles(x: {health: any; warming?: boolean; quiet?: boolean; failed: Array<{what: string; why: string; at: string}>; unscored: number; checks: Array<{ok: boolean; what: string; why: string; at: string}>}): Trouble[] {
  const h = x.health, l = h ? lights(h) : null, out: Trouble[] = [];
  const say: Array<[Light | undefined, string, string]> = [[l?.ready, "The server is not ready", "pl-latency"], [l?.drift, h?.drift === "alert" ? "Drift alert" : h?.drift === "unavailable" ? "Drift is not available" : "Drift warning", "pl-drift"],
    [l?.store, h?.store?.reachable === false ? "The store does not answer" : "Decisions are kept in memory only", "pl-latency"], [l?.signing, "The signing key is temporary", "ops-health"]];
  for (const [light, what, at] of say) if (light && light.state !== "ok") out.push(light.state === "off" ? {state: "warn", what: "A signal is not reported", why: `${light.why}.`, at} : {state: light.state, what, why: `${light.why}.`, at});
  if (h && x.warming) out.push({state: "warn", what: "Drift is not judged yet", why: "Too few payments have arrived to compare them with the reference.", at: "pl-drift"});
  if (h && x.quiet) out.push({state: "warn", what: "No live payment received yet", why: "Payments arrive through the signed webhook.", at: "pl-latency"});
  const a = auditState(h?.audit);
  if (h && typeof h.audit?.unsaved !== "number") out.push({state: "warn", what: "A signal is not reported", why: "The server does not say whether the audit log is saved.", at: "pl-audit"});
  if (a.warn) out.push({state: "bad", what: "Audit log not fully saved", why: `${a.unsaved} waiting in this server's memory.`, at: "pl-audit"});
  for (const f of x.failed) out.push({state: "warn", ...f});
  if (x.unscored) out.push({state: "warn", what: `${x.unscored >= UNSCORED_MAX ? "At least " : ""}${x.unscored.toLocaleString("en-US")} ${x.unscored === 1 ? "payment" : "payments"} without a decision`, why: "The payment model was not trained on their rail or currency. The bank's own checks apply.", at: "pl-unscored"});
  for (const c of x.checks) if (!c.ok) out.push({state: "bad", what: c.what, why: c.why, at: c.at});
  return out.sort((p, q) => Number(q.state === "bad") - Number(p.state === "bad"));
}

/** The served model files with their sha256, sorted by file name. */
export const modelHashes = (m: Record<string, string> | undefined) =>
  Object.entries(m ?? {}).map(([file, sha]) => ({file, name: file.split("/").pop()!, sha})).sort((a, b) => a.name.localeCompare(b.name));

/** The restore rehearsal's audit gap: the restored server must hold at least the audit entries the original had. */
export function restoreGap(r: {appBefore: number; appAfter: number; evBefore: number; evAfter: number; packUnchanged: boolean}) {
  const preserved = r.appAfter >= r.appBefore && r.evAfter >= r.evBefore && r.packUnchanged;
  return {preserved, lost: {app: Math.max(0, r.appBefore - r.appAfter), evidence: Math.max(0, r.evBefore - r.evAfter)}};
}

/** Days from `today` to the date at the start of an exception's "Expires" cell ("2027-03-01 (proposed)"); expired when negative. */
export function exceptionState(expires: string, today: Date) {
  const m = /^\d{4}-\d{2}-\d{2}/.exec(expires);
  if (!m) return {days: null, state: "unknown" as const};
  const days = Math.floor((Date.parse(m[0] + "T00:00:00Z") - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / 86400000);
  return {days, state: days < 0 ? ("expired" as const) : days <= 30 ? ("soon" as const) : ("ok" as const)};
}
