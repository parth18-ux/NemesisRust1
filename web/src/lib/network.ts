// Network intelligence (section E): data mapping and filters, kept apart from the components so Vitest can check them.
// Ported from service/static/assets/js/network.js. Every number shown comes from GET /api/v2/graph or /api/v2/cases;
// highlights come from the backend's indicators (motif reason codes, ring cases) only, nothing here infers a structure.
import {isFlagged, money} from "./alerts";
import {api} from "./api";

export type GNode = Record<string, any>;
export type GEdge = Record<string, any>;
export type Loaded = {nodes: Map<string, GNode>; edges: Map<string, GEdge>; meta: any};
export type Query = {account: string; bank: string; depth: number; from: string; to: string};
/** min: smallest amount; risk: smallest model risk (0 to 1); rel: "" | "flagged" | "motif" | "t:<typology>". */
export type Filters = {min: number; risk: number; dir: "all" | "out" | "in"; rel: string};
export const NO_FILTERS: Filters = {min: 0, risk: 0, dir: "all", rel: ""};

export const acctOf = (id: string) => id.replace(/^account:/, "");
export const isPay = (e: GEdge) => e.type === "payment";
export const toInput = (t: string) => (t ? t.replace(" ", "T") : "");
export const fromInput = (v: string) => (v ? v.replace("T", " ") : "");
const BAND_RANK = ["shadow_review", "allow", "verify", "hold", "block"];

export function graphPath(q: Query, account = q.account, bank = q.bank, depth = q.depth): string {
  const p = new URLSearchParams({account, depth: String(depth)});
  if (bank) p.set("bank", bank);
  if (q.from) p.set("from", q.from);
  if (q.to) p.set("to", q.to);
  return "/v2/graph?" + p;
}

/** The query a route names: depth is kept within the API's 1 to 3. */
export function queryOf(p: URLSearchParams): Query {
  return {account: p.get("account") || "", bank: p.get("bank") || "", depth: Math.min(3, Math.max(1, +(p.get("depth") || 0) || 1)), from: p.get("from") || "", to: p.get("to") || ""};
}

export function hashOf(q: Query): string {
  const p = new URLSearchParams({account: q.account});
  if (q.bank) p.set("bank", q.bank);
  if (q.depth !== 1) p.set("depth", String(q.depth));
  if (q.from) p.set("from", q.from);
  if (q.to) p.set("to", q.to);
  return "#/network?" + p;
}

/**
 * Adds a /v2/graph response to what is loaded (returns a new Loaded); an account seen twice keeps the union of its alerts and
 * indicators. `hops` is the depth of the response's own seed in the loaded graph (0 for a fresh load, more for an expansion).
 */
export function merge(base: Loaded | null, g: any, hops = 0): Loaded {
  const nodes = new Map([...(base?.nodes ?? [])].map(([k, v]) => [k, structuredClone(v)]));
  const edges = new Map(base?.edges ?? []);
  for (const n of g.nodes as GNode[]) {
    const old = nodes.get(n.id);
    if (!old) { nodes.set(n.id, {...structuredClone(n), seed: hops === 0 && n.seed, depth: (n.depth ?? 0) + hops}); continue; }
    if (n.type !== "account") continue;
    old.alerts = [...new Set([...old.alerts, ...n.alerts])];
    for (const i of n.indicators) {
      const k = old.indicators.findIndex((x: any) => x.kind === i.kind && x.name === i.name);
      if (k < 0) old.indicators.push(i); else if ((i.payments ?? 0) > (old.indicators[k].payments ?? 0)) old.indicators[k] = i;
    }
    old.depth = Math.min(old.depth, n.depth + hops);
  }
  for (const e of g.edges as GEdge[]) edges.set(e.id, e);
  return {nodes, edges, meta: base?.meta ?? g};
}

/** The relationship types the loaded payments offer: flagged, motif, and each typology (reason code) seen on a payment. */
export function relTypes(edges: Iterable<GEdge>): string[] {
  const t = new Set<string>();
  for (const e of edges) if (isPay(e)) for (const m of e.typologies ?? []) t.add(m);
  return [...t].sort();
}

const relOk = (e: GEdge, rel: string) =>
  !rel || (rel === "flagged" ? isFlagged(e.band) : rel === "motif" ? !!e.typologies?.length : (e.typologies ?? []).includes(rel.slice(2)));

/** The payments and accounts the filters keep. Direction follows money from (out) or back to (in) the seed account. */
export function visible(L: Loaded, f: Filters) {
  const pays = [...L.edges.values()].filter((e) => isPay(e) && (e.amount ?? 0) >= f.min && (e.risk ?? 0) >= f.risk && relOk(e, f.rel));
  const seeds = [...L.nodes.values()].filter((n) => n.seed).map((n) => n.id);
  let kept = pays;
  if (f.dir !== "all") {
    const [a, b] = f.dir === "out" ? ["from", "to"] : ["to", "from"];
    const reach = new Set(seeds);
    for (let grew = true; grew;) {
      grew = false;
      for (const e of pays) if (reach.has(e[a]) && !reach.has(e[b])) { reach.add(e[b]); grew = true; }
    }
    kept = pays.filter((e) => reach.has(e[a]));
  }
  const accts = new Set(seeds);
  kept.forEach((e) => { accts.add(e.from); accts.add(e.to); });
  return {pays: kept, accts: [...accts].map((id) => L.nodes.get(id)!).filter(Boolean), allPays: pays.length};
}

export type Side = {n: number; amt: Record<string, number>};
export type Cp = {sent: number; received: number; amt: number; cur: string; risk: number; band: string; motifs: Set<string>};
/** In and out totals, flagged count and counterparties of one account over the loaded payments. */
export function stats(L: Loaded, id: string) {
  const s = {in: {n: 0, amt: {}} as Side, out: {n: 0, amt: {}} as Side, flagged: 0, cps: new Map<string, Cp>(), first: "", last: ""};
  for (const e of L.edges.values()) {
    if (!isPay(e) || (e.from !== id && e.to !== id)) continue;
    const side = e.from === id ? s.out : s.in, other = e.from === id ? e.to : e.from, cur = e.currency || "";
    side.n++;
    side.amt[cur] = (side.amt[cur] || 0) + (e.amount || 0);
    if (isFlagged(e.band)) s.flagged++;
    const c = s.cps.get(other) || {sent: 0, received: 0, amt: 0, cur, risk: 0, band: e.band ?? "allow", motifs: new Set<string>()};
    c[e.from === id ? "sent" : "received"]++;
    c.amt += e.amount || 0;
    c.risk = Math.max(c.risk, e.risk ?? 0);
    if (BAND_RANK.indexOf(e.band) > BAND_RANK.indexOf(c.band)) c.band = e.band;
    for (const m of e.typologies ?? []) c.motifs.add(m);
    s.cps.set(other, c);
    if (!s.first || e.timestamp < s.first) s.first = e.timestamp;
    if (!s.last || e.timestamp > s.last) s.last = e.timestamp;
  }
  return s;
}

export type Related = {id: string; account: string; bank: string; relation: string; amount: number; currency: string; score: number; band: string; indicator: string};
/** Accounts that paid or were paid by `id` in the payments in view, riskiest first (by the worst payment's model risk). */
export function related(L: Loaded, id: string, pays: GEdge[]): Related[] {
  const sub: Loaded = {...L, edges: new Map(pays.map((e) => [e.id, e]))};
  return [...stats(sub, id).cps.entries()].map(([o, c]) => {
    const n = L.nodes.get(o);
    const ind = [...c.motifs].map((m) => m.replace(/_/g, " ")).concat((n?.indicators ?? []).filter((i: any) => i.kind === "ring_case").map((i: any) => `ring ${i.name}`));
    return {id: o, account: n?.account ?? acctOf(o), bank: n?.bank ?? "",
      relation: [c.received ? `paid it ${c.received}×` : "", c.sent ? `paid by it ${c.sent}×` : ""].filter(Boolean).join(", "),
      amount: c.amt, currency: c.cur, score: c.risk, band: c.band, indicator: ind.join(", ")};
  }).sort((a, b) => b.score - a.score || b.amount - a.amount);
}

/** One label per account pair: parallel payments would print their labels on top of each other, so the first edge of
 *  a pair carries "n payments" and their total, and the others none (each stays selectable, with its own evidence). */
export function pairLabels(pays: GEdge[], fmt: (v: number) => string): Map<string, string> {
  const groups = new Map<string, GEdge[]>();
  for (const e of pays) { const k = e.from + ">" + e.to; groups.set(k, [...(groups.get(k) || []), e]); }
  const out = new Map<string, string>();
  for (const g of groups.values()) {
    g.forEach((e, i) => out.set(e.id, g.length === 1 ? `${fmt(e.amount)}\n${(e.timestamp || "").slice(5)}`
      : i === 0 ? `${g.length} payments\n${fmt(g.reduce((a, x) => a + (x.amount || 0), 0))}` : ""));
  }
  return out;
}

/** Cytoscape elements for the payments in view: accounts, their banks, held-at links and one edge per payment. */
export function elements(L: Loaded, v: ReturnType<typeof visible>, fmt: (v: number) => string, withBanks = true) {
  const all = new Set(v.accts.map((n) => "bank:" + n.bank)), banks = withBanks ? all : [];
  const els: any[] = [];
  for (const n of v.accts) {
    const s = stats(L, n.id);
    els.push({group: "nodes", data: {id: n.id, label: `${n.account}\n${n.bank}`},
      classes: ["account", n.seed && "seed", s.flagged && "flagged", n.indicators.length && "indicator"].filter(Boolean).join(" ")});
  }
  for (const b of banks) els.push({group: "nodes", data: {id: b, label: "bank " + b.slice(5)}, classes: "bank"});
  if (withBanks) for (const n of v.accts) els.push({group: "edges", data: {id: "held:" + n.id, source: n.id, target: "bank:" + n.bank}, classes: "held"});
  const labels = pairLabels(v.pays, fmt);
  for (const e of v.pays) {
    els.push({group: "edges", data: {id: e.id, source: e.from, target: e.to, label: labels.get(e.id)},
      classes: ["pay", `b-${e.band}`, e.typologies?.length && "motif"].filter(Boolean).join(" ")});
  }
  return {els, banks: all.size};
}

/** What the account did with the money, in one sentence, from the loaded payments. The share is only given for one currency. */
export function flowLine(L: Loaded, id: string): string {
  const s = stats(L, id), name = L.nodes.get(id)?.account ?? acctOf(id), cps = [...s.cps.values()];
  const from = cps.filter((c) => c.received).length, to = cps.filter((c) => c.sent).length;
  const acc = (n: number) => `${n} account${n === 1 ? "" : "s"}`, sum = (x: Side) => Object.entries(x.amt).map(([c, v]) => money(v, c)).join(" and ");
  if (!s.in.n && !s.out.n) return `${name} has no payment here`;
  if (!s.out.n) return `${name} took in ${sum(s.in)} from ${acc(from)} and sent nothing on`;
  if (!s.in.n) return `${name} sent ${sum(s.out)} to ${acc(to)} and took nothing in`;
  const [a, ...more] = Object.keys(s.in.amt), one = !more.length && Object.keys(s.out.amt).join() === a && s.in.amt[a] > 0;
  return `${name} took in ${sum(s.in)} from ${acc(from)} and sent ${one && s.out.amt[a] <= s.in.amt[a] ? `${Math.round((100 * s.out.amt[a]) / s.in.amt[a])}% of it` : sum(s.out)} on to ${acc(to)}`;
}

export type Pt = {x: number; y: number};
/**
 * Places accounts so that money runs one way: payers before the account they pay, payees after it, left to right (top to bottom when
 * `down`). A column bends towards the centre like the money ring; a long one is split in two so its names stay readable.
 */
export function flow(ids: string[], links: Array<{from: string; to: string}>, seed: string | undefined, down = false): Map<string, Pt> {
  const next = new Map<string, Map<string, number>>(ids.map((i) => [i, new Map()]));
  for (const e of links) if (e.from !== e.to && next.has(e.from) && next.has(e.to)) { if (!next.get(e.from)!.has(e.to)) next.get(e.from)!.set(e.to, 1); if (!next.get(e.to)!.has(e.from)) next.get(e.to)!.set(e.from, -1); }
  const level = new Map<string, number>(), degree = (i: string) => next.get(i)!.size;
  const starts = [...(seed && next.has(seed) ? [seed] : []), ...[...ids].sort((a, b) => degree(b) - degree(a))];
  for (const s of starts) {
    if (level.has(s)) continue;
    level.set(s, 0);
    for (let q = [s]; q.length;) { const i = q.shift()!; for (const [o, d] of next.get(i)!) if (!level.has(o)) { level.set(o, level.get(i)! + d); q.push(o); } }
  }
  const cols = new Map<number, string[]>();
  for (const i of ids) { const l = level.get(i)!; cols.set(l, [...(cols.get(l) ?? []), i]); }
  const at = new Map<string, Pt>(), GAP = down ? 56 : 62, STEP = down ? 170 : 250, MAX = down ? 7 : 13;
  const order = [...cols.keys()].sort((a, b) => a - b), main = new Map<number, number>();
  const rows = (l: number) => Math.ceil(cols.get(l)!.length / MAX), extra = 84; // each further row of a column
  let x = 0;
  for (const l of order) { if (l !== order[0]) x += STEP; if (l < 0) { x += (rows(l) - 1) * extra; main.set(l, x); } else { main.set(l, x); x += (rows(l) - 1) * extra; } }
  for (const l of order) {
    const col = cols.get(l)!, k = rows(l), dir = l < 0 ? -1 : 1;
    if (l === 0 && seed) { const i = col.indexOf(seed); if (i >= 0) { col.splice(i, 1); col.splice(col.length >> 1, 0, seed); } } // the seed in the middle
    col.forEach((id, i) => {
      const r = i % k, inRow = Math.ceil((col.length - r) / k), j = Math.floor(i / k), u = inRow > 1 ? (2 * j) / (inRow - 1) - 1 : 0;
      const a = main.get(l)! + dir * r * extra - (l === 0 ? 0 : dir * u * u * Math.min(90, inRow * 9)), b = u * ((inRow - 1) / 2) * GAP * (k > 1 ? 1.25 : 1) + (r ? GAP * 0.6 : 0);
      at.set(id, down ? {x: b, y: a} : {x: a, y: b});
    });
  }
  return at;
}

// ---- mule rings: GET /api/v2/cases, one entry per ring case the engine's L4 linker built

export type Ring = {case_id: string; alerts: number; accounts: number; total_amount: number; formats: string[]; edges: Array<{from: string; to: string; amount: number}>};
/** The graph id of a ring edge's end ("0200_MULE01": bank, then account). Only the first underscore separates them; an account id may hold more. */
export const ringNode = (k: string) => "account:" + k.replace("_", ":");

export function ringElements(r: Ring, fmt: (v: number) => string) {
  const ids = new Set<string>();
  r.edges.forEach((e) => { ids.add(e.from); ids.add(e.to); });
  const els: any[] = [...ids].map((k) => ({group: "nodes", data: {id: ringNode(k), label: k.replace("_", "\n")}, classes: "account indicator"}));
  r.edges.forEach((e, i) => els.push({group: "edges", data: {id: `ring:${r.case_id}:${i}`, source: ringNode(e.from), target: ringNode(e.to), label: fmt(e.amount)}, classes: "pay motif"}));
  return {els, accounts: ids.size};
}

// ---- loading

/** The case report's snapshot: GET /v2/graph at depth 1 around each seed (at most 12), merged and drawn like the Network section. */
export async function snapshot(seeds: Array<{bank: string; account: string}>, fmt: (v: number) => string) {
  const got = await Promise.allSettled(seeds.slice(0, 12).map((x) => fetchGraph({account: x.account, bank: x.bank, depth: 1, from: "", to: ""})));
  let L: Loaded | null = null, failed = 0;
  for (const r of got) { if (r.status === "fulfilled") L = merge(L, r.value); else failed++; }
  if (!L) return {els: [] as any[], accounts: 0, payments: 0, failed};
  const v = visible(L, NO_FILTERS);
  return {els: elements(L, v, fmt).els, accounts: v.accts.length, payments: v.pays.length, failed};
}

export const fetchGraph = (q: Query, account = q.account, bank = q.bank, depth = q.depth) => api(graphPath(q, account, bank, depth));
export const fetchRings = (): Promise<Ring[]> => api("/v2/cases?limit=50");

/** No account named: start from the payee of the newest flagged stored payment, else of the newest payment. */
export async function pickStart() {
  const t = await api("/v2/transactions?limit=200");
  const rows: any[] = t.transactions || [];
  const r = rows.find((x) => isFlagged(x.band)) || rows[0];
  return r ? {account: r.to_account as string, bank: r.to_bank as string, why: isFlagged(r.band) ? "the payee of the newest flagged payment" : "the payee of the newest payment"} : null;
}
