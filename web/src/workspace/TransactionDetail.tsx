// One stored payment (GET /api/v2/transactions/{id}): cascade result, SHAP and motif reason codes, what scored it, the alert
// and evidence, related accounts, the payee's history and the ledger timeline with void labels. Nothing is scored here: every
// value is the engine's stored result. What the store does not keep (stage scores, feature values, device data) is said so.
import {Fragment, useEffect, useRef, useState} from "react";
import {api, ApiError} from "../lib/api";
import {CFG_FILE, L1_THRESHOLD, fixed, isDemoTxn, liveFacts, money, netHref, num, payerHref, reasonRows, split, timelineRows, txnHref, words} from "../lib/transactions";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {Band, NetLink} from "./AlertDrawer";
import {Evidence} from "./Evidence";
import {ErrorState, Loading} from "../components/States";
import {How} from "../components/Answer";
import {MoneyMap} from "./MoneyMap";

const enc = encodeURIComponent;
const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const Demo = () => <span className="pill p-demo plain" title="Demonstration data">Demo</span>;
const None = ({what = "none"}: {what?: string}) => <span className="muted">{what}</span>;

/** The score on the 0 to 1 line, with the three thresholds the model uses. */
function Scale({score, th}: {score: unknown; th: any}) {
  const W = 600, at = (v: number) => 10 + Math.min(1, Math.max(0, v)) * (W - 20), n = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const marks = (["verify", "hold", "block"] as const).filter((k) => n(th[k]));
  if (!n(score) || !marks.length) return <p className="small muted">The score or its thresholds are not available.</p>;
  const stops = [0, ...marks.map((k) => th[k] as number), 1], bands = ["allow", ...marks];
  return (
    <svg className="scale" viewBox={`0 0 ${W} 64`} role="img" aria-label={`Risk ${fixed(score as number, 4)} on a scale of 0 to 1; ${marks.map((k) => `${k} from ${fixed(th[k], 3)}`).join(", ")}`}>
      {bands.map((b, i) => <rect key={b} className={`b-${b}`} x={at(stops[i])} y="28" width={Math.max(0, at(stops[i + 1]) - at(stops[i]) - 2)} height="8" />)}
      {marks.map((k) => <text key={k} x={at(th[k])} y="54">{k}</text>)}
      <path className="scale-at" d={`M${at(score as number)} 26l-7-12h14z`} /></svg>);
}

export function TransactionDetail({id}: {id: string}) {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState<{text: string; missing: boolean} | null>(null);
  const {isDemo} = useStore(session);
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let live = true;
    setD(null); setErr(null);
    api("/v2/transactions/" + enc(id)).then((r) => live && setD(r), (e) => live && setErr({text: fail(e), missing: e instanceof ApiError && e.status === 404}));
    return () => { live = false; };
  }, [id]);
  useEffect(() => { if (d) head.current?.focus(); }, [d]); // a new payment: focus moves to its heading

  if (err) return err.missing
    ? <div className="banner" role="alert">No stored payment has the id <span className="mono">{id}</span>. <a href="#/transactions">Search stored payments</a></div>
    : <ErrorState what="The payment could not be loaded." text={err.text} />;
  if (!d) return <Loading rows={8} />;

  const t = d.transaction, rk = d.risk ?? {}, ex = d.explanations ?? {}, m = d.model ?? {}, al = d.alert, bh = d.beneficiary_history ?? {}, th = rk.thresholds ?? {};
  const reasons = reasonRows(ex.model_reasons);
  const tl = timelineRows(d.timeline ?? []);
  return (
    <div className="txd">
      <p className="small"><a href="#/transactions">&larr; All stored payments</a></p>
      {isDemoTxn(t, isDemo) && <div className="banner demo" role="note"><b>Demonstration data</b><span>{t.demo ? "This payment comes from the replay of recorded IBM AMLworld (synthetic) payments, not from a bank." : "This payment was assessed on a demonstration server; it did not come from a bank."}</span></div>}
      <section className="answer" aria-labelledby="td-h">
        <div className="answer-main">
          <h2 className="answer-k" id="td-h" tabIndex={-1} ref={head}>Payment <span className="mono">{t.id}</span> {isDemoTxn(t, isDemo) && <Demo />}</h2>
          <p className="answer-v"><b className="words">{t.decision ?? "No decision"}</b></p>
          <p className="answer-n">{money(t.amount, t.currency)}{t.format ? ` by ${t.format}` : ""} from <span className="mono">{t.from_bank}:{t.from_account}</span> to <span className="mono">{t.to_bank}:{t.to_account}</span>, <span className="mono">{t.timestamp} UTC</span></p>
          {t.unscored && <p className="answer-n">No payment score: {t.unscored}.</p>}
          <p className="btn-row">{al && <a className="btn primary" href={`#/alerts/${enc(al.alert_id)}`}>Open alert {al.alert_id}</a>}<a className="btn" href={netHref(t.to_bank, t.to_account)}>Show on graph</a></p>
        </div>
        <div className="answer-side risk-box"><h3>Risk score</h3>
          <p className="td-risk"><b className="num">{fixed(rk.score, 4)}</b> <Band band={rk.band} /></p>
          <Scale score={rk.score} th={th} />
          <p className="small muted">Model thresholds: verify {fixed(th.verify, 3)} · hold {fixed(th.hold, 3)} · block {fixed(th.block, 3)}. The band is the final decision (model plus context
            and motif rules), so it can sit above the band of the model risk alone.</p>
          <p className="src cap">Source: {rk.source ?? "GET /api/v2/transactions"}</p></div>
      </section>

      <div className="grid cols-2"><div className="ws-col">
        <section className="card" aria-labelledby="td-x">
          <div className="card-h"><h2 id="td-x">Why it scored this way</h2></div>
          {reasons.length > 0 && <><h3>Model reasons (tree-SHAP, L2 XGBoost)</h3><ul className="shap-list">{reasons.map((r, i) => (
            <li key={i}><b>{r.feature}</b> <span className="small muted">{r.shown}</span> <span className="num" title="SHAP contribution">{r.impact > 0 ? "+" : ""}{fixed(r.impact, 3)}</span>
              <progress className={`shap ${r.raises ? "raise" : "lower"}`} max={r.max} value={r.share} aria-label={`${r.raises ? "Raises" : "Lowers"} the risk by ${fixed(r.share, 3)}`} /></li>))}</ul>
            <p className="small muted">Bar: size of the contribution; red raises the risk, green lowers it.</p></>}
          <h3 className="mt">Context: temporal motifs</h3>
          {ex.motif_reasons?.length ? <ul className="big-list">{ex.motif_reasons.map((r: any, i: number) => <li key={i}><b>{r.display ?? r.feature}</b> <span className="small muted">({(r.motifs ?? []).map(words).join(", ")})</span></li>)}</ul>
            : <p className="small muted">No motif on this payment.</p>}
          {!reasons.length && <p className="small muted">No model reason code on this payment.</p>}
          {ex.note && <How><p>{ex.note}</p></How>}
        </section>
      <section className="card" aria-labelledby="td-c">
        <div className="card-h"><h2 id="td-c">Cascade stages</h2></div>
        <ol className="stages path">
          <li><b>L1 gatekeeper</b><span className="num">escalates at {fixed(L1_THRESHOLD, 3)}</span><span className="small muted">its score is not stored</span></li>
          <li><b>L2 XGBoost and LightGBM</b><span className="num">not stored</span><span className="small muted">the reasons above are from L2 XGBoost</span></li>
          <li><b>Served risk</b><span className="num">{fixed(rk.score, 4)}</span><span className="small muted">{rk.decision ?? "n/a"}</span></li>
          <li><b>Band</b><span><Band band={rk.band} /></span><span className="small muted">the final decision</span></li>
        </ol>
        <How label="Not stored with a payment decision"><p id="td-limits">The engine keeps the final risk, the band and the reason codes, not the per-stage scores, the 31 feature values the models saw, or any device or
          channel data (the payment carries none). They are shown when a payment is scored from the panel on the search page.</p></How>
        <p className="src cap">Source: stored decision from GET /api/v2/transactions/{"{id}"}; thresholds from the API; L1 threshold from {CFG_FILE} (l1_threshold)</p>
      </section>
        </div>
        <section className="card" aria-labelledby="td-f"><div className="card-h"><h2 id="td-f">The payment</h2></div>
          <dl className="kv">
            <dt>From</dt><dd><span className="mono">{t.from_bank}:{t.from_account}</span> <NetLink bank={t.from_bank} account={t.from_account} short /> · <a className="small" href={payerHref(t.from_bank, t.from_account)}>payments</a></dd>
            <dt>To</dt><dd><span className="mono">{t.to_bank}:{t.to_account}</span> <NetLink bank={t.to_bank} account={t.to_account} short /> · <a className="small" href={payerHref(t.to_bank, t.to_account)}>payments</a></dd>
            <dt>Amount</dt><dd className="num">{money(t.amount, t.currency)} · {t.format ?? ""}</dd>
            <dt>Payment time</dt><dd className="mono">{t.timestamp} UTC</dd>
            <dt>Source</dt><dd>{words(t.source)}{t.event_id && <> · event <span className="mono">{t.event_id}</span></>}{t.synthetic_label != null && <> · synthetic label: {String(t.synthetic_label)}</>}</dd>
            <dt>Decision</dt><dd>{t.decision ?? "n/a"}{t.unscored && <span className="small muted"> No payment score: {t.unscored}.</span>}</dd>
            <dt>Typology</dt><dd>{(t.typologies ?? []).map(words).join(", ") || <None />}</dd>
            {liveFacts(t).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v ?? <None what="not available" />}</dd></Fragment>)}
          </dl></section>
      </div>

      <section className="card" aria-labelledby="td-w"><div className="card-h"><h2 id="td-w">Where the money went</h2></div>
        <MoneyMap accounts={[{bank: t.from_bank, account: t.from_account}, {bank: t.to_bank, account: t.to_account}]} currency={t.currency} always={[t]} /></section>

      <section className="card" aria-labelledby="td-m"><div className="card-h"><h2 id="td-m">On the record</h2></div>
        <div className="grid cols-3">
          <article><h3>Alert and investigation</h3>
          {al ? <dl className="kv"><dt>Alert</dt><dd><a className="mono" href={`#/alerts/${enc(al.alert_id)}`}>{al.alert_id}</a> · {al.status} · {al.shown_decision}</dd>
            <dt>Investigation</dt><dd>{al.case_id ? <a className="mono" href={`#/investigations/${enc(al.case_id)}`}>{al.case_id}</a> : <None />}</dd>
            <dt>Triage</dt><dd>{al.workflow ? `${al.workflow.assignee ?? "unassigned"} · ${al.workflow.priority ?? "no priority"} · ${words(al.workflow.state ?? "new")}` : <None />}</dd></dl>
            : <p className="small muted">No alert was opened for this payment.</p>}</article>
          <article><h3>Evidence</h3>
          {al ? <ul className="ev-list"><Evidence id={al.alert_id} /></ul> : <p className="small muted">No evidence pack: packs belong to alerts.</p>}</article>
          <article><h3>What scored it</h3>
          <dl className="kv"><dt>Service</dt><dd className="mono">v{m.service_version ?? "?"}</dd><dt>Ruleset</dt><dd className="mono">{m.ruleset ?? "n/a"}</dd>
            <dt>Trained on</dt><dd>{m.trained_on ?? "n/a"}</dd><dt>Hardened</dt><dd>{m.hardened == null ? "n/a" : m.hardened ? "yes" : "no"}</dd></dl>
          {m.note && <How label="About this record"><p>{m.note}</p></How>}</article>
        </div>
      </section>

      <div className="grid cols-eq"><div className="ws-col">
        <section className="card" aria-labelledby="td-r">
          <div className="card-h"><h2 id="td-r">Related accounts</h2><span className="small muted">one stored payment from the payer or payee</span></div>
          {d.related_accounts?.length ? <div className="table-wrap"><table><caption className="sr">Accounts one stored payment away</caption>
            <thead><tr><th scope="col">Account</th><th scope="col">Relation</th><th scope="col" className="r">Payments</th><th scope="col" className="r">Total</th><th scope="col" className="r">Flagged</th></tr></thead>
            <tbody>{d.related_accounts.map((r: any) => { const [b, a] = split(r.account); return (
              <tr key={r.account + r.relation}><td><a className="mono" href={netHref(b, a)}>{r.account}</a></td><td>{r.relation}</td>
                <td className="r num">{r.payments}</td><td className="r num">{money(r.total_amount)}</td><td className="r num">{r.flagged_payments}</td></tr>); })}</tbody></table></div>
            : <p className="small muted">No other stored payment touches the payer or the payee.</p>}
        </section>
      <section className="card" aria-labelledby="td-t">
        <div className="card-h"><h2 id="td-t">Timeline</h2></div>
        <ul className="log tl">
          <li><b>Payment</b> · <span className="mono small">{t.timestamp} UTC</span> · {money(t.amount, t.currency)} to <span className="mono">{t.to_account}</span></li>
          {tl.map(({e, voided}) => (
            <li key={e.hash}><b>{words(e.type)}</b> · <span className="mono small">{e.at}</span>{e.analyst ? ` · ${e.analyst}` : ""}{e.action ? ` · ${words(e.action)}` : ""}{e.decision ? ` · ${e.decision}` : ""}
              {voided && <> <span className="pill p-bad">{voided}</span></>}<div className="small muted mono">ledger #{e.seq} · {String(e.hash ?? "").slice(0, 16)}…</div></li>))}
        </ul>
        {d.timeline_source && <p className="src cap">Source: {d.timeline_source}</p>}
      </section>
        </div>
        <section className="card" aria-labelledby="td-b">
          <div className="card-h"><h2 id="td-b">Beneficiary history</h2><span className="mono small">{bh.payee}</span></div>
          <dl className="kv"><dt>Payments</dt><dd className="num">{num(bh.payments)} from {num(bh.distinct_payers)} payer(s), {num(bh.flagged_payments)} flagged</dd>
            <dt>Total</dt><dd className="num">{money(bh.total_amount)}</dd><dt>Seen</dt><dd className="mono small">{bh.first_seen ?? "n/a"} to {bh.last_seen ?? "n/a"}</dd></dl>
          {bh.recent?.length > 0 && <div className="table-wrap mt"><table><caption className="sr">Recent payments to this payee</caption>
            <thead><tr><th scope="col">Time</th><th scope="col">Payment</th><th scope="col">From</th><th scope="col" className="r">Amount</th><th scope="col">Band</th></tr></thead>
            <tbody>{bh.recent.map((r: any) => (
              <tr key={r.id} className={r.id === t.id ? "sel" : undefined}><td className="mono">{r.timestamp}</td><td><a className="mono" href={txnHref(r.id)}>{r.id}</a></td>
                <td className="mono">{r.from}</td><td className="r num">{money(r.amount, r.currency)}</td><td><Band band={r.band} /></td></tr>))}</tbody></table></div>}
        </section>
      </div>
    </div>
  );
}
