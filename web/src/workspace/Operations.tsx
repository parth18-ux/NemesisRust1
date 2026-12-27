// Section J, Operations / pilot health. Live: GET /api/health, /api/v2/drift, /api/v2/live (also ?action=shadow_review) and /api/v2/dashboard?bucket=day.
// From the committed results (imported at build time, each captioned with its file): the standalone restore, the model
// rollback rehearsal, the shadow-pilot rehearsal, the load test and the live-path audit, plus the accepted audit exceptions.
import {useCallback, useEffect, useState, type ReactNode} from "react";
import {api, ApiError} from "../lib/api";
import {toast} from "../lib/toast";
import {fmt} from "../lib/facts";
import {auditState, driftRows, exceptionState, latencyStats, modelHashes, restoreGap, troubles, UNSCORED_MAX} from "../lib/ops";
import * as o from "../lib/opsFacts";
import {money, txnHref} from "../lib/transactions";
import {How} from "../components/Answer";
import {Refresh} from "../components/Refresh";
import {Src} from "../components/Src";
import {ErrorState, Loading, Reload} from "../components/States";
import {useLive} from "../lib/store";

type Res = {ok: true; v: any} | {ok: false; e: string} | null;
const settle = (p: Promise<any>): Promise<Res> => p.then((v) => ({ok: true, v}), (e) => ({ok: false, e: e instanceof ApiError ? e.explain : String(e?.message ?? e)}));
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString("en-US") : "n/a");
const fixed = (v: unknown, d = 3) => (typeof v === "number" ? v.toFixed(d) : "n/a");
const pct = (v: unknown, d = 2) => (typeof v === "number" ? fmt.pct(v, d) : "n/a");
const PILL: Record<string, string> = {ok: "p-ok", warn: "p-warn", alert: "p-bad"};
const Status = ({s}: {s?: string | null}) => <span className={`pill ${PILL[s ?? ""] ?? ""}`}>{s ?? "n/a"}</span>;
const Yes = ({v, no = "no"}: {v: boolean; no?: string}) => <span className={`pill ${v ? "p-ok" : "p-bad"}`}>{v ? "yes" : no}</span>;
const Err = ({r}: {r: Res}) => (r && !r.ok ? <ErrorState what="This signal could not be loaded." text={r.e} /> : null);
const Card = ({id, title, aside, children}: {id: string; title: string; aside?: ReactNode; children: ReactNode}) => (
  <article className="part" id={id} tabIndex={-1}><div className="card-h"><h2>{title}</h2>{aside}</div>{children}</article>);
const Row = ({label, children}: {label: string; children: ReactNode}) => <li>{label}<b>{children}</b></li>;
const copy = async (text: string, what: string) => {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast(`Could not copy ${what}`); }
};

/** The page's one answer: is the pilot running, and what needs a look. Each line leads to the part of the page with the details. */
export function Now({health, drift, live, day, unscored}: {health: Res; drift: Res; live: Res; day: Res; unscored: Res}) {
  const h = health?.ok ? health.v : null, r = o.restored;
  const gap = restoreGap({appBefore: r.appBefore.v, appAfter: r.appAfter.v, evBefore: r.evBefore.v, evAfter: r.evAfter.v, packUnchanged: r.packUnchanged.v});
  const late = o.exceptions.v.filter((e) => exceptionState(e.expires, new Date()).state === "expired");
  const list = troubles({health: h, warming: drift?.ok && drift.v.warming_up === true, quiet: live?.ok && !live.v.events?.length, unscored: unscored?.ok ? unscored.v.events?.length ?? 0 : 0,
    failed: ([[health, "The server's health could not be read", "pl-latency"], [drift, "The drift status could not be read", "pl-drift"], [live, "The live feed could not be read", "pl-latency"],
      [day, "The alert volume could not be read", "pl-volume"], [unscored, "The list of payments without a decision could not be read", "pl-unscored"]] as Array<[Res, string, string]>)
      .flatMap(([x, what, at]) => (x && !x.ok ? [{what, why: x.e, at}] : [])),
    checks: [{ok: r.pass.v && gap.preserved, what: "The restore rehearsal lost records", why: "See the last committed result.", at: "ops-restore"},
      {ok: o.rolledBack.status.v === "passed", what: "The model rollback rehearsal did not pass", why: "See the last committed result.", at: "ops-rollback"},
      {ok: o.loadTest.met.v, what: "The load test missed its target", why: "See the last committed result.", at: "ops-load"},
      {ok: !late.length, what: "A dependency audit exception has expired", why: late.map((e) => e.advisory).join(", "), at: "ops-audit"}]});
  const go = (id: string) => { const el = document.getElementById(id); el?.scrollIntoView({block: "start"}); el?.focus({preventScroll: true}); };
  return (
    <section className="answer" id="ops-now" aria-labelledby="ops-now-h">
      <div className="answer-main"><h2 className="answer-k" id="ops-now-h">The pilot on this server</h2>
        <p className="answer-v"><b className="words">{!h ? "Status not available" : !h.ready ? "Not ready" : list.length ? "Running, with things to check" : "Running as planned"}</b></p>
        <p className="answer-n">Shadow pilot: RuseTect scores a copy of the payment stream and changes no payment. These signals say whether the pilot runs as planned, not whether it is right: accuracy on a bank's real payments is not yet measured.</p></div>
      <div className="answer-side"><h3 className="answer-k">{list.length ? `To check now: ${list.length}` : "To check now"}</h3>
        {list.length ? <ul className="ops-list">{list.map((t) => <li key={t.what + t.why} data-trouble={t.at}><span className={`dot ${t.state}`} aria-hidden="true" />
          <div><b>{t.what}</b> <span className="sr">({t.state === "bad" ? "problem" : "warning"})</span><p>{t.why}</p></div>
          <button className="btn quiet" type="button" aria-label={`Details: ${t.what}`} onClick={() => go(t.at)}>Details</button></li>)}</ul>
          : <p className="muted">{h ? "Nothing. The server's health, its signals and the last rehearsals were checked." : "The signals did not arrive."}</p>}</div>
    </section>
  );
}

/** The shadow list: events whose rail or currency the payment model never saw, stored without a score or a decision. */
export function Unscored({r}: {r: Res}) {
  const rows: any[] = r?.ok ? r.v.events ?? [] : [];
  return (
    <Card id="pl-unscored" title="Payments not scored" aside={r?.ok ? <span className="pill">{num(rows.length)} listed</span> : undefined}>
      <Err r={r} />
      <p className="small">The payment model was not trained on the rail or currency of these payments, so RuseTect gives no decision on them: they are neither allowed nor held, and open no alert. The bank's own checks apply. At most the latest {UNSCORED_MAX} are listed.</p>
      {r?.ok && (rows.length ? <div className="table-wrap"><table>
        <caption className="sr">Payments stored without a score, newest first</caption>
        <thead><tr><th scope="col">Received (UTC)</th><th scope="col">Event</th><th scope="col">Payer</th><th scope="col">Payee</th><th scope="col" className="r">Amount</th><th scope="col">Why</th></tr></thead>
        <tbody>{rows.map((e) => <tr key={e.event_id}><td className="mono">{e.received_at}</td>
          <td><a className="mono" href={txnHref(e.event_id)}>{e.event_id}</a> <span className="pill">not scored</span></td>
          <td className="mono">{e.payment?.from_bank}:{e.payment?.from_account}</td><td className="mono">{e.payment?.to_bank}:{e.payment?.to_account}</td>
          <td className="num r">{money(e.payment?.amount_paid, e.payment?.payment_currency)}</td><td className="wrap">{e.unscored}</td></tr>)}</tbody>
      </table></div> : <p className="empty">No payment is waiting without a decision.</p>)}
      <p className="src cap">Source: GET /api/v2/live?action=shadow_review (the latest 200 of these events)</p>
    </Card>
  );
}

export function Live({health, drift, live, day, unscored}: {health: Res; drift: Res; live: Res; day: Res; unscored: Res}) {
  const h = health?.ok ? health.v : null;
  const d = drift?.ok ? drift.v : null;
  const t = d?.thresholds ?? {};
  const lat = latencyStats(live?.ok ? live.v.events ?? [] : []);
  const series = [...(day?.ok ? day.v.activity?.series ?? [] : [])].reverse();
  const a = day?.ok ? day.v.alerts ?? {} : {};
  const log = auditState(h?.audit);
  return (
    <>
      <Err r={health} />
      {log.warn && <div className="banner err" role="alert" id="pl-audit-warn"><span><b>Audit log not fully saved.</b> {log.unsaved} waiting in this server's memory. They are lost if it stops
        before the store takes them: check the store, then refresh.</span></div>}
      <div className="grid kpis">
        <div className="card kpi"><h3>Ready</h3><div className="v">{h ? (h.ready ? "yes" : "no") : "n/a"}</div><div className="sub">{h ? `engine ${h.engine_loaded ? "loaded" : "not loaded"}, ${h.hardened ? "hardened" : "not hardened"}` : "health unavailable"}</div></div>
        <div className="card kpi"><h3>Store</h3><div className="v">{h?.store?.kind ?? "n/a"}</div><div className="sub">{h ? (h.durable ? "durable" : "not durable") : ""}</div></div>
        <div className="card kpi"><h3>Drift</h3><div className="v">{h?.drift ?? d?.status ?? "n/a"}</div><div className="sub">{d?.reasons?.length ? `${d.reasons.length} reason(s) below` : "no reason reported"}</div></div>
        <div className="card kpi"><h3>Signing</h3><div className="v">{h?.signing?.alg ?? "n/a"}</div><div className="sub">key {h?.signing?.key_id ?? "n/a"}{h?.signing?.ephemeral ? " (ephemeral)" : ""}</div></div>
        <div className="card kpi" id="pl-audit" tabIndex={-1}><h3>Audit log kept in</h3><div className="v">{log.kept}</div><div className="sub">{log.unsaved}</div></div>
      </div>
      <div className="grid cols-2">
        <Card id="pl-drift" title="Drift" aside={d ? <><Status s={d.status} />{d.warming_up && <span className="pill plain">warming up</span>}</> : undefined}>
          <Err r={drift} />
          {d && <>
            {d.reasons?.length ? <ul className="small">{d.reasons.map((x: string) => <li key={x}>{x}</li>)}</ul> : <p className="small muted">No drift reasons reported.</p>}
            <div className="table-wrap"><table>
              <caption className="sr">Population stability index (PSI) of the score and each input against the reference</caption>
              <thead><tr><th scope="col">Signal</th><th scope="col" className="r">PSI</th><th scope="col" className="r">Payments</th><th scope="col">Status</th></tr></thead>
              <tbody>{driftRows(d).map((r) => <tr key={r.name}><td className="mono">{r.name}</td><td className="num r">{fixed(r.psi)}</td><td className="num r">{num(r.n)}</td><td><Status s={r.status} /></td></tr>)}</tbody>
            </table></div>
            <div className="sect"><h3>Band rates against the reference</h3>
              <div className="table-wrap"><table><caption className="sr">Share of decisions in each band, this window against the reference</caption>
                <thead><tr><th scope="col">Band</th><th scope="col" className="r">Window</th><th scope="col" className="r">Reference</th><th scope="col" className="r">Ratio</th><th scope="col">Status</th></tr></thead>
                <tbody>{Object.entries<any>(d.bands ?? {}).map(([b, v]) => <tr key={b}><td>{b}</td><td className="num r">{pct(v.rate)}</td><td className="num r">{pct(v.reference)}</td>
                  <td className="num r">{v.ratio === null ? "n/a" : fixed(v.ratio, 2) + "x"}</td><td>{v.checked ? <Status s={v.status} /> : <span className="muted">not checked</span>}</td></tr>)}</tbody>
              </table></div></div>
            <How><p>{d.scope ?? ""}; window {num(d.window?.size)} of {num(d.window?.capacity)} payments (minimum {num(d.window?.min_size)});
              PSI warn {t.psi_warn}, alert {t.psi_alert}; band ratio warn {t.rate_ratio_warn}x, alert {t.rate_ratio_alert}x; reference {d.reference ?? ""} (sha256 {String(d.reference_sha256 ?? "").slice(0, 12)});
              traffic {d.traffic === "demo_stream" ? "demo replay (no real traffic past warm-up yet)" : "live and API"}; {d.status_since ? `${d.status} since ${d.status_since} (was ${d.previous_status})` : "no status change yet"}.</p>
            <p>Against the shipped synthetic reference a bank's traffic alerts from day one: rebuild it from your own validation period (<a href="https://github.com/parth18-ux/NemesisRust1/blob/main/docs/PILOT_ONBOARDING.md#9-rebuild-the-drift-reference-from-your-own-validation-period">PILOT_ONBOARDING.md section 9</a>).</p></How>
            <p className="src cap">Source: GET /api/v2/drift</p>
          </>}
        </Card>
        <div className="stack">
          <Card id="pl-latency" title="Latency and feed" aside={h ? <span className={`pill ${h.ready ? "p-ok" : "p-bad"}`}>{h.ready ? "ready" : "not ready"}</span> : undefined}>
            <Err r={live} />
            <ul className="checks">
              <Row label="Live decisions read">{num(lat.n)}</Row>
              <Row label="Server latency p50">{lat.p50 === null ? "n/a" : fixed(lat.p50, 2) + " ms"}</Row>
              <Row label="Server latency p95">{lat.p95 === null ? "n/a" : fixed(lat.p95, 2) + " ms"}</Row>
              <Row label="Latest decision">{live?.ok ? live.v.events?.[0]?.received_at ?? "none yet" : "n/a"}</Row>
              <Row label="Store">{live?.ok ? `${live.v.store?.kind ?? (live.v.durable ? "durable" : "memory")}${live.v.durable ? ", durable" : ", not durable"}` : "n/a"}</Row>
              {h && <Row label="Auth">{h.auth ?? "n/a"}</Row>}
            </ul>
            {live?.ok && !live.v.events?.length && <p className="empty">No live decision yet: payments arrive through the signed webhook (POST /api/v2/events/payment).</p>}
            <How><p>The latest 50 webhook events, without those the payment model did not score. Server time per payment, not the sender's round trip. Needs an analyst key.</p></How>
            <p className="src cap">Source: GET /api/v2/live and GET /api/health</p>
          </Card>
          <Card id="pl-volume" title="Alert volume per day">
            <Err r={day} />
            {day?.ok && <>
              <p className="small">Open alerts <b>{num(a.open?.value)}</b> · unassigned <b>{num(a.unassigned?.value)}</b> · total <b>{num(a.total?.value)}</b>. Compare each day's flagged count with the review budget agreed for the pilot (PILOT.md).</p>
              {series.length ? <div className="table-wrap"><table>
                <caption className="sr">Stored payments per UTC day by band; flagged is verify, hold and block; not scored has no decision</caption>
                <thead><tr><th scope="col">Day (UTC)</th><th scope="col" className="r">Stored</th><th scope="col" className="r">Flagged</th><th scope="col" className="r">Verify</th><th scope="col" className="r">Hold</th><th scope="col" className="r">Block</th><th scope="col" className="r">Not scored</th></tr></thead>
                <tbody>{series.map((p: any) => <tr key={p.t}><td className="mono">{String(p.t).slice(0, 10)}</td><td className="num r">{num(p.total)}</td>
                  <td className="num r">{num((p.verify || 0) + (p.hold || 0) + (p.block || 0))}</td><td className="num r">{num(p.verify || 0)}</td><td className="num r">{num(p.hold || 0)}</td><td className="num r">{num(p.block || 0)}</td><td className="num r">{num(p.shadow_review || 0)}</td></tr>)}</tbody>
              </table></div> : <p className="empty">No stored decisions yet.</p>}
              <How><p>{day.v.activity?.source ?? "stored decisions"}. {day.v.window?.note ?? ""}</p></How>
              <p className="src cap">Source: GET /api/v2/dashboard?bucket=day</p>
            </>}
          </Card>
        </div>
      </div>
      <Unscored r={unscored} />
      <Card id="ops-health" title="Build and served models">
        {h && <>
          <dl className="kv">
            <dt>service</dt><dd>{h.service}</dd><dt>version</dt><dd>{h.version}</dd><dt>commit</dt><dd className="mono">{h.commit ?? "n/a"}</dd>
            <dt>ruleset</dt><dd>{h.ruleset ?? "n/a"}</dd><dt>store</dt><dd>{h.store?.kind ?? "n/a"}</dd><dt>auth</dt><dd>{h.auth}</dd>
          </dl>
          <How label="Served model files and their sha256"><div className="table-wrap"><table>
            <caption className="sr">sha256 of each model file this server serves</caption>
            <thead><tr><th scope="col">Model file</th><th scope="col">sha256</th><th scope="col"><span className="sr">Copy</span></th></tr></thead>
            <tbody>{modelHashes(h.models_sha256).map((m) => <tr key={m.file}><td className="mono">{m.name}</td><td className="mono"><span title={m.sha}>{m.sha.slice(0, 12)}…{m.sha.slice(-4)}</span></td>
              <td><button type="button" className="btn" onClick={() => copy(m.sha, `${m.name} hash`)} aria-label={`Copy the sha256 of ${m.file}`}>Copy</button></td></tr>)}</tbody>
          </table></div></How>
          <p className="src cap">Source: GET /api/health (models_sha256, per file)</p>
        </>}
      </Card>
    </>
  );
}

function Restore() {
  const r = o.restored, gap = restoreGap({appBefore: r.appBefore.v, appAfter: r.appAfter.v, evBefore: r.evBefore.v, evAfter: r.evAfter.v, packUnchanged: r.packUnchanged.v});
  const f = Object.values(r);
  return (
    <Card id="ops-restore" title="Standalone restore" aside={<span className={`pill ${r.pass.v ? "p-ok" : "p-bad"}`}>{r.pass.v ? "passed" : "failed"}</span>}>
      <p className="small">A release server was filled with {fmt.int(r.payments.v)} payments, stopped, and started again from its durable store alone.</p>
      <ul className="checks">
        <Row label="Records restored (sequence, ledger, alerts)">{fmt.int(r.sequence.v)} · {fmt.int(r.ledger.v)} · {fmt.int(r.alerts.v)}</Row>
        <Row label="Payments replayed">{fmt.int(r.replayed.v)}</Row>
        <Row label="Signing identity preserved"><Yes v={r.signing.v} /></Row>
        <Row label="Original and restored signatures verify"><Yes v={r.signaturesVerify.v} /></Row>
        <Row label="Alert and analyst action preserved"><Yes v={r.actionPreserved.v} /></Row>
        <Row label="Application audit entries, before then after">{fmt.int(r.appBefore.v)} then {fmt.int(r.appAfter.v)}</Row>
        <Row label="Evidence audit entries, before then after">{fmt.int(r.evBefore.v)} then {fmt.int(r.evAfter.v)}</Row>
        <Row label="Regenerated evidence pack hash unchanged"><Yes v={r.packUnchanged.v} /></Row>
      </ul>
      {!gap.preserved && <div className="banner err" role="alert" id="restore-gap"><span><b>Audit continuity not preserved.</b> The restore keeps decisions, alerts, signatures and the signing key, but the restored
        server lists {fmt.int(r.appAfter.v)} of {fmt.int(r.appBefore.v)} application audit entries and {fmt.int(r.evAfter.v)} of {fmt.int(r.evBefore.v)} evidence audit entries
        ({fmt.int(gap.lost.app)} and {fmt.int(gap.lost.evidence)} lost), so a regenerated evidence pack does not match the original. Until that is fixed, keep the pre-restore audit export.</span></div>}
      <Src facts={f} list={o.OPS_SOURCES} />
    </Card>
  );
}

function Rollback() {
  const b = o.rolledBack;
  return (
    <Card id="ops-rollback" title="Model rollback rehearsal" aside={<span className={`pill ${b.status.v === "passed" ? "p-ok" : "p-bad"}`}>{b.status.v}</span>}>
      <div className="table-wrap"><table>
        <caption className="sr">Each step of the rehearsal: the release served, readiness and the cascade config hash check</caption>
        <thead><tr><th scope="col">Step</th><th scope="col">Engine loaded</th><th scope="col" className="r">Ready after (s)</th><th scope="col">cascade_config sha256</th><th scope="col">Hash check</th></tr></thead>
        <tbody>{b.steps.map((s) => <tr key={s.step.v}><td>{s.step.v}</td><td><Yes v={s.engineLoaded.v} /></td><td className="num r">{fixed(s.readyAfter.v, 2)}</td>
          <td className="mono"><span title={s.hash.v}>{s.hash.v.slice(0, 12)}…</span></td><td>{s.check.v}</td></tr>)}</tbody>
      </table></div>
      <p className="small">{b.promotion.v}.</p>
      <Src facts={[b.status, b.promotion, ...b.steps.flatMap((s) => [s.step, s.hash, s.check, s.readyAfter, s.engineLoaded])]} list={o.OPS_SOURCES} />
    </Card>
  );
}

function Rehearsal() {
  const p = o.rehearsal;
  return (
    <Card id="ops-rehearsal" title="Shadow-pilot rehearsal">
      <ul className="checks">
        <Row label="Payments sent, accepted, failed">{fmt.int(p.sent.v)} · {fmt.int(p.accepted.v)} · {fmt.int(p.failed.v)}</Row>
        <Row label="Resent: replayed, same result">{fmt.int(p.replayed.v)} · {fmt.int(p.sameResult.v)}</Row>
        <Row label="Ledger entries">{fmt.int(p.ledger.v)}</Row>
        <Row label="Ledger chain valid"><Yes v={p.chainValid.v} /></Row>
        <Row label="Server latency p50, p95">{fixed(p.p50.v, 2)} ms · {fixed(p.p95.v, 2)} ms</Row>
        <Row label="Drift status after the replay"><Status s={p.drift.v} /></Row>
        {p.byAction.map((a) => <Row key={a.name} label={`Decisions: ${a.name}`}>{fmt.int(a.v)}</Row>)}
      </ul>
      <p className="small muted">{p.latencyNote.v}.</p>
      <Src facts={Object.values(p).flat() as any} list={o.OPS_SOURCES} />
    </Card>
  );
}

function LoadTest() {
  const l = o.loadTest;
  return (
    <Card id="ops-load" title="Load test" aside={<span className={`pill ${l.met.v ? "p-ok" : "p-bad"}`}>{l.met.v ? "target met" : "target missed"}</span>}>
      <ul className="checks">
        <Row label="Requests, workers, errors">{fmt.int(l.requests.v)} · {l.workers.v} · {l.errors.v}</Row>
        <Row label="Throughput">{fixed(l.rps.v, 1)} requests/s</Row>
        <Row label="Latency p50, p95, p99">{fixed(l.p50.v, 1)} · {fixed(l.p95.v, 1)} · {fixed(l.p99.v, 1)} ms</Row>
        <Row label="Target">{l.target.v}</Row>
      </ul>
      <p className="small muted">{l.machine.v}.</p>
      <Src facts={Object.values(l)} list={o.OPS_SOURCES} />
    </Card>
  );
}

function LivePath() {
  const l = o.livePath;
  return (
    <Card id="ops-live-path" title="Live-path audit">
      <p className="small">Test-period average precision of the scoring path the server runs, against each tree model alone.</p>
      <ul className="checks">
        <Row label="Live score">{fmt.dec(l.ap.v)}</Row>
        <Row label="XGBoost alone">{fmt.dec(l.xgbAlone.v)}</Row>
        <Row label="LightGBM alone">{fmt.dec(l.lgbmAlone.v)}</Row>
      </ul>
      <Src facts={Object.values(l)} list={o.OPS_SOURCES} />
    </Card>
  );
}

function Exceptions() {
  const rows = o.exceptions.v, today = new Date();
  return (
    <Card id="ops-audit" title="Dependency audit exceptions">
      <p className="small">Advisories that cargo audit is told to ignore, each with an owner and an expiry date. CI fails when one expires or this file drifts from docs/SECURITY_REVIEW.md.</p>
      {rows.length ? <div className="table-wrap"><table>
        <caption className="sr">Accepted RustSec advisories with owner, expiry and status</caption>
        <thead><tr><th scope="col">Advisory</th><th scope="col">Owner</th><th scope="col">Expires</th><th scope="col">Status</th><th scope="col">Why accepted</th></tr></thead>
        <tbody>{rows.map((r) => {
          const s = exceptionState(r.expires, today);
          return <tr key={r.advisory}><td className="mono">{r.advisory}</td><td>{r.owner}</td><td className="mono">{r.expires}</td>
            <td><span className={`pill ${s.state === "ok" ? "p-ok" : s.state === "soon" ? "p-warn" : "p-bad"}`}>{s.state === "unknown" ? "no date" : s.state === "expired" ? "expired" : `${s.days} days left`}</span></td>
            <td className="wrap">{r.why_accepted}</td></tr>;
        })}</tbody>
      </table></div> : <p className="empty">No accepted exceptions.</p>}
      <Src facts={[o.exceptions]} list={o.OPS_SOURCES} />
    </Card>
  );
}

export default function Operations() {
  const [res, setRes] = useState<{health: Res; drift: Res; live: Res; day: Res; unscored: Res}>({health: null, drift: null, live: null, day: null, unscored: null});
  const [at, setAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useLive();
  const load = useCallback(async () => {
    setBusy(true);
    const [health, drift, lv, day, unscored] = await Promise.all([api("/health"), api("/v2/drift"), api("/v2/live"), api("/v2/dashboard?bucket=day"), api("/v2/live?action=shadow_review")].map(settle));
    if (live.current) { setRes({health, drift, live: lv, day, unscored}); setAt(Date.now()); setBusy(false); }
  }, [live]);
  useEffect(() => { load(); }, [load]);
  const loading = !res.health;
  return (
    <>
      <Refresh at={at} busy={busy} onRefresh={load} />
      <Reload.Provider value={load}>{loading ? <Loading label="Loading live signals…" rows={6} /> : <><Now {...res} /><Live {...res} /></>}</Reload.Provider>
      <h2 className="bh-group">Rehearsals and tests, from the committed results</h2>
      <div className="grid cols-2">
        <div className="stack"><Restore /><LoadTest /><LivePath /></div><div className="stack"><Rollback /><Rehearsal /></div>
      </div>
      <Exceptions />
    </>
  );
}
