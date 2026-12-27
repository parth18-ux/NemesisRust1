// Section A, Executive dashboard. Live: GET /api/v2/dashboard (bucket hour or day), /v2/stats, /v2/alerts/summary, /v2/drift,
// /v2/model-card and /v2/alerts. The cascade's reference row is read from results/full_eval_HI.json (see lib/facts.ts).
// On a demo server only: the replay controls of the old Live Console (POST /v2/demo/reset and /v2/demo/next, GET /v2/fixtures/mule);
// a refused call shows the server's 403 demo_route_refused. Charts are inline SVG built from the data: no style attributes.
import {useCallback, useEffect, useRef, useState, type ReactNode} from "react";
import {api} from "../lib/api";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {funnel} from "../lib/facts";
import {RECENT_ALERTS, bandLabel, toRow, type Alert} from "../lib/alerts";
import {Refresh} from "../components/Refresh";
import {fixed, money, num, words} from "../lib/transactions";
import {
  BANDS, EMPTY_REPLAY, addBatch, afterReset, cascade, entries, fail, feedBand, flaggedIn, highIn, lureLine, muleSummary, pctOf, resetReplay, ring,
  scoredIn, seriesOf, share, spark, stream, sum, type Replay,
} from "../lib/dashboard";
import {Empty, ErrorState, Loading, Reload} from "../components/States";
import {Confirm} from "../components/Confirm";

type Res<T = any> = {ok: true; v: T} | {ok: false; e: string};
const settle = <T,>(p: Promise<T>): Promise<Res<T>> => p.then((v) => ({ok: true as const, v}), (e) => ({ok: false as const, e: fail(e)}));
const pc = (v: unknown, d = 1) => (typeof v === "number" ? (v * 100).toFixed(d) + "%" : "n/a");
const Err = ({r}: {r: Res}) => (r.ok ? null : <ErrorState what="This part could not be loaded." text={r.e} />);
const Cap = ({children}: {children?: ReactNode}) => (children ? <p className="src">Source: {children}</p> : null);
const Pill = ({band}: {band: string}) => (band ? <span className={`pill p-${band}`}>{bandLabel(band)}</span> : <span className="muted">n/a</span>);
const DemoPill = () => <span className="pill p-demo plain" title="Demonstration data">Demo</span>;

export type Data = {dash: any; drift: Res; mc: Res; alerts: Res; stats: Res; lure: Res};

function Spark({values, label}: {values: number[]; label: string}) {
  const s = spark(values);
  if (!s) return null;
  return (
    <svg className="spark" viewBox="0 0 100 28" preserveAspectRatio="none" role="img" aria-label={`${label}: ${values.length} buckets, last ${values[values.length - 1]}`}>
      <polyline points={s.points} /></svg>);
}

function Kpi({label, m, sub, fmt = num, values, id}: {label: string; m?: {value?: number | null; note?: string; source?: string}; sub?: string; fmt?: (v: number) => string; values?: number[]; id?: string}) {
  const missing = m?.value === null || m?.value === undefined;
  return (
    <article className="card kpi" data-kpi={id}>
      <h3>{label}</h3>
      {missing ? <><p className="v na">not available</p><p className="sub">{m?.note ?? ""}</p></> : <><p className="v">{fmt(m!.value as number)}</p>{sub && <p className="sub">{sub}</p>}</>}
      {values && <Spark values={values} label={`${label} per bucket`} />}
      <Cap>{m?.source}</Cap>
    </article>);
}

function BarList({items, cls = () => "", label = (x) => x.name}: {items: Array<{name: string; count: number}>; cls?: (x: {name: string}) => string; label?: (x: {name: string}) => ReactNode}) {
  if (!items.length) return <p className="empty">None recorded yet.</p>;
  const max = Math.max(...items.map((x) => x.count), 1);
  return (
    <div className="bars">{items.map((x) => (
      <div className="bar-row" key={x.name}><span>{label(x)}</span><span className="n">{num(x.count)}</span>
        <svg className="dtrack" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect className={cls(x)} width={share(x.count, max)} height="6" /></svg></div>))}</div>);
}

function Activity({series, bucket}: {series: any[]; bucket: string}) {
  if (!series?.length) return <p className="empty">No stored decisions to chart yet.</p>;
  const W = 720, H = 220, L = 40, B = 26, T = 8, R = 8;
  const max = Math.max(...series.map((p) => p.total), 1), bw = (W - L - R) / series.length;
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const every = Math.max(1, Math.ceil(series.length / 8));
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Stored decisions per ${bucket} by band, ${series.length} buckets`}>
      {[0, 0.5, 1].map((f) => Math.round(max * f)).map((t) => <g key={t}><line className="gl" x1={L} x2={W - R} y1={y(t)} y2={y(t)} /><text x={L - 6} y={y(t) + 3} textAnchor="end">{t}</text></g>)}
      <line className="ax" x1={L} x2={W - R} y1={H - B} y2={H - B} />
      {series.map((p, i) => {
        let acc = 0;
        const x = L + i * bw;
        return (
          <g className="col" key={p.t}><title>{`${p.t} UTC: ${p.total} total, ${BANDS.map((b) => `${bandLabel(b)} ${p[b] || 0}`).join(", ")}`}</title>
            <rect className="hit" x={x} y={T} width={bw} height={H - T - B} />
            {BANDS.map((b) => {
              const v = p[b] || 0;
              if (!v) return null;
              const y0 = y(acc), y1 = y(acc + v);
              acc += v;
              return <rect key={b} className={`b-${b}`} x={x + bw * 0.15} y={y1} width={Math.max(1, bw * 0.7)} height={Math.max(0.5, y0 - y1)} />;
            })}
            {i % every === 0 && <text x={x + bw / 2} y={H - 8} textAnchor="middle">{String(p.t).slice(bucket === "hour" ? 5 : 0)}</text>}</g>);
      })}
    </svg>);
}

function Split({byBand}: {byBand: Record<string, number>}) {
  const total = sum(byBand);
  if (!total) return <p className="empty">No stored decisions yet.</p>;
  let x = 0;
  return (
    <>
      <svg className="dsplit" viewBox="0 0 100 14" preserveAspectRatio="none" role="img" aria-label={BANDS.map((b) => `${bandLabel(b)} ${byBand[b] || 0}`).join(", ")}>
        {BANDS.filter((b) => byBand[b]).map((b) => { const w = (100 * byBand[b]) / total, at = x; x += w; return <rect key={b} className={`b-${b}`} x={at} width={w} height="14"><title>{`${bandLabel(b)}: ${byBand[b]}`}</title></rect>; })}</svg>
      <BarList items={BANDS.map((b) => ({name: b, count: byBand[b] || 0}))} cls={(x) => "f-" + x.name} label={(x) => <Pill band={x.name} />} />
    </>);
}

/** The cascade from the engine's own counters, with the test-period reference from the committed evaluation. */
function Cascade({stats}: {stats: Res}) {
  if (!stats.ok) return <Err r={stats} />;
  const rows = cascade(stats.v), max = Math.max(...rows.map((r) => r.count), 1);
  const rowH = 26, H = rows.length * rowH + 4;
  return (
    <>
      <svg className="dfunnel" viewBox={`0 0 360 ${H}`} role="img" aria-label={`Scoring cascade: ${rows.map((r) => `${r.label} ${r.count}`).join(", ")}`}>
        {rows.map((r, i) => (
          <g key={r.key} transform={`translate(0 ${i * rowH + 2})`}>
            <text x="0" y="15">{r.label}</text>
            <rect className="trk" x="150" y="5" width="140" height="10" rx="3" />
            <rect className={`f-${r.key}`} x="150" y="5" width={r.count ? Math.max(2, (140 * r.count) / max) : 0} height="10" rx="3" />
            <text className="v" x="358" y="15" textAnchor="end">{num(r.count)}</text></g>))}
      </svg>
      <p className="small muted">Counts of this instance's own decisions (rules, then model, then graph, then analyst review).</p>
      <Cap>GET /api/v2/stats (decisions, open_cases)</Cap>
      <p className="small">Reference, test period: {pc(funnel.l1PassRate.v)} of payments cleared at level 1; block band precision {pc(funnel.blockPrecision.v)}, recall {pc(funnel.blockRecall.v)}.</p>
      <Cap>{`${funnel.l1PassRate.source} (${funnel.l1PassRate.key}, ${funnel.blockPrecision.key}, ${funnel.blockRecall.key})`}</Cap>
    </>);
}

function Health({h, drift}: {h: any; drift: Res}) {
  const row = (label: string, ok: boolean | null | "warn", text: string) => <li key={label}><span className={`dot ${ok === null ? "off" : ok === "warn" ? ok : ok ? "ok" : "bad"}`} />{label}<b>{text}</b></li>;
  const d = drift.ok ? drift.v : null;
  return (
    <article className="card" id="dash-health">
      <div className="card-h"><h2>Model and API health</h2><span className={`pill ${h.ready ? "p-ok" : "p-bad"}`}>{h.ready ? "ready" : "not ready"}</span></div>
      <ul className="checks">
        {row("Payment engine", h.engine_loaded, h.engine_loaded ? (h.hardened ? "loaded, hardened" : "loaded") : "not loaded")}
        {row("Message model", h.message_model, h.message_model ? "loaded" : "not loaded")}
        {row("PRAMAAN", h.pramaan, h.pramaan ? "loaded" : "not loaded")}
        {row("Sanctions screen", h.sanctions, h.sanctions ? "loaded" : "not loaded")}
        {row("Payee check", h.payee_check, h.payee_check ? "loaded" : "not loaded")}
        {row("Store", h.store?.reachable !== false && (h.durable ? true : "warn"), `${h.store?.kind ?? "n/a"}${h.durable ? ", durable" : ", not durable"}`)}
        {row("Automated blocking", null, h.automated_blocking ? "on" : "off: a block needs two analysts")}
        {row("Version", null, `${h.version} · ruleset ${h.ruleset}`)}
      </ul>
      <Cap>{h.source}</Cap>
      <div className="sect" id="dash-drift">
        <div className="card-h"><h3>Drift</h3>{d && <span className={`pill ${({ok: "p-ok", warn: "p-warn", alert: "p-bad"} as Record<string, string>)[d.status] ?? ""}`}>{d.status}{d.warming_up ? ", warming up" : ""}</span>}</div>
        {d ? <>
          {d.reasons?.length ? <ul className="small">{d.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul> : <p className="small muted">No drift reasons reported.</p>}
          <p className="src">Source: GET /api/v2/drift, {d.scope ?? ""}; window {num(d.window?.size)} payments; reference {d.reference ?? ""}. <a href="#/pilot">Drift detail in Operations</a></p>
        </> : <Err r={drift} />}
      </div>
    </article>);
}

function Detection({det, mc}: {det: any; mc: Res}) {
  const t = det?.demo_stream_truth, m = mc.ok ? mc.v : null, op = m?.online_parity, xg = m?.aml_models?.["XGBoost+graph"];
  return (
    <article className="card" id="dash-detection">
      <div className="card-h"><h2>Detection performance</h2></div>
      <div className="sect">
        <div className="card-h"><h3>Replay against synthetic labels</h3>{t && <DemoPill />}</div>
        {t ? <ul className="checks"><li>True positives (block band, labelled laundering)<b>{num(t.tp)}</b></li><li>False positives<b>{num(t.fp)}</b></li>
            <li>Missed labelled payments<b>{num(t.fn)}</b></li><li>Labelled payments replayed<b>{num(t.pos)}</b></li></ul>
          : <p className="small muted">not available: no demo replay has run on this instance.</p>}
        <p className="small"><b>Confirmed fraud:</b> {det?.confirmed_fraud ?? <span className="muted">not available</span>} · <span className="muted">{det?.confirmed_fraud_note ?? ""}</span></p>
        <Cap>{det?.source}</Cap>
      </div>
      <div className="sect">
        <h3>Offline evaluation (test split)</h3>
        {m ? <>
          <ul className="checks">
            {xg && <><li>XGBoost+graph PR-AUC<b>{fixed(xg.pr_auc)}</b></li><li>Precision / recall<b>{pc(xg.precision)} / {pc(xg.recall)}</b></li></>}
            {op && <><li>Served engine PR-AUC on {num(op.test_payments_scored)} test payments<b>{fixed(op.pr_auc_live)}</b></li>
              <li>Same decision as offline<b>{pc(op.same_decision_rate)}</b></li><li>Latency p50 / p99<b>{op.latency_ms_p50} / {op.latency_ms_p99} ms</b></li></>}
          </ul>
          <p className="src">Source: GET /api/v2/model-card. Dataset: {m.dataset?.aml ?? ""}. Protocol: {m.protocol?.aml ?? ""}. Synthetic data, not a bank's payments.</p>
        </> : <Err r={mc} />}
      </div>
    </article>);
}

function AlertQueue({alerts}: {alerts: Res}) {
  const list: Alert[] = alerts.ok ? alerts.v.alerts ?? [] : [];
  return (
    <article className="card" id="dash-queue">
      <div className="card-h"><h2>Recent suspicious activity</h2><a className="btn" href="#/alerts">Open alert management</a></div>
      {!alerts.ok ? <Err r={alerts} /> : !list.length ? <p className="empty">No alert has been opened yet.</p> : <>
        <div className="table-wrap"><table>
          <caption className="sr">Alerts on the most recent payments</caption>
          <thead><tr><th scope="col">Alert</th><th scope="col">Payment time (UTC)</th><th scope="col">Payer</th><th scope="col">Payee</th><th scope="col" className="r">Amount</th><th scope="col">Band</th><th scope="col">Typology</th><th scope="col">Status</th></tr></thead>
          <tbody>{list.map((a) => toRow(a)).map((r) => (
            <tr key={r.id}><td><a className="mono" href={`#/alerts/${encodeURIComponent(r.id)}`}>{r.id}</a> {r.a.demo && <DemoPill />}</td><td className="mono">{r.time}</td>
              <td className="mono">{r.payer}</td><td className="mono">{r.entity}</td>
              <td className="num r">{money(r.a.payment?.amount_paid, r.a.payment?.payment_currency)}</td><td><Pill band={r.band} /></td>
              <td>{r.typology || <span className="muted">none</span>}</td><td className="fold">{words(r.status)}</td></tr>))}</tbody>
        </table></div>
        <Cap>{`GET /api${RECENT_ALERTS} (the ${list.length} alerts with the newest payment time, of ${num(alerts.v.total)})`}</Cap></>}
    </article>);
}

function Graph({edges}: {edges: Array<{from: string; to: string}>}) {
  const g = ring(edges);
  return (
    <svg className="dgraph" viewBox="0 0 120 84" role="img" aria-label={`${g.nodes.length} accounts in the case`}>
      {g.lines.map((l, i) => <line key={i} x1={l.a[0]} y1={l.a[1]} x2={l.b[0]} y2={l.b[1]} />)}
      {g.nodes.map((n) => <circle key={n.id} cx={n.x} cy={n.y} r="3.6" />)}</svg>);
}

type Demo = {busy: boolean; running: boolean; msg: string | null; err: string | null; r: Replay; mule: ReturnType<typeof muleSummary> | null};

/** Replay controls of the old Live Console. Mounted only when the session is a demo; the server refuses them otherwise. */
export function DemoControls({onData}: {onData: () => void}) {
  const [s, setS] = useState<Demo>({busy: false, running: false, msg: null, err: null, r: EMPTY_REPLAY, mule: null});
  const stop = useRef(false), alive = useRef(true);
  const [ready, setReady] = useState(false);
  const [asking, setAsking] = useState(false);
  useEffect(() => () => { alive.current = false; stop.current = true; }, []);
  const set = (p: Partial<Demo>) => alive.current && setS((x) => ({...x, ...p}));
  const reset = async () => {
    set({busy: true, err: null, msg: "Ingesting earlier payments as account history (up to ~2 min for the full history)…"});
    try {
      const r = await resetReplay();
      set({r: afterReset(r), msg: `History loaded: ${num(r.history_ingested)} payments (${r.source}) in ${r.seconds}s`, busy: false}); setReady(true); onData();
    } catch (e) { set({err: fail(e), msg: null, busy: false}); }
  };
  const run = async () => {
    stop.current = false; set({running: true, err: null});
    try {
      const done = await stream((r) => { if (alive.current) { setS((x) => ({...x, r: addBatch(x.r, r)})); onData(); } }, () => stop.current);
      set({running: false, msg: done ? "Replay finished" : "Replay paused"});
    } catch (e) { set({running: false, err: fail(e)}); }
    onData();
  };
  const mule = async () => {
    try { set({err: null, mule: muleSummary(await api("/v2/fixtures/mule"))}); } catch (e) { set({err: fail(e)}); }
  };
  const r = s.r, T = r.truth;
  return (
    <article className="card" id="dash-demo" data-demo-controls>
      <div className="card-h"><h2>Demo replay</h2><DemoPill /></div>
      <p className="small">Replays recorded IBM AMLworld test-period payments (synthetic) through the live L1 + L2 payment path. Load the account history first, then stream.</p>
      <div className="row-btns">
        <button type="button" className="btn" id="dm-reset" disabled={s.busy || s.running} onClick={() => setAsking(true)}>1 · Load account history</button>
        <button type="button" className="btn primary" id="dm-run" disabled={!ready || s.running || r.done} onClick={run}>2 · Stream payments</button>
        <button type="button" className="btn" id="dm-pause" disabled={!s.running} onClick={() => { stop.current = true; }}>Pause</button>
        <button type="button" className="btn" id="dm-mule" onClick={mule}>Show mule fixture</button>
      </div>
      {asking && <Confirm title="Load account history?" yes="Delete and load" onClose={() => setAsking(false)} onYes={reset}>This starts the demo server again from recorded payments. It deletes every alert,
        investigation, scored message and typing profile on this server, for everyone who uses it.</Confirm>}
      {s.err && <div className="banner err" role="alert" id="dm-err">{s.err}</div>}
      <p className="small" id="dm-status" role="status">{s.msg ?? "No replay has run in this tab."}{r.simTime ? ` · sim time ${r.simTime} UTC · ${num(r.position)} of ${num(r.total)}` : ""}</p>
      <progress className="bh-prog" max={r.total || 1} value={r.position} aria-label="Replay progress" />
      <ul className="checks" id="dm-funnel">
        <li>Scored<b>{num(r.scored)}</b></li>
        <li>L1 cleared<b>{num(r.l1)} ({pctOf(r.l1, r.scored)})</b></li>
        <li>L2 escalated (XGBoost + LightGBM)<b>{num(r.l2)}</b></li>
        <li>Verify / hold<b>{num(r.med)}</b></li>
        <li>Block + STR<b>{num(r.high)}</b></li>
        <li>L4 cases (mule clusters)<b>{num(r.openCases)}</b></li>
      </ul>
      <div className="sect"><h3>Against ground truth (demo only)</h3>
        <ul className="checks" id="dm-truth">
          <li>Precision of blocks<b>{pctOf(T.tp, T.tp + T.fp)}</b></li><li>Laundering payments blocked<b>{pctOf(T.tp, T.pos)}</b></li>
          <li>Caught / laundering seen<b>{num(T.tp)} / {num(T.pos)}</b></li><li>False blocks<b>{num(T.fp)}</b></li>
          <li>Median latency per payment<b>{r.latency === null ? "n/a" : r.latency.toFixed(2) + " ms"}</b></li></ul></div>
      {s.mule && <div className="sect" id="dm-mule-out"><h3>Mule fixture</h3>
        <p className="small">{s.mule.victims} victims pay {s.mule.mule}, which forwards {pc(s.mule.forward, 0)} to {s.mule.collector}; {money(s.mule.total)} deposited in total.</p>
        <p className="small muted">{s.mule.note}</p><Cap>GET /api/v2/fixtures/mule</Cap></div>}
      <div className="sect"><h3>Replay alert feed</h3>
        {r.feed.length ? <ul className="plainlist" id="dm-feed">{r.feed.slice(0, 8).map((a, i) => (
          <li key={i}><DemoPill /> <span className="mono">{a.from} → {a.to}</span> <span className={`pill p-${feedBand(a.decision)}`}>{a.decision === "Step-up verification" ? "Verify customer" : a.decision}</span>
            <span className="small muted"> {a.ts} · {money(a.amount, a.currency)} · {a.format} · risk {fixed(a.risk)}{a.case_id ? ` · ${String(a.case_id).replace("CASE-", "Case ")}` : ""} · label {a.truth ? "laundering" : "not laundering"}</span></li>))}</ul>
          : <p className="small muted">Blocks and holds appear here with the reasons the model gave.</p>}</div>
      {r.cases.length > 0 && <div className="sect"><h3>L4 ring linker, largest cases</h3>
        <ul className="plainlist" id="dm-cases">{r.cases.slice(0, 5).map((c) => (
          <li key={c.case_id} className="dcase"><Graph edges={c.edges} /><span><b>{String(c.case_id).replace("CASE-", "Case ")}</b> {c.alerts} blocked payments · {c.accounts} accounts · {money(c.total_amount)} moved · {(c.formats || []).join(", ")}</span></li>))}</ul></div>}
      <Cap>POST /api/v2/demo/reset, POST /api/v2/demo/next (labels are used only to report accuracy, never by the model)</Cap>
    </article>);
}

export function DashboardView({data, bucket, setBucket, isDemo, onData}: {data: Data; bucket: string; setBucket: (b: string) => void; isDemo: boolean; onData: () => void}) {
  const d = data.dash, p = d.payments, a = d.alerts, inv = d.investigations, e = d.entities;
  // a figure the server left out stays null ("not available"); an empty count map means none, which is 0
  const invBy = inv.by_status.value, byBand = p.by_band.value, closed = invBy ? invBy.closed || 0 : null, kind = d.data.kind, series = d.activity.series;
  const lure = lureLine(data.lure.ok ? data.lure.v : null);
  const note = (k: string, value: number | null, source: string) => ({value, source, note: k});
  return (
    <>
      {(isDemo || kind === "demo_stream" || kind === "mixed") && <div className="banner demo" role="note" id="dash-demo-note"><b>Demonstration data</b>
        <span>{isDemo ? "This is a demonstration server: its payments are replayed IBM AMLworld (synthetic) payments, fictional fixtures and payments typed into this site, not a bank's."
          : `${kind === "mixed" ? "Live events and " : ""}replayed IBM AMLworld (synthetic) payments.`} {d.data.note}</span></div>}
      {kind === "none" && <div className="banner" role="note">No payment is stored yet. Live events arrive through the signed webhook.{isDemo ? " Use the demo replay below to load demonstration data." : ""}</div>}
      <section className="grid kpis" aria-label="Key figures">
        <Kpi label="Payments scored" m={p.scored} sub={`live, demo and assessed together · ${num(p.seen.value)} seen incl. warm-up history`} values={seriesOf(series, scoredIn)} id="scored" />
        <Kpi label="Live events" m={p.live_events ?? {}} sub="received through the signed webhook" id="live" />
        <Kpi label="Demo payments replayed" m={p.demo_replayed ?? {}} sub="synthetic, never counted as live events" id="replayed" />
        <Kpi label="Flagged and stored" m={p.flagged} sub={`${num(p.stored.value)} stored decisions read`} values={seriesOf(series, flaggedIn)} id="flagged" />
        <Kpi label="High risk (hold, block)" m={note("the server gave no count by band", byBand ? (byBand.hold || 0) + (byBand.block || 0) : null, "stored decisions in the hold and block bands (see window)")} values={seriesOf(series, highIn)} id="high" />
        <Kpi label="Confirmed fraud" m={{value: d.detection.confirmed_fraud, source: d.detection.source, note: d.detection.confirmed_fraud_note}} id="confirmed" />
        <Kpi label="Open alerts" m={a.open} sub={`${num(a.unassigned.value)} unassigned · ${num(a.total.value)} total`} id="alerts" />
        <Kpi label="Open investigations" m={note("the server gave no count by status", closed === null || typeof inv.total.value !== "number" ? null : inv.total.value - closed, "investigations not closed")} sub={`${num(inv.sla_breached.value)} past SLA`} id="inv-open" />
        <Kpi label="Closed investigations" m={note("the server gave no count by status", closed, "investigations closed (maker-checker)")} id="inv-closed" />
        <Kpi label="Flagged payees" m={e.flagged_payees} sub={`${num(e.ring_cases.value)} ring cases · ${num(e.campaigns.value)} campaigns`} id="payees" />
        <Kpi label="Scam messages scored" m={data.lure.ok ? note("the server gives no count until it has scored a message", data.lure.v?.messages ?? null, "GET /api/v2/alerts/summary (lure detector counters)") : {value: null, note: data.lure.e}}
          sub={`${num(lure.pushed)} pushed · ${num(lure.held)} held back · ${num(lure.escalated)} payments escalated`} id="scam" />
      </section>
      <div className="grid cols-2" id="row1">
        <div className="stack"><article className="card">
          <div className="card-h"><h2>Activity</h2>
            <div className="legend">{BANDS.map((b) => <span key={b}><i className={`sw-${b}`} />{bandLabel(b)}</span>)}</div>
            <div className="seg" role="group" aria-label="Bucket">{["hour", "day"].map((b) => <button type="button" key={b} data-bucket={b} aria-pressed={b === bucket} onClick={() => setBucket(b)}>{b}</button>)}</div></div>
          <Activity series={series} bucket={bucket} />
          <Cap>{d.activity.source}</Cap>
        </article>
        <AlertQueue alerts={data.alerts} />
        <div className="grid cols-eq"><article className="card"><div className="card-h"><h2>Alert severity</h2></div>
          <h3>By priority</h3><BarList items={entries(a.by_priority.value)} cls={(x) => ({critical: "f-block", high: "f-hold", medium: "f-verify", low: "f-allow"} as Record<string, string>)[x.name] || ""} />
          <div className="sect"><h3>By status</h3><BarList items={entries(a.by_status.value)} /></div><Cap>{a.by_priority.source}</Cap></article>
        <article className="card"><div className="card-h"><h2>Investigation status</h2></div><BarList items={entries(invBy)} label={(x) => words(x.name)} />
          <div className="sect"><h3>By priority</h3><BarList items={entries(inv.by_priority.value)} /></div><Cap>{inv.by_status.source}</Cap></article></div></div>
        <div className="stack"><article className="card"><div className="card-h"><h2>Band distribution</h2></div>{byBand ? <Split byBand={byBand} /> : <Empty>not available</Empty>}<Cap>{p.by_band.source}</Cap>
          <div className="sect"><h3>Engine decisions</h3><BarList items={entries(p.by_decision.value)} /><Cap>{p.by_decision.source}</Cap></div></article>
        <Health h={d.health} drift={data.drift} /></div>
      </div>
      {isDemo && <DemoControls onData={onData} />}
      <div className="grid cols-2"><Detection det={d.detection} mc={data.mc} />
        <article className="card" id="dash-cascade"><div className="card-h"><h2>Scoring cascade</h2></div><Cascade stats={data.stats} /></article></div>
      <article className="card"><div className="card-h"><h2>Emerging patterns</h2></div>
        <div className="grid cols-eq">
          <div><h3>Typologies (temporal motifs)</h3><BarList items={d.typologies.value} label={(x) => words(x.name)} /><Cap>{d.typologies.source}</Cap></div>
          <div><h3>Top reason codes</h3><BarList items={d.reason_codes.value.slice(0, 6)} /><Cap>{d.reason_codes.source}</Cap></div></div></article>
      <p className="src">Generated {d.generated_at} from GET /api/v2/dashboard. {d.window?.note ?? ""}</p>
    </>);
}

export default function Dashboard() {
  const s = useStore(session);
  const [bucket, setBucket] = useState("hour");
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const bucketRef = useRef(bucket);
  bucketRef.current = bucket;
  useEffect(() => () => { live.current = false; }, []);
  const load = useCallback(async () => {
    setBusy(true);
    const [dash, drift, mc, alerts, stats, lure] = await Promise.all([
      settle(api(`/v2/dashboard?bucket=${bucketRef.current}`)), settle(api("/v2/drift")), settle(api("/v2/model-card")), settle(api(RECENT_ALERTS)),
      settle(api("/v2/stats")), settle(api("/v2/alerts/summary")),
    ]);
    if (!live.current) return;
    setBusy(false);
    if (!dash.ok) { setErr(dash.e); return; }
    setErr(null); setData({dash: dash.v, drift, mc, alerts, stats, lure}); setAt(Date.now());
  }, []);
  useEffect(() => { load(); }, [load, bucket]);
  // Retry reads again without a remount, and figures already read stay on screen when a refresh fails, under the reason and with the
  // time they are from: a failed read never stops a running replay
  return (
    <Reload.Provider value={load}>
      <Refresh at={at} busy={busy} onRefresh={load} />
      {err && <ErrorState what="The dashboard could not be loaded." text={err} />}
      {data ? <DashboardView data={data} bucket={bucket} setBucket={setBucket} isDemo={s.isDemo} onData={load} /> : !err && <Loading rows={8} />}
    </Reload.Provider>);
}
