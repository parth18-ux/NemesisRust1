// The money ring, RuseTect's own picture (lib/ring.ts holds the geometry): line art in olive and sage, one line per payment. With
// `play` it can be run through time; without motion it shows the end, and the same payments can always be read as a table.
import {useEffect, useMemo, useRef, useState} from "react";
import {dotAt, ringOf, rosette, totalsAt, type Pay, type Ring as R} from "../lib/ring";
import {Icon} from "./Icon";

const media = (q: string) => typeof matchMedia === "function" && matchMedia(q).matches;
export function useMedia(q: string) {
  const [on, set] = useState(() => media(q));
  useEffect(() => { const m = matchMedia(q), f = () => set(m.matches); f(); m.addEventListener("change", f); return () => m.removeEventListener("change", f); }, [q]);
  return on;
}
const RUN_MS = 12000;

/** The small mark beside the name: payers around one account. */
export const Mark = () => (
  <svg className="mark" viewBox="0 0 24 24" aria-hidden="true"><circle className="m-hub" cx="12" cy="12" r="4" />
    {[0, 1, 2, 3, 4, 5, 6].map((i) => { const a = (i * 2 * Math.PI) / 8 + Math.PI / 4; return <circle key={i} className="m-in" cx={12 + 9 * Math.cos(a)} cy={12 + 9 * Math.sin(a)} r="1.7" />; })}
    <path className="m-out" d="M16 12h6" /></svg>);

export function RingArt({r, t = Infinity, names = {}, amount, label, plain}: {r: R; t?: number; names?: Record<string, string>; amount?: (n: number) => string; label: string; plain?: boolean}) {
  const narrow = r.w < 500, {hub} = r;
  const petals = useMemo(() => rosette(hub.x, hub.y, hub.r - 5, r.nodes.filter((n) => n.side === "in").length), [r, hub]);
  return (
    <svg className={`ring ${plain ? "plain" : ""} ${narrow ? "narrow" : ""}`} viewBox={`0 0 ${r.w} ${r.h}`} role={plain ? undefined : "img"} aria-label={plain ? undefined : label} aria-hidden={plain || undefined}>
      <g className="ring-rest">{r.strands.map((s) => <path key={s.key} d={s.d} />)}</g>
      <g>{r.strands.map((s) => <path key={s.key} className={`ring-l ${s.into ? "in" : "out"} ${s.at <= t ? "on" : ""}`} d={s.d} strokeWidth={s.w} />)}</g>
      <g className="ring-dots">{r.strands.map((s) => { const p = dotAt(s, t, r.lead); return p && <circle key={s.key} className={s.into ? "in" : "out"} cx={p[0]} cy={p[1]} r={3 + s.w} />; })}</g>
      <circle className="ring-disc" cx={hub.x} cy={hub.y} r={hub.r} />
      <g className="ring-rose">{petals.map((d) => <path key={d.slice(0, 24)} d={d} />)}</g>
      <circle className="ring-core" cx={hub.x} cy={hub.y} r={hub.r * 0.32} />
      {r.nodes.map((n) => (
        <g key={n.side + n.id} className={`ring-n ${n.side} ${n.at <= t ? "on" : ""}`}><circle cx={n.x} cy={n.y} r={n.side === "out" ? n.r + 5 : n.r} />{n.side === "out" && <circle className="in2" cx={n.x} cy={n.y} r={n.r - 1} />}
          {amount && !(narrow && n.side === "in") && <text x={n.lx + (n.side === "out" && !narrow ? 6 : 0)} y={n.ly + (n.side === "out" && narrow ? 6 : 0)} textAnchor={n.anchor}>{n.side === "out" ? names[n.id] ?? n.id : amount(n.amount)}</text>}</g>))}
      {amount && <text className="ring-hub" x={hub.x} y={hub.y + hub.r + (narrow ? 18 : 24)} textAnchor="middle">{names[hub.id] ?? hub.id}</text>}
    </svg>);
}

/** The picture with its controls and running totals. `zero` is the clock time of minute 0, shown as HH:MM. */
export function MoneyRing({pays, hub, names, amount, zero, auto}: {pays: Pay[]; hub?: string; names?: Record<string, string>; amount: (n: number) => string; zero: number; auto?: boolean}) {
  const narrow = useMedia("(max-width:700px)");
  const r = useMemo(() => ringOf(pays, {narrow, hub}), [pays, narrow, hub]);
  const [t, setT] = useState(Infinity), [run, setRun] = useState(false);
  const box = useRef<HTMLDivElement>(null), at = useRef(t);
  at.current = t;
  const start = r?.start ?? 0, end = r?.end ?? 0;
  const play = () => { if (at.current >= end) setT(start); setRun(true); };
  useEffect(() => { // once, when it first comes into view, and not for a reader who asked for less motion
    if (!auto || !box.current || media("(prefers-reduced-motion:reduce)")) return;
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) { io.disconnect(); play(); } }, {threshold: 1 / 3});
    io.observe(box.current);
    return () => io.disconnect();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!run) return;
    let id = 0, last = performance.now();
    const step = (now: number) => {
      const next = Math.max(at.current, start) + ((now - last) / RUN_MS) * (end - start);
      last = now; at.current = next; setT(next);
      if (next >= end) setRun(false); else id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [run, start, end]);
  if (!r) return null;
  const now = Math.min(Math.max(t, start), end), s = totalsAt(r, now), all = totalsAt(r, end);
  const clock = new Date(zero + Math.round(now) * 60000).toISOString().slice(11, 16);
  const said = `${clock}: ${s.n} of ${all.n} payments in, ${amount(s.paid)} received, ${amount(s.sent)} sent on, ${amount(s.left)} left`;
  return (
    <div className="ring-box" ref={box}>
      <RingArt r={r} t={now} names={names} amount={amount} label={`Money ring: ${r.nodes.filter((n) => n.side === "in").length} payers sent ${amount(all.paid)} to one account, which sent ${amount(all.sent)} on and kept ${amount(all.left)}.`} />
      <div className="ring-ctl">
        <button type="button" className="btn icon" data-ring-play aria-label={run ? "Pause" : "Play the payments in order"} onClick={() => (run ? setRun(false) : play())}><Icon name={run ? "pause" : "play"} /></button>
        <input type="range" min={start} max={end} step="any" value={now} aria-label="Time" aria-valuetext={said} onChange={(e) => { setRun(false); setT(+e.target.value); }} />
        <output className="num">{clock}</output>
      </div>
      <dl className="ring-tot"><div><dt>Paid in</dt><dd className="num">{amount(s.paid)}</dd></div><div><dt>Sent on</dt><dd className="num">{amount(s.sent)}</dd></div><div><dt>Left in the account</dt><dd className="num">{amount(s.left)}</dd></div></dl>
      {r.rest.length > 0 && <p className="small muted">{r.hidden} more accounts with smaller amounts are in the totals, not in the picture.</p>}
    </div>);
}

/** The payments of a ring, for readers who want the figures and for screen readers. */
export const RingTable = ({pays, amount, zero}: {pays: Pay[]; amount: (n: number) => string; zero: number}) => (
  <details className="how-it"><summary>Read it as a table</summary><div className="table-wrap"><table><thead><tr><th scope="col">Time</th><th scope="col">From</th><th scope="col">To</th><th scope="col" className="r">Amount</th></tr></thead>
    <tbody>{[...pays].sort((a, b) => a.at - b.at).map((p, i) => <tr key={i}><td className="mono">{new Date(zero + p.at * 60000).toISOString().slice(11, 16)}</td><td className="mono">{p.from}</td><td className="mono">{p.to}</td><td className="r num">{amount(p.amount)}</td></tr>)}</tbody></table></div></details>);

const FAINT = ringOf([0, 1, 2, 3, 4, 5, 6].map((i) => ({from: "p" + i, to: "hub", amount: 1, at: i})).concat([{from: "hub", to: "c", amount: 1, at: 7}]))!;
/** The faint ring behind an empty state. It holds no data and says nothing. */
export const EmptyArt = () => <RingArt r={FAINT} label="" plain />;
