// The money ring: many payers into one account, then out to the next. Geometry only, from a list of payments, so the landing page, the
// case page, a payment and an alert draw the same picture. Nothing here is invented: every line is one payment, its weight is the amount.
export type Pay = {from: string; to: string; amount: number; /** minutes, from any zero */ at: number};
type P = readonly [number, number];
export type Strand = {key: number; d: string; pts: readonly [P, P, P]; w: number; at: number; amount: number; into: boolean};
export type Node = {id: string; x: number; y: number; r: number; amount: number; n: number; at: number; side: "in" | "out"; anchor: "start" | "middle" | "end"; lx: number; ly: number};
export type Ring = {w: number; h: number; hub: {id: string; x: number; y: number; r: number}; strands: Strand[]; nodes: Node[]; start: number; end: number; lead: number; hidden: number; /** payments of the accounts not drawn */ rest: Array<{into: boolean; at: number; amount: number}>};

export const MAX_SIDE = 18; // accounts drawn on one side; the rest are counted, not drawn

/** The account most payments touch; between equals, the one that both receives and sends. `among` limits the choice. */
export function hubOf(pays: Pay[], among?: Set<string>): string | null {
  const c = new Map<string, [number, number]>();
  for (const p of pays) for (const [id, i] of [[p.from, 1], [p.to, 0]] as const) { const x = c.get(id) ?? [0, 0]; x[i]++; c.set(id, x); }
  let best: string | null = null, top = -1;
  for (const [id, [i, o]] of c) { const s = i + o + (i && o ? 0.5 : 0); if (s > top && (!among || among.has(id))) { top = s; best = id; } }
  return best;
}

export const bez = ([a, c, b]: Strand["pts"], u: number): P => [0, 1].map((i) => (1 - u) ** 2 * a[i] + 2 * u * (1 - u) * c[i] + u * u * b[i]) as unknown as P;
const f = (n: number) => n.toFixed(1);
const RAD = Math.PI / 180;

/** `narrow` draws it top to bottom for a phone. `hub` names the account at the centre; by default the one with most payments. */
export function ringOf(pays: Pay[], {narrow = false, hub = hubOf(pays)}: {narrow?: boolean; hub?: string | null} = {}): Ring | null {
  const mine = pays.filter((p) => (p.to === hub) !== (p.from === hub)).sort((a, b) => a.at - b.at);
  if (!hub || !mine.length) return null;
  const G = narrow ? {w: 360, h: 470, x: 180, y: 268, r: 40, rx: 150, ry: 222, from: 194, to: 346, out: [90, 40] as const} : {w: 1000, h: 480, x: 570, y: 240, r: 54, rx: 440, ry: 212, from: 254, to: 106, out: [0, 48] as const};
  const max = Math.max(...mine.map((p) => p.amount), 1), sides = {in: [] as Node[], out: [] as Node[]}, at = new Map<string, Node>();
  for (const p of mine) {
    const side = p.to === hub ? "in" : "out", id = side === "in" ? p.from : p.to, key = side + id;
    const n = at.get(key);
    if (n) { n.amount += p.amount; n.n++; } else { const x: Node = {id, side, amount: p.amount, n: 1, at: p.at, x: 0, y: 0, r: 0, anchor: "middle", lx: 0, ly: 0}; at.set(key, x); sides[side].push(x); }
  }
  let hidden = 0;
  for (const s of ["in", "out"] as const) {
    if (sides[s].length > MAX_SIDE) { const keep = new Set([...sides[s]].sort((a, b) => b.amount - a.amount).slice(0, MAX_SIDE)); hidden += sides[s].length - MAX_SIDE; sides[s] = sides[s].filter((n) => keep.has(n)); }
    const k = sides[s].length, big = Math.max(...sides[s].map((n) => n.amount), 1);
    sides[s].forEach((n, i) => {
      const u = k === 1 ? 0.5 : i / (k - 1);
      const deg = s === "in" ? G.from + u * (G.to - G.from) : G.out[0] + (k === 1 ? 0 : (u - 0.5) * 2 * G.out[1]);
      const [rx, ry] = s === "in" ? [G.rx, G.ry] : narrow ? [150, 158] : [300, 190];
      n.x = G.x + rx * Math.cos(deg * RAD); n.y = G.y + ry * Math.sin(deg * RAD);
      n.r = (narrow ? 4 : 5) + (narrow ? 5 : 8) * Math.sqrt(n.amount / big);
      const left = s === "in" && !narrow && !(k > 6 && (i === 0 || i === k - 1)); // the outermost two are named on their free side
      n.anchor = left ? "end" : narrow ? "middle" : "start";
      n.lx = narrow ? n.x : n.x + (left ? -1 : 1) * (n.r + 9);
      n.ly = narrow ? n.y + (s === "in" ? -n.r - 7 : n.r + 17) : n.y + 6;
    });
  }
  const rest: Ring["rest"] = [];
  const seen = new Map<Node, number>();
  const strands = mine.flatMap((p, key): Strand[] => {
    const into = p.to === hub, n = at.get((into ? "in" : "out") + (into ? p.from : p.to))!;
    if (!n.r) { rest.push({into, at: p.at, amount: p.amount}); return []; }
    const j = seen.get(n) ?? 0; seen.set(n, j + 1);
    const dx = G.x - n.x, dy = G.y - n.y, bend = into && n.n === 1 ? 0.2 : (n.n === 1 ? 0 : (j / (n.n - 1) - 0.5) * (into ? 0.5 : 0.9));
    const c: P = [n.x + dx * 0.5 - dy * bend, n.y + dy * 0.5 + dx * bend];
    const pts = (into ? [[n.x, n.y], c, [G.x, G.y]] : [[G.x, G.y], c, [n.x, n.y]]) as unknown as Strand["pts"];
    return [{key, pts, into, at: p.at, amount: p.amount, w: 0.9 + 2.6 * (p.amount / max), d: `M${f(pts[0][0])} ${f(pts[0][1])}Q${f(c[0])} ${f(c[1])} ${f(pts[2][0])} ${f(pts[2][1])}`}];
  });
  const t0 = mine[0].at, span = mine[mine.length - 1].at - t0, lead = Math.max(span / 26, 0.5);
  return {w: G.w, h: G.h, hub: {id: hub, x: G.x, y: G.y, r: G.r}, strands, nodes: [...sides.in, ...sides.out], start: t0 - lead, end: t0 + span + lead, lead, hidden, rest};
}

/** The box around what is drawn: a ring of two accounts is not a small thing in a tall empty box, and a long name is not cut off. */
export function used(r: Ring, label: (n: Node) => string = () => ""): [number, number, number, number] {
  const ch = r.w < 500 ? 7.3 : 10.3; // one monospace character at the size of .ring text
  const ys = [r.hub.y - r.hub.r, r.hub.y + r.hub.r + 28, ...r.nodes.flatMap((n) => [n.y - n.r - 6, n.y + n.r + 6, n.ly - 14, n.ly + 8]), ...r.strands.map((s) => bez(s.pts, 0.5)[1])];
  const xs = r.nodes.flatMap((n) => { const l = label(n).length * ch; return n.anchor === "end" ? [n.lx - l] : n.anchor === "start" ? [n.lx + l + 8] : [n.lx - l / 2, n.lx + l / 2]; });
  const left = Math.min(0, ...xs.map((x) => x - 2)), top = Math.max(0, Math.min(...ys) - 6);
  return [left, top, Math.max(r.w, ...xs.map((x) => x + 2)) - left, Math.min(r.h, Math.max(...ys) + 6) - top];
}

/** Where a payment's dot is at `t`: it reaches the centre at its own time, and leaves the centre at its own time. Null when at rest. */
export function dotAt(s: Strand, t: number, lead: number): P | null {
  const u = s.into ? (t - s.at + lead) / lead : (t - s.at) / lead;
  return u <= 0 || u >= 1 ? null : bez(s.pts, u);
}
/** Paid in, sent on and what is left at the centre at `t`. */
export function totalsAt(r: Ring, t: number) {
  let paid = 0, sent = 0, n = 0;
  for (const s of [...r.strands, ...r.rest]) if (s.at <= t) { if (s.into) { paid += s.amount; n++; } else sent += s.amount; }
  return {paid, sent, left: Math.round((paid - sent) * 100) / 100, n};
}

/** The engraved rosette at the centre: one petal per payer, three turns of the same curve. */
export function rosette(x: number, y: number, r: number, petals: number): string[] {
  const n = Math.max(5, Math.min(petals, 18));
  return [0, 1, 2].map((k) => {
    const pts = Array.from({length: 181}, (_, i) => { const a = (i * 2 * RAD), q = r * (0.74 + 0.2 * Math.cos(n * a + (k * 2 * Math.PI) / 3)); return `${f(x + q * Math.cos(a))} ${f(y + q * Math.sin(a))}`; });
    return "M" + pts.join("L") + "Z";
  });
}

type Fixture = {start: string; gap_minutes: number; mule: {bank: string; account: string}; collector: {bank: string; account: string}; deposits_inr: number[]; forward_share: number};
/** fixtures/mule_replay.json as payments, the way POST /api/v2/assess replays it: each deposit is sent on one minute later. */
export const fixturePays = (x: Fixture): Pay[] => x.deposits_inr.flatMap((amount, i) => [
  {from: `V${String(i + 1).padStart(2, "0")}`, to: x.mule.account, amount, at: i * x.gap_minutes},
  {from: x.mule.account, to: x.collector.account, amount: Math.round(amount * x.forward_share * 100) / 100, at: i * x.gap_minutes + 1}]);
