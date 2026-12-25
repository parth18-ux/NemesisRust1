// Executive dashboard (section A): data mapping and the demo replay, kept apart from the component so Vitest can check them.
// Nothing here holds a metric: every value is read from an API response or a results file.
import {api, ApiError} from "./api";

export const BANDS = ["allow", "verify", "hold", "block", "shadow_review"] as const;

export const sum = (o: Record<string, unknown> | null | undefined) => Object.values(o ?? {}).reduce<number>((a, b) => a + (typeof b === "number" ? b : 0), 0);
export const entries = (o: Record<string, number> | null | undefined) => Object.entries(o ?? {}).map(([name, count]) => ({name, count})).sort((a, b) => b.count - a.count);
export const pctOf = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
export const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));

/** Width of a bar as a share (0 to 100) of the largest count. */
export const share = (count: number, max: number) => (max > 0 ? Math.max(0, Math.min(100, (100 * count) / max)) : 0);

type Bucket = {t: string; total: number} & Partial<Record<(typeof BANDS)[number], number>>;
/** One value per activity bucket, oldest first, for a KPI sparkline. */
export const seriesOf = (series: Bucket[] | undefined, pick: (b: Bucket) => number) => (series ?? []).map(pick);
export const flaggedIn = (b: Bucket) => (b.verify || 0) + (b.hold || 0) + (b.block || 0);
/** Buckets count every stored event; those the payment model did not score are left out here. */
export const scoredIn = (b: Bucket) => b.total - (b.shadow_review || 0);
export const highIn = (b: Bucket) => (b.hold || 0) + (b.block || 0);

/** Polyline points (viewBox w x h) for a sparkline and its last point; null with fewer than 2 values. */
export function spark(values: number[], w = 100, h = 28, pad = 3) {
  if (values.length < 2) return null;
  const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo || 1;
  const pts = values.map((v, i) => [pad + ((w - 2 * pad) * i) / (values.length - 1), h - pad - ((h - 2 * pad) * (v - lo)) / span] as const);
  return {points: pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" "), last: pts[pts.length - 1]};
}

/** The scoring cascade from GET /v2/stats: what the engine decided at each level (counts of its own decisions). */
export function cascade(stats: {decisions?: Record<string, number>; open_cases?: number} | null | undefined) {
  const d = stats?.decisions ?? {};
  const scored = sum(d);
  return [
    {key: "scored", label: "Scored", count: scored},
    {key: "flagged", label: "Flagged (not approved)", count: scored - (d["Approve"] || 0)},
    {key: "verify", label: "Step-up verification", count: d["Step-up verification"] || 0},
    {key: "hold", label: "Hold for analyst", count: d["Hold for analyst"] || 0},
    {key: "block", label: "Block + STR draft", count: d["Block + STR draft"] || 0},
    {key: "cases", label: "L4 ring cases", count: stats?.open_cases ?? 0},
  ];
}

/** Lure-detector counters of GET /v2/alerts/summary: messages scored, pushed, held back (with the reasons the old console showed). */
export function lureLine(s: Record<string, number> | null | undefined) {
  const n = (k: string) => s?.[k] || 0;
  return {
    messages: n("messages"), pushed: n("notified"), escalated: n("payments_escalated"),
    held: n("suppressed_caution") + n("suppressed_duplicate") + n("suppressed_daily_cap") + n("suppressed_no_account"),
  };
}

// ---- demo replay (POST /v2/demo/reset, /v2/demo/next), as the old Live Console ran it
export type Replay = {scored: number; l1: number; l2: number; med: number; high: number; position: number; total: number; simTime: string | null; latency: number | null; openCases: number; truth: {tp: number; fp: number; fn?: number; pos: number}; feed: any[]; cases: any[]; done: boolean};
export const EMPTY_REPLAY: Replay = {scored: 0, l1: 0, l2: 0, med: 0, high: 0, position: 0, total: 0, simTime: null, latency: null, openCases: 0, truth: {tp: 0, fp: 0, pos: 0}, feed: [], cases: [], done: false};
export const REPLAY_N = 1500;

export const resetReplay = () => api("/v2/demo/reset", {method: "POST"});
export const nextBatch = (n = REPLAY_N) => api(`/v2/demo/next?n=${n}`, {method: "POST"});

/** Totals after a reset: nothing scored, `remaining` payments to replay. */
export const afterReset = (r: {remaining: number}): Replay => ({...EMPTY_REPLAY, total: r.remaining});
/** Totals after one /v2/demo/next answer. */
export const addBatch = (t: Replay, r: any): Replay => ({
  scored: t.scored + r.scored, l1: t.l1 + r.exits.L1, l2: t.l2 + r.exits.L2, med: t.med + r.bands.med, high: t.high + r.bands.high,
  position: r.position, total: r.total, simTime: r.sim_time ?? t.simTime, latency: r.latency_p50_ms ?? null, openCases: r.open_cases || 0,
  truth: r.truth, feed: r.feed?.length ? r.feed : t.feed, cases: r.cases?.length ? r.cases : t.cases, done: !!r.done,
});

/** Scores batches until the replay ends or `stop()` is true; `onBatch` sees every answer. Returns whether the replay finished. */
export async function stream(onBatch: (r: any) => void, stop: () => boolean, n = REPLAY_N): Promise<boolean> {
  while (!stop()) {
    const r = await nextBatch(n);
    onBatch(r);
    if (r.done) return true;
  }
  return false;
}

export const feedBand = (decision: string) => (decision.startsWith("Block") ? "block" : decision.startsWith("Hold") ? "hold" : "verify");

/** GET /v2/fixtures/mule in a line: victims, the mule and collector accounts and the total deposited (read from the fixture). */
export function muleSummary(f: {mule: {bank: string; account: string}; collector: {bank: string; account: string}; deposits_inr: number[]; forward_share: number; note: string}) {
  return {victims: f.deposits_inr.length, mule: `${f.mule.bank}:${f.mule.account}`, collector: `${f.collector.bank}:${f.collector.account}`,
    total: f.deposits_inr.reduce((a, b) => a + b, 0), forward: f.forward_share, note: f.note};
}

/** Mini case graph: accounts on a ring, an edge per payment, in a 120 x 84 view. */
export function ring(edges: Array<{from: string; to: string}>) {
  const ids = [...new Set(edges.flatMap((e) => [e.from, e.to]))].slice(0, 14);
  const pos = new Map(ids.map((id, i) => { const a = (2 * Math.PI * i) / ids.length - Math.PI / 2; return [id, [60 + 43.5 * Math.cos(a), 42 + 30 * Math.sin(a)] as const]; }));
  return {nodes: ids.map((id) => ({id, x: pos.get(id)![0], y: pos.get(id)![1]})), lines: edges.filter((e) => pos.has(e.from) && pos.has(e.to)).map((e) => ({a: pos.get(e.from)!, b: pos.get(e.to)!}))};
}
