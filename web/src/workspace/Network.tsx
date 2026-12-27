// Section E, Network intelligence. Live: GET /api/v2/graph (one account's neighbourhood from stored payments, expanded one hop at
// a time), GET /api/v2/cases (the engine's ring cases, for the mule-ring view), GET /api/v2/transactions (to pick a start).
// Filters (minimum amount and risk, direction, relationship type) are applied here on the loaded graph; hops, the time range and
// the account go to the API. Keeps the DOM ids the old module used (#nw-graph, #nw-counts, #nw-panel, ...) for the smoke test.
import {useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode} from "react";
import {ApiError} from "../lib/api";
import {useRoute, parseHash} from "../lib/router";
import {useStore} from "../lib/store";
import {session} from "../lib/session";
import {toast} from "../lib/toast";
import {money, replayMule, saveJson, words} from "../lib/alerts";
import {NO_FILTERS, acctOf, elements, fetchGraph, fetchRings, flowLine, fromInput, hashOf, isPay, merge, pickStart, queryOf, related, relTypes, ringElements, stats, toInput, visible,
  type Filters, type GNode, type Loaded, type Query, type Ring, type Side} from "../lib/network";
import {arrange, cyStyle, loadCytoscape} from "../lib/cytoscape";
import {Band} from "./AlertDrawer";
import {ErrorState, Loading} from "../components/States";
import {How} from "../components/Answer";
import {EmptyArt} from "../components/Ring";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const enc = encodeURIComponent;
const num = (n: number) => n.toLocaleString("en-US");
const fmt = (v: number) => money(v);
type Sel = {kind: "node" | "edge"; id: string; move?: boolean} | null;
type Status = "idle" | "loading" | "ok" | {kind: "none" | "error"; text: string};

const totals = (s: Side) => (s.n ? Object.entries(s.amt).map(([c, v]) => money(v, c)).join(", ") + ` (${s.n} payment${s.n > 1 ? "s" : ""})` : "none");
const TxnLink = ({id}: {id: string}) => <a className="mono" href={`#/transactions/${enc(id)}`}>{id}</a>;
const Dd = ({children}: {children: ReactNode}) => <>{children}</>;

function NodePanel({L, id, onPick, onExpand, onRing, onDownload, depth}: {L: Loaded; id: string; onPick: (id: string) => void; onExpand: (id: string) => void; onRing: (name: string) => void; onDownload: () => void; depth: number}) {
  const n = L.nodes.get(id)!;
  if (n.type === "bank") {
    const held = [...L.nodes.values()].filter((x) => x.type === "account" && x.bank === n.bank);
    return <><h3>Bank <span className="mono">{n.bank}</span></h3>
      <p className="small muted">A bank node groups the loaded accounts by the bank code their stored payments carry.</p>
      <ul className="cps">{held.map((x) => <li key={x.id}><button className="link-btn" type="button" data-node={x.id} onClick={() => onPick(x.id)}>{x.account}</button></li>)}</ul></>;
  }
  const s = stats(L, id);
  const cps = [...s.cps.entries()].sort((a, b) => b[1].amt - a[1].amt);
  const centre = "#/network?" + new URLSearchParams({account: n.account, bank: n.bank, depth: String(depth)});
  return <>
    <h3>Account <span className="mono">{n.account}</span></h3>
    <dl className="kv">
      <dt>Bank</dt><dd className="mono">{n.bank}</dd>
      <dt>Position</dt><dd>{n.seed ? "seed account" : `${n.depth} hop${n.depth > 1 ? "s" : ""} from the seed`}</dd>
      <dt>Money in</dt><dd className="num">{totals(s.in)}</dd>
      <dt>Money out</dt><dd className="num">{totals(s.out)}</dd>
      <dt>Flagged</dt><dd>{s.flagged} of {s.in.n + s.out.n} loaded payments in the verify, hold or block band</dd>
      <dt>Seen</dt><dd className="mono small">{s.first || "n/a"} to {s.last || "n/a"}</dd>
    </dl>
    <div className="row-btns"><button className="btn" type="button" data-expand={id} onClick={() => onExpand(id)}>Expand one hop</button><a className="btn" href={centre}>Centre here</a></div>
    <section className="sect"><h4>Indicators from the backend</h4>{n.indicators.length ? <><ul>{n.indicators.map((i: any) => <li key={i.kind + i.name}>
      <span className="pill p-bad plain">{words(i.kind)}</span> <b>{words(i.name)}</b>{i.payments ? ` · ${i.payments} payment${i.payments > 1 ? "s" : ""}` : ""}
      {i.evidence?.length ? <div className="small">Evidence: {i.evidence.map((x: string, k: number) => <Dd key={x}>{k ? ", " : ""}<TxnLink id={x} /></Dd>)}</div> : null}
      {i.kind === "ring_case" ? <div className="small"><button className="link-btn" type="button" data-ring-view onClick={() => onRing(i.name)}>Show this ring</button>{" · "}
        <button className="link-btn" type="button" data-ring onClick={onDownload}>Download ring cases (JSON)</button></div> : null}
      <div className="small muted">{i.source}</div></li>)}</ul><p className="small muted">Leads for analyst review, not findings.</p></>
      : <p className="small muted">No motif or ring indicator on this account.</p>}</section>
    <section className="sect"><h4>Counterparties ({cps.length})</h4>{cps.length ? <ul className="cps">{cps.slice(0, 30).map(([o, c]) => <li key={o}>
      <button className="link-btn" type="button" data-node={o} onClick={() => onPick(o)}>{acctOf(o)}</button>
      <span className="small muted"> {c.sent ? `sent ${c.sent}` : ""}{c.sent && c.received ? ", " : ""}{c.received ? `received ${c.received}` : ""} · {money(c.amt, c.cur)}</span></li>)}</ul>
      : <p className="small muted">None loaded.</p>}</section>
    <section className="sect"><h4>Alerts and transactions</h4>
      {n.alerts.length ? <p className="small">{n.alerts.map((a: string, k: number) => <Dd key={a}>{k ? ", " : ""}<a className="mono" href={`#/alerts/${enc(a)}`}>{a}</a></Dd>)}</p>
        : <p className="small muted">No alert names this account in the loaded payments.</p>}
      <p className="small"><a href={"#/transactions?" + new URLSearchParams({account: n.account, bank: n.bank})}>Stored payments of this account</a></p></section>
  </>;
}

function EdgePanel({L, id, onPick, onEdge}: {L: Loaded; id: string; onPick: (id: string) => void; onEdge: (id: string) => void}) {
  const e = L.edges.get(id)!;
  const ev = e.evidence || {};
  const same = [...L.edges.values()].filter((x) => isPay(x) && x.id !== id && x.from === e.from && x.to === e.to);
  return <>
    <h3>Payment <span className="mono">{e.id}</span> {ev.demo ? <span className="pill p-demo plain" title="Demonstration data">Demo</span> : null}</h3>
    <dl className="kv">
      <dt>From</dt><dd><button className="link-btn" type="button" data-node={e.from} onClick={() => onPick(e.from)}>{acctOf(e.from)}</button></dd>
      <dt>To</dt><dd><button className="link-btn" type="button" data-node={e.to} onClick={() => onPick(e.to)}>{acctOf(e.to)}</button></dd>
      <dt>Amount</dt><dd className="num">{money(e.amount, e.currency)} · {e.format ?? ""}</dd>
      <dt>Time</dt><dd className="mono">{e.timestamp} UTC</dd>
      <dt>Band</dt><dd><Band band={e.band} /> <span className="small muted">model risk {e.risk ?? "n/a"}</span></dd>
      <dt>Motifs</dt><dd>{(e.typologies || []).map(words).join(", ") || <span className="muted">none</span>}</dd>
    </dl>
    <section className="sect"><h4>Evidence</h4><dl className="kv">
      <dt>Transaction</dt><dd id="nw-ev-txn"><TxnLink id={ev.transaction ?? e.id} /></dd>
      <dt>Event id</dt><dd>{ev.event_id ? <TxnLink id={ev.event_id} /> : <span className="muted">none (source: {ev.source})</span>}</dd>
      <dt>Alert</dt><dd>{ev.alert_id ? <a className="mono" href={`#/alerts/${enc(ev.alert_id)}`}>{ev.alert_id}</a> : <span className="muted">none</span>}</dd>
      <dt>Ledger</dt><dd className="mono small">{ev.ledger == null ? "none" : typeof ev.ledger === "object" ? JSON.stringify(ev.ledger) : String(ev.ledger)}</dd>
      <dt>Source</dt><dd>{ev.source}</dd>
    </dl></section>
    {same.length ? <section className="sect"><h4>Other payments on this pair ({same.length})</h4><ul className="cps">{same.slice(0, 30).map((x) => <li key={x.id}>
      <button className="link-btn" type="button" data-edge={x.id} onClick={() => onEdge(x.id)}>{x.id}</button> <span className="small muted">{money(x.amount, x.currency)} · {x.timestamp}</span></li>)}</ul></section> : null}
  </>;
}

function RingPanel({ring, node}: {ring: Ring | undefined; node: string | null}) {
  if (!ring) return <p className="small muted">No ring case is selected.</p>;
  const [bank, account] = node ? node.replace(/^account:/, "").split(":") : ["", ""];
  return <>
    <h3>Ring <span className="mono">{ring.case_id}</span></h3>
    <dl className="kv"><dt>Accounts</dt><dd>{ring.accounts}</dd><dt>Alerts</dt><dd>{ring.alerts}</dd><dt>Total</dt><dd className="num">{money(ring.total_amount)}</dd>
      <dt>Formats</dt><dd>{ring.formats.join(", ") || "n/a"}</dd></dl>
    <p className="small muted">Linked by the engine's L4 ring linker on this instance: a lead for analyst review, not a finding. The API returns at most 40 links per ring.</p>
    {node ? <section className="sect"><h4>Account <span className="mono">{account}</span></h4>
      <p className="small"><a className="btn" href={"#/network?" + new URLSearchParams({account, bank})}>Open its network</a></p></section> : null}
  </>;
}

export default function Network() {
  const route = useRoute();
  const demo = useStore(session).isDemo;
  const [down, setDown] = useState(false); // which way the picture was drawn
  const [q, setQ] = useState<Query | null>(null);
  const [start, setStart] = useState<{account: string; bank: string; why: string} | null>(null);
  const [L, setL] = useState<Loaded | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [f, setF] = useState<Filters>(NO_FILTERS);
  const [sel, setSel] = useState<Sel>(null);
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const [banks, setBanks] = useState(false);
  const [mode, setMode] = useState<"network" | "rings">("network");
  const [rings, setRings] = useState<Ring[] | null>(null);
  const [ringErr, setRingErr] = useState("");
  const [ringId, setRingId] = useState("");
  const [cy, setCy] = useState<any>(null);
  const [seeding, setSeeding] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const selRef = useRef<Sel>(null);
  const fresh = useRef(false);
  selRef.current = sel;
  const act = useRef({pick: (_: string) => {}, edge: (_: string) => {}, expand: (_: string) => {}});

  // the route names the account; the section rewrites the hash with history.replaceState, which the route store does not see
  useEffect(() => {
    const live = parseHash(location.hash) ?? route;
    const q0 = queryOf(live.query);
    setF(NO_FILTERS); setSel(null); setMode("network"); setAll(false); setStart(null); setL(null);
    if (q0.account) { setQ(q0); return; }
    let on = true;
    setQ(null); setStatus("loading");
    pickStart().then((s) => {
      if (!on) return;
      if (s) { setStart(s); setQ({...q0, account: s.account, bank: s.bank}); } else setStatus("idle");
    }, (e) => on && setStatus({kind: "error", text: fail(e)}));
    return () => { on = false; };
  }, [route]);

  useEffect(() => {
    if (!q?.account) return;
    const mine = ++seq.current;
    setStatus("loading");
    fetchGraph(q).then((g) => {
      if (mine !== seq.current) return;
      const next = merge(null, g);
      fresh.current = true;
      setL(next); setStatus("ok"); setText(q.account);
      setSel((p) => (p && next.nodes.has(p.id) ? p : null));
      history.replaceState(null, "", hashOf(q));
    }, (e) => {
      if (mine !== seq.current) return;
      setL(null);
      setStatus({kind: e instanceof ApiError && e.status === 404 ? "none" : "error", text: fail(e)});
    });
  }, [q]);

  // the Cytoscape instance, created once the container exists
  const hasAccount = !!q?.account;
  useEffect(() => {
    if (!hasAccount || !box.current) return;
    let live = true, inst: any, obs: MutationObserver | undefined;
    loadCytoscape().then((cytoscape) => {
      if (!live || !box.current) return;
      inst = cytoscape({container: box.current, style: cyStyle(), minZoom: 0.2, maxZoom: 4, boxSelectionEnabled: false});
      inst.on("tap", "node", (e: any) => act.current.pick(e.target.id()));
      inst.on("tap", "edge", (e: any) => { if (!e.target.hasClass("held")) act.current.edge(e.target.id()); });
      inst.on("dbltap", "node.account", (e: any) => act.current.expand(e.target.id()));
      // the colours come from the theme tokens: restyle when the theme changes
      obs = new MutationObserver(() => inst.style(cyStyle()));
      obs.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme"]});
      setCy(inst);
    }, (e) => live && setStatus({kind: "error", text: `The graph library could not be loaded: ${fail(e)}`}));
    return () => { live = false; obs?.disconnect(); inst?.destroy(); setCy(null); };
  }, [hasAccount]);

  useEffect(() => {
    if (mode === "rings" && !rings) fetchRings().then((r) => { setRings(r); setRingId((x) => x || r[0]?.case_id || ""); }, (e) => setRingErr(fail(e)));
  }, [mode, rings]);

  const view = useMemo(() => (L ? visible(L, f) : null), [L, f]);
  const ring = rings?.find((r) => r.case_id === ringId);
  const graph = useMemo(() => {
    if (mode === "rings") return ring ? {...ringElements(ring, fmt), banks: 0} : {els: [], accounts: 0, banks: 0};
    return L && view ? elements(L, view, fmt, banks) : {els: [], banks: 0};
  }, [mode, ring, L, view, banks]);

  const drawn = useRef<unknown>(null);
  // draw: money runs one way, payers before the account and payees after it
  useEffect(() => {
    if (!cy) return;
    // a filter leaves every account where it was; new data is laid out again
    const keep = drawn.current === (mode === "rings" ? ring : L) ? new Map<string, any>(cy.nodes().map((n: any) => [n.id(), {...n.position()}])) : undefined;
    const had = cy.nodes().length > 0 && !keep;
    drawn.current = mode === "rings" ? ring : L;
    cy.elements().remove();
    cy.add(graph.els);
    const s = selRef.current, seed = [...(L?.nodes.values() ?? [])].find((n) => n.seed)?.id;
    const pick = fresh.current && mode === "network" ? seed : s?.id;
    fresh.current = false;
    setDown(arrange(cy, mode === "network" ? seed : undefined, {move: had && !!s, keep}));
    if (pick) {
      const el = cy.getElementById(pick);
      if (el.length) {
        cy.elements().unselect(); el.select();
        if (!s) setSel({kind: "node", id: pick});
      }
    }
  }, [cy, graph]); // eslint-disable-line react-hooks/exhaustive-deps

  // a selection made outside the graph (panel link, search) selects and centres the element
  useEffect(() => {
    if (!cy || !sel) return;
    const el = cy.getElementById(sel.id);
    if (!el.length) return;
    cy.elements().unselect(); el.select();
    if (sel.move) cy.animate({center: {eles: el}, zoom: Math.max(cy.zoom(), 1.2)}, {duration: 250});
  }, [cy, sel]);

  const pick = (id: string, move = true) => setSel({kind: "node", id, move: move && !!cy?.getElementById(id).length});
  const expand = async (id: string) => {
    const n = L?.nodes.get(id);
    if (!L || !q || !n) return;
    try {
      const next = merge(L, await fetchGraph(q, n.account, n.bank, 1), n.depth);
      setL(next); setSel({kind: "node", id, move: true});
      toast(`Added ${next.nodes.size - L.nodes.size} nodes and ${next.edges.size - L.edges.size} edges around ${n.account}`);
    } catch (e) { toast(fail(e)); }
  };
  act.current = {pick: (id) => pick(id, false), edge: (id) => setSel({kind: "edge", id}), expand};

  const showRing = (name: string) => { setRingId(name); setMode("rings"); setSel(null); };
  const downloadRings = () => fetchRings().then((d) => saveJson("ring-cases.json", d), (e) => toast(fail(e)));
  const search = (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || !q) return;
    const [b, a] = t.includes(":") ? t.split(":", 2) : ["", t];
    const hit = [...(L?.nodes.values() ?? [])].find((n) => n.type === "account" && n.account.toLowerCase() === a.toLowerCase() && (!b || n.bank === b));
    if (hit && mode === "network") pick(hit.id); else { setMode("network"); setQ({...q, account: a, bank: b}); }
  };
  const seed = async (e: React.MouseEvent<HTMLButtonElement>) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const F = await replayMule((i, n) => setSeeding(`Replaying ${i} of ${n}…`));
      location.hash = "#/network?" + new URLSearchParams({account: F.mule.account, bank: F.mule.bank});
    } catch (err) { toast(fail(err)); btn.disabled = false; setSeeding(""); }
  };
  const zoom = (k: number) => cy?.zoom({level: cy.zoom() * k, renderedPosition: {x: cy.width() / 2, y: cy.height() / 2}});

  const meta = L?.meta;
  const na = Object.entries<string>(meta?.not_available || {});
  const focusId = sel?.kind === "node" && L?.nodes.get(sel.id)?.type === "account" ? sel.id : [...(L?.nodes.values() ?? [])].find((n) => n.seed)?.id;
  const rel = useMemo(() => (L && view && focusId ? related(L, focusId, view.pays) : []), [L, view, focusId]);
  const total = L ? [...L.edges.values()].filter(isPay).length : 0;
  const nAcct = L ? [...L.nodes.values()].filter((n) => n.type === "account").length : 0;
  const types = useMemo(() => (L ? relTypes(L.edges.values()) : []), [L]);
  const set = (p: Partial<Filters>) => setF((x) => ({...x, ...p}));
  const seedId = [...(L?.nodes.values() ?? [])].find((n) => n.seed)?.id;
  const live = q?.account && L && view;
  const panelNode = sel?.kind === "node" ? sel.id : null;

  return (
    <>
      {demo && <div className="banner demo" role="note"><b>Demonstration data</b><span>These payments come from demo replays and fictional fixtures, not from a bank.</span></div>}
      <section className="card nw" aria-labelledby="nw-h">
        <div className="nw-head"><h2 id="nw-h">{mode === "rings" ? "Mule rings the engine has linked" : seedId && L ? <>{meta.truncated ? "In the loaded part of the stored payments" : "In the stored payments"}{(q?.from || q?.to) && " of this time range"}, {flowLine(L, seedId)}.</> : "Account network"}</h2>
          <p className="caption" role="note">A connection is not evidence of wrongdoing.</p></div>
        {!q?.account ? (typeof status === "object" ? <ErrorState what="The network could not be loaded." text={status.text} />
          : status === "loading" ? <Loading label="Looking for an account to start from…" rows={5} />
          : <div className="quiet"><EmptyArt /><p>No stored payment yet, so there is no network to draw.</p>
            {demo && <><p className="small">Replay the fictional mule fixture (12 victims pay one mule, who forwards to a collector) to see one:</p>
              <p><button className="btn primary" type="button" id="nw-seed" onClick={seed}>{seeding || "Load demonstration network"}</button></p></>}</div>) : <>
        <form className="nw-find" id="nw-form" role="search" onSubmit={search}>
          <label className="field grow"><span className="sr">Search account</span><input id="nw-search" type="search" list="nw-accts" placeholder="Find an account, or bank:account" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" /></label>
          <datalist id="nw-accts">{view?.accts.map((n) => <option key={n.id} value={n.account} />)}</datalist>
          <button className="btn primary" type="submit">Find</button>
          <div className="seg" role="group" aria-label="View">
            <button type="button" id="nw-m-net" aria-pressed={mode === "network"} onClick={() => setMode("network")}>Network</button>
            <button type="button" id="nw-m-ring" aria-pressed={mode === "rings"} onClick={() => setMode("rings")}>Mule rings</button></div>
        </form>
        {start && <p className="small muted">No account named: starting from <span className="mono">{start.bank}:{start.account}</span>, {start.why}.</p>}
        <div id="nw-msg">
          {status === "loading" && <Loading label={`Loading the network of ${q.account}…`} rows={2} />}
          {typeof status === "object" && (status.kind === "none"
            ? <div className="banner" role="alert">No stored payment names account <span className="mono">{q.account}</span>{q.bank ? ` at bank ${q.bank}` : ""}{q.from || q.to ? " in this time range" : ""}.</div>
            : <ErrorState what="The network could not be loaded." text={status.text} onRetry={cy ? () => setQ({...q}) : undefined /* no graph library: load the page again */} />)}
          {meta && status === "ok" && <>
            {meta.truncated && <div className="banner" role="note">The graph reached a limit ({meta.limits?.accounts} accounts, {num(meta.limits?.payments ?? 0)} payments): narrow the time range or the depth to see everything.</div>}</>}
        </div>
        <div className="nw-main">
          <div className="nw-filters" id="nw-filters" role="group" aria-label="Filters">
            {mode === "network" ? <>
              <div className="nw-fh"><h3>Filters</h3><button className="link-btn" type="button" id="nw-reset" onClick={() => set(NO_FILTERS)}>Reset</button></div>
              <label className="field">Minimum risk score: <span className="mono" id="nw-risk-v">{f.risk.toFixed(2)}</span>
                <input id="nw-risk" type="range" min="0" max="1" step="0.05" value={f.risk} onChange={(e) => set({risk: +e.target.value})} /></label>
              <div className="field" role="group" aria-label="Hops from seed">Hops from seed
                <div className="seg">{[1, 2, 3].map((d) => <button key={d} type="button" data-hops={d} aria-pressed={q.depth === d} onClick={() => q.depth !== d && setQ({...q, depth: d})}>{d}</button>)}</div></div>
              <label className="field">Relationship type<select id="nw-rel" value={f.rel} onChange={(e) => set({rel: e.target.value})}>
                <option value="">All payments</option><option value="flagged">Flagged (verify, hold, block)</option><option value="motif">Any motif</option>
                {types.map((t) => <option key={t} value={"t:" + t}>{words(t)}</option>)}</select></label>
              <label className="field">Min amount<input id="nw-min" type="number" min="0" step="any" inputMode="decimal" value={f.min || ""} placeholder="0" onChange={(e) => set({min: Math.max(0, +e.target.value || 0)})} /></label>
              <label className="field">Direction<select id="nw-dir" value={f.dir} onChange={(e) => set({dir: e.target.value as Filters["dir"]})}>
                <option value="all">All payments</option><option value="out">Money out of the seed</option><option value="in">Money into the seed</option></select></label>
              <label className="field">From (UTC)<input id="nw-from" type="datetime-local" value={toInput(q.from)} onChange={(e) => setQ({...q, from: fromInput(e.target.value)})} /></label>
              <label className="field">To (UTC)<input id="nw-to" type="datetime-local" value={toInput(q.to)} onChange={(e) => setQ({...q, to: fromInput(e.target.value)})} /></label>
              <label className="check"><input type="checkbox" id="nw-banks" checked={banks} onChange={(e) => setBanks(e.target.checked)} /> Show the banks</label>
              <How label="What each filter does"><p>Risk, type, amount and direction filter the loaded payments here. Hops and the time range are sent to the API and reload the graph.</p></How></>
            : <>
              <div className="nw-fh"><h3>Mule rings</h3></div>
              {ringErr ? <p className="small err" role="alert">{ringErr}</p> : !rings ? <Loading label="Loading ring cases…" />
                : rings.length ? <ul className="cps" id="nw-rings">{rings.map((r) => <li key={r.case_id}>
                  <button className="link-btn" type="button" data-ring-id={r.case_id} aria-pressed={r.case_id === ringId} onClick={() => { setRingId(r.case_id); setSel(null); }}>{r.case_id}</button>
                  <span className="small muted"> {r.accounts} accounts · {money(r.total_amount)}</span></li>)}</ul>
                  : <p className="small muted">The engine has linked no ring case on this instance yet.</p>}
              <p className="small muted">Rings come from the engine's L4 ring linker, not from this page.</p></>}
          </div>
          <div className="nw-view">
            <div className="nw-bar"><span id="nw-counts" className="small" role="status" aria-live="polite">{mode === "rings"
              ? (ring ? <><b>{ring.accounts}</b> accounts in ring <span className="mono">{ring.case_id}</span> · {rings?.length ?? 0} ring cases</> : "Mule rings")
              : live && <><b>{num(view.accts.length)}</b> of {num(nAcct)} accounts · <b>{num(view.pays.length)}</b> of {num(total)} payments · {num((graph as any).banks)} banks</>}</span>
              <span className="sp" /><button className="btn icon" type="button" id="nw-in" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
              <button className="btn icon" type="button" id="nw-out" aria-label="Zoom out" onClick={() => zoom(1 / 1.25)}>&minus;</button>
              <button className="btn" type="button" id="nw-fit" onClick={() => cy?.fit(undefined, 30)}>Fit</button></div>
            <div id="nw-graph" ref={box} className="nw-graph" role="img" aria-label={`Account network graph. The tables below list the same ${mode === "rings" ? "ring links" : "accounts and payments"}.`} />
            <div className="legend nw-legend" aria-label="Legend">
              <span><b>Money runs {down ? "top to bottom" : "left to right"}.</b></span>
              <span><i className="sw-allow" />allow</span><span><i className="sw-verify" />verify</span><span><i className="sw-hold" />hold</span><span><i className="sw-block" />block</span><span><i className="sw-shadow_review" />not scored</span>
              <span><i className="lg-flag" />has flagged payments</span><span><i className="lg-ind" />backend motif or ring indicator</span>
              {banks && <><span><i className="lg-bank" />bank</span><span><i className="lg-held" />held at</span></>}
              <span className="muted">Arrows run payer to payee; a thick line carries a motif reason code.</span>
            </div>
          </div>
          <aside id="nw-panel" className="nw-panel" aria-live="polite" aria-label="Selected entity">
            {mode === "rings" ? <RingPanel ring={ring} node={panelNode} />
              : !sel || !L || !(sel.kind === "node" ? L.nodes.has(sel.id) : L.edges.has(sel.id)) ? <p className="small muted">Select an account, a bank or a payment. Double-click an account (or use Expand) to load its neighbours.</p>
              : sel.kind === "node" ? <NodePanel L={L} id={sel.id} depth={q.depth} onPick={(id) => pick(id)} onExpand={expand} onRing={showRing} onDownload={downloadRings} />
              : <EdgePanel L={L} id={sel.id} onPick={(id) => pick(id)} onEdge={(id) => setSel({kind: "edge", id, move: false})} />}
          </aside>
        </div>
        {mode === "network" && live && <section className="nw-rel" aria-labelledby="nw-rel-h">
          <h3 id="nw-rel-h">Related accounts <span className="small muted">{focusId ? `of ${acctOf(focusId)} · ` : ""}{Math.min(all ? rel.length : 6, rel.length)} of {rel.length} · sorted by risk</span></h3>
          <div className="table-wrap"><table id="nw-related"><caption className="sr">Accounts that paid or were paid by the selected account, in the payments in view</caption>
            <thead><tr><th scope="col">Account</th><th scope="col">Relationship</th><th scope="col" className="r">Value</th><th scope="col">Score</th><th scope="col">Risk</th><th scope="col">Indicator</th></tr></thead>
            <tbody>{rel.length ? rel.slice(0, all ? rel.length : 6).map((r) => <tr key={r.id}>
              <td><button className="link-btn" type="button" data-node={r.id} onClick={() => pick(r.id)}>{r.account}</button> <span className="small muted">{r.bank}</span></td>
              <td>{r.relation}</td><td className="r num">{money(r.amount, r.currency)}</td>
              <td><progress className="nw-score" max={1} value={r.score} aria-label={`Model risk ${r.score}`} /> <span className="mono small">{r.score.toFixed(2)}</span></td>
              <td><Band band={r.band} /></td><td>{r.indicator || <span className="muted">none</span>}</td></tr>)
              : <tr><td colSpan={6} className="empty">No related account passes these filters.</td></tr>}</tbody></table></div>
          {rel.length > 6 && <button className="btn" type="button" id="nw-rel-all" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${rel.length}`}</button>}
          <p className="small muted">Score is the highest model risk (0 to 1) of the payments between the two accounts; risk is the worst band among them.</p>
        </section>}
        <details className="nw-list"><summary>Graph as tables (text alternative)</summary>
          {mode === "rings" ? <div className="table-wrap" id="nw-table"><table><caption className="sr">Links of ring {ring?.case_id}, {ring?.edges.length ?? 0}</caption>
            <thead><tr><th scope="col">From</th><th scope="col">To</th><th scope="col" className="r">Amount</th></tr></thead>
            <tbody>{ring?.edges.map((e, i) => <tr key={i}><td className="mono">{e.from}</td><td className="mono">{e.to}</td><td className="r num">{money(e.amount)}</td></tr>)}</tbody></table></div>
          : live && <>
            <div className="table-wrap"><table id="nw-nodes"><caption className="sr">Accounts in view, {view.accts.length}</caption>
              <thead><tr><th scope="col">Account</th><th scope="col">Bank</th><th scope="col">Hops</th><th scope="col" className="r">Flagged payments</th><th scope="col">Indicators</th></tr></thead>
              <tbody>{view.accts.map((n: GNode) => <tr key={n.id}><td><button className="link-btn" type="button" data-node={n.id} onClick={() => pick(n.id)}>{n.account}</button></td><td className="mono">{n.bank}</td>
                <td>{n.seed ? "seed" : n.depth}</td><td className="r num">{stats(L, n.id).flagged}</td>
                <td>{n.indicators.map((i: any) => words(i.name)).join(", ") || <span className="muted">none</span>}</td></tr>)}</tbody></table></div>
            <div className="table-wrap" id="nw-table"><table><caption className="sr">Payments in view, {view.pays.length}</caption>
              <thead><tr><th scope="col">Time (UTC)</th><th scope="col">From</th><th scope="col">To</th><th scope="col" className="r">Amount</th><th scope="col">Band</th><th scope="col">Motifs</th><th scope="col">Evidence</th></tr></thead>
              <tbody>{view.pays.length ? [...view.pays].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1)).map((e) => <tr key={e.id}><td className="mono">{e.timestamp}</td><td className="mono">{acctOf(e.from)}</td><td className="mono">{acctOf(e.to)}</td>
                <td className="r num">{money(e.amount, e.currency)}</td><td><Band band={e.band} /></td><td>{(e.typologies || []).map(words).join(", ") || <span className="muted">none</span>}</td>
                <td><button className="link-btn" type="button" data-edge={e.id} onClick={() => setSel({kind: "edge", id: e.id, move: false})}>{e.id}</button></td></tr>)
                : <tr><td colSpan={7} className="empty">No payment passes these filters.</td></tr>}</tbody></table></div></>}
        </details>
        <How label="What this view holds, and what it leaves out">
          {meta?.data && <p>Data: {meta.data}{meta.window?.note ? `. ${meta.window.note}` : ""}</p>}
          {na.length > 0 && <p className="na">Not available in this data: {na.map(([k, why], i) => <Dd key={k}>{i ? "; " : ""}<b>{words(k)}</b> <span className="muted">({why})</span></Dd>)}</p>}
          <p>Built from stored payments only, so devices, shared IPs, VPAs, customers and merchants do not appear. Highlights are the backend's motif and ring indicators; nothing here infers a structure.
            At most {meta?.limits?.accounts ?? 100} accounts and {num(meta?.limits?.payments ?? 1000)} payments are drawn; a ring shows at most 40 links. Risk, type, amount and direction filters act on what is loaded, so a hidden payment is still stored.</p>
          <p>Graph drawn with <a href="https://js.cytoscape.org" rel="noopener">Cytoscape.js</a> (MIT, <a href="/assets/vendor/cytoscape.LICENSE.txt">licence</a>).</p></How>
        </>}
        <p className="src cap">Source: GET /api/v2/graph and GET /api/v2/cases (stored payments only; one edge per payment, evidence ids on each)</p>
      </section>
    </>
  );
}
