// Operations (section J): data mapping for the live endpoints and the committed results, kept apart from the components so
// Vitest can check it. Nothing here holds a number: every value comes from the API response or a results file.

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
