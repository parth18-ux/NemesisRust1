// Section B, Transaction intelligence. Live: GET /api/v2/transactions (searched, filtered, sorted and paged by the server; the address keeps all of it), GET /api/v2/stats,
// one payment's detail (TransactionDetail), scoring (POST /api/v2/payment and /api/v2/assess) and the batch upload
// (POST /api/v2/payments/batch, which a demo server refuses). Keeps the DOM ids of the old module (#tx-form, #tx-table, ...).
import {Fragment, useEffect, useRef, useState, type FormEvent} from "react";
import {api, ApiError} from "../lib/api";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {useRoute} from "../lib/router";
import {BANDS, CSV_MAX_BYTES, CURRENCIES, FORMATS, MESSAGE_MAX, MOTIFS, SESSION_FLAGS, SESSION_NUMBERS, SOURCES, SORT_COLS, assessSignals, batchPayments, cascadeStages, featureRows, filtersOf, fixed, isDemoTxn, listPath, money, nextSort, nowStamp, num, pager, readQuery,
  scoreBody, searchHash, toInput, txnHref, words, type Filters, type Sort} from "../lib/transactions";
import {Band} from "./AlertDrawer";
import {TransactionDetail} from "./TransactionDetail";
import {ErrorState, Loading} from "../components/States";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const enc = encodeURIComponent;
const COLS: Array<[string, string, string?]> = [["time", "Time (UTC)"], ["", "Transaction"], ["", "From"], ["", "To"], ["amount", "Amount", "r"], ["", "Format"], ["risk", "Risk", "r"], ["", "Band"], ["", "Typology"], ["", "Source"], ["", "Alert"]];

function Pick({name, label, any, vals, cur}: {name: string; label: string; any: string; vals: string[]; cur?: string}) {
  return <label className="field">{label}<select name={name} defaultValue={cur ?? ""}><option value="">{any}</option>{vals.map((v) => <option key={v} value={v}>{words(v)}</option>)}</select></label>;
}

/** The stored values are free text (a rail the model never saw is kept too), so the model's own list only suggests. */
function Suggest({name, label, vals, cur}: {name: string; label: string; vals: string[]; cur?: string}) {
  return <label className="field">{label}<input name={name} type="search" list={`tx-${name}`} defaultValue={cur ?? ""} placeholder="any" autoComplete="off" />
    <datalist id={`tx-${name}`}>{vals.map((v) => <option key={v} value={v} />)}</datalist></label>;
}

function Stats() {
  const [s, setS] = useState<any>(null);
  useEffect(() => { api("/v2/stats").then(setS, () => setS(null)); }, []);
  if (!s) return null;
  const dec = Object.entries(s.decisions ?? {});
  return (
    <div className="grid kpis" id="tx-stats">
      <div className="card kpi"><h3>Payments seen</h3><div className="v">{num(s.payments_seen)}</div><div className="sub">scored, plus history loaded without scoring</div></div>
      <div className="card kpi"><h3>Accounts tracked</h3><div className="v">{num(s.accounts_tracked)}</div><div className="sub">in engine state</div></div>
      <div className="card kpi"><h3>Payments scored</h3><div className="v">{num(dec.reduce((a, [, n]) => a + (n as number), 0))}</div><div className="sub">{dec.map(([k, n]) => `${k} ${num(n)}`).join(" · ") || "none yet"}</div></div>
      <div className="card kpi"><h3>Open ring cases</h3><div className="v">{num(s.open_cases)}</div><div className="sub">linked by the engine</div><p className="src">source: GET /api/v2/stats</p></div>
    </div>
  );
}

function Results({f, sort, offset}: {f: Filters; sort: Sort; offset: number}) {
  const [r, setR] = useState<any>(null);
  const [err, setErr] = useState("");
  const [again, setAgain] = useState(0);
  const [busy, setBusy] = useState(true);
  const {isDemo} = useStore(session);
  const path = listPath(f, sort, offset);
  useEffect(() => { // the rows stay until the next ones arrive, so a clicked column header keeps the focus; an answer to an older address is dropped
    let live = true;
    setBusy(true); setErr("");
    api(path).then((x) => { if (live) { setR(x); setBusy(false); } }, (e) => { if (live) { setR(null); setErr(fail(e)); setBusy(false); } });
    return () => { live = false; };
  }, [path, again]);
  if (err) return <ErrorState what="The payments could not be loaded." text={err} onRetry={() => setAgain(again + 1)} />;
  if (!r) return <Loading rows={8} />;
  const past = r.offset > 0 && !r.transactions?.length;
  const rows: any[] = r.transactions ?? [], p = pager(r.offset, rows.length, r.total);
  const go = (o: number) => { location.hash = searchHash(f, sort, o); };
  return (
    <>
      <p className="small muted" id="tx-sort-note">Data: <span className="mono">{r.data}</span>. {r.window?.note}{sort.key === "amount" && !f.currency && " Amounts are sorted as stored: currencies are not converted."}</p>
      <div className="table-wrap" id="tx-table" aria-busy={busy}>
        <table><caption className="sr">Stored payments, {r.total} matching, sorted by {sort.key}</caption>
          <thead><tr>{COLS.map(([k, label, cls]) => (
            <th key={label} scope="col" className={cls} aria-sort={SORT_COLS.includes(k) ? (sort.key === k ? (sort.dir > 0 ? "ascending" : "descending") : "none") : undefined}>
              {SORT_COLS.includes(k) ? <button type="button" data-sort={k} onClick={() => { location.hash = searchHash(f, nextSort(sort, k)); }}>{label}</button> : label}</th>))}</tr></thead>
          <tbody>{rows.length ? rows.map((t) => (
            <tr key={t.id}>
              <td className="mono">{t.timestamp}</td>
              <td><a className="mono" data-txn={t.id} href={txnHref(t.id)}>{t.id}</a></td>
              <td className="mono">{t.from_bank}:{t.from_account}</td><td className="mono">{t.to_bank}:{t.to_account}</td>
              <td className="r num">{money(t.amount, t.currency)}</td><td className="fold">{t.format}</td><td className="r num">{fixed(t.risk, 4)}</td><td><Band band={t.band} /></td>
              <td className="fold">{(t.typologies ?? []).map(words).join(", ") || <span className="muted">none</span>}</td>
              <td className="fold">{!t.demo && words(t.source)} {isDemoTxn(t, isDemo) && <span className="pill p-demo plain" title={`Demonstration data: ${t.demo ? "the replayed demo stream" : "assessed on a demo server"}`}>Demo</span>}</td>
              <td>{t.alert_id ? <a className="mono" href={`#/alerts/${enc(t.alert_id)}`}>{t.alert_id}</a> : <span className="muted">none</span>}</td></tr>))
            : <tr><td colSpan={COLS.length} className="empty">{past ? <>There is no such page: this search finds {num(r.total)} in all. <a id="tx-last" href={searchHash(f, sort, (p.pages - 1) * r.limit)}>Go to the last page</a></> : Object.keys(f).length ? "No stored payment matches these filters." : "No payment decision is stored yet."}</td></tr>}</tbody></table>
      </div>
      <div className="pager" id="tx-pager" hidden={past}>
        <span>{r.total ? `${p.first} to ${p.last} of ${num(r.total)}` : "0 payments"}</span><span className="sp" />
        <button className="btn" type="button" id="tx-prev" disabled={busy || r.offset === 0} onClick={() => go(Math.max(0, r.offset - r.limit))}>Previous</button>
        <span>Page {p.page} of {p.pages}</span>
        <button className="btn" type="button" id="tx-next" disabled={busy || !p.hasNext} onClick={() => go(r.offset + r.limit)}>Next</button>
      </div>
    </>
  );
}

function ScoreResult({out}: {out: any}) {
  const p = out.res.payment ?? out.res, stages = cascadeStages(p), feats = featureRows(p.features);
  const alert = out.res.alert_id as string | null;
  return (
    <div id="tx-score-out" role="status" aria-live="polite">
      <p><b>{out.kind === "assess" ? "Assessed" : "Scored"}</b>: {out.res.final_decision ?? p.decision} <Band band={p.band === "safe" ? "allow" : p.band} />
        {out.kind === "assess" && <span className="small muted"> context band {out.res.context_band ?? "n/a"}{out.res.raised_by_context ? ", raised by context" : ""}</span>}</p>
      <ol className="stages">{stages.map((s) => <li key={s.k}><b>{s.label}</b><span className="num">{s.value}</span><span className="small muted">{s.note}</span></li>)}</ol>
      {p.reasons?.length > 0 && <p className="small">Reasons: {p.reasons.map((r: any) => r.display ?? r.feature).join("; ")}</p>}
      {out.res.context?.reasons?.length > 0 && <p className="small" id="tx-ctx">Context reasons: {out.res.context.reasons.join("; ")}</p>}
      {alert && <p className="small">Alert opened: <a className="mono" href={`#/alerts/${enc(alert)}`}>{alert}</a> · <a className="mono" href={txnHref(alert)}>transaction</a></p>}
      {feats.length > 0 && <details><summary className="small">Features at scoring time ({feats.length})</summary>
        <dl className="kv feats">{feats.map(([k, v]) => <Fragment key={k}><dt className="mono">{k}</dt><dd className="mono">{v}</dd></Fragment>)}</dl></details>}
      {out.kind === "assess" && !feats.length && <p className="small muted">/api/v2/assess does not return the feature values; use Score to see them.</p>}
      <p className="src">source: {out.kind === "assess" ? "POST /api/v2/assess" : "POST /api/v2/payment"} answer; feature names, code tables and the L1 threshold from service/models/cascade_config.json.</p>
    </div>
  );
}

function ScorePanel() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [out, setOut] = useState<any>(null);
  const run = (kind: "payment" | "assess") => async (e: FormEvent<HTMLFormElement> | React.MouseEvent<HTMLButtonElement>) => {
    const form = "currentTarget" in e && e.currentTarget instanceof HTMLFormElement ? e.currentTarget : (e.currentTarget as HTMLButtonElement).form!;
    e.preventDefault();
    const data = new FormData(form), {body, error} = scoreBody(data), more = kind === "assess" ? assessSignals(data) : {body: {}};
    if (!body || !more.body) { setMsg((error ?? more.error)!); return; }
    setBusy(true); setMsg("");
    try { setOut({kind, res: await api("/v2/" + kind, {method: "POST", body: {...body, ...more.body}})}); } catch (x) { setOut(null); setMsg(fail(x)); } finally { setBusy(false); }
  };
  return (
    <section className="card" aria-labelledby="tx-sh">
      <div className="card-h"><h2 id="tx-sh">Score a payment</h2></div>
      <p className="small muted">Try one payment through the live cascade. Score (POST /api/v2/payment) adds it to the engine's account state, so send payments in time order;
        Assess (POST /api/v2/assess) adds the context layer and opens an alert when the payment is not approved.
        Both only score the payment you describe: no money moves.</p>
      <form id="tx-score-form" className="form" onSubmit={run("payment")} noValidate>
        <label className="field">Payer bank<input name="from_bank" type="text" maxLength={128} defaultValue="011" /></label>
        <label className="field">Payer account<input name="from_account" type="text" maxLength={128} /></label>
        <label className="field">Payee bank<input name="to_bank" type="text" maxLength={128} defaultValue="0300" /></label>
        <label className="field">Payee account<input name="to_account" type="text" maxLength={128} /></label>
        <label className="field">Amount<input name="amount_paid" type="number" min="0" step="any" inputMode="decimal" /></label>
        <label className="field">Currency<select name="payment_currency" defaultValue="US Dollar">{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="field">Payment format<select name="payment_format" defaultValue="Wire">{FORMATS.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="field">Time (UTC)<input name="timestamp" type="text" defaultValue={nowStamp()} placeholder="YYYY-MM-DD HH:MM" /></label>
        <details className="full bh-op" id="tx-more"><summary>More signals</summary>
          <div className="form">
            <p className="full small muted">Optional, sent by Assess only. Leave empty what you do not know.</p>
            <label className="field full">Message or call transcript the payer received (at most {num(MESSAGE_MAX)} characters)<textarea name="message" rows={3} maxLength={MESSAGE_MAX} /></label>
            <fieldset className="field full"><legend>Consent and session signals</legend>
              <label><input type="checkbox" name="consent" /> The payer agreed to the message being used</label>
              {SESSION_FLAGS.map(([k, label]) => <label key={k}><input type="checkbox" name={k} /> {label}</label>)}</fieldset>
            {SESSION_NUMBERS.map(([k, label]) => <label key={k} className="field">{label}<input name={k} type="number" min="0" step="any" inputMode="decimal" /></label>)}
          </div></details>
        <div className="full btn-row"><button className="btn primary" type="submit" id="tx-score" disabled={busy}>Score</button>
          <button className="btn" type="button" id="tx-assess" disabled={busy} onClick={run("assess")}>Assess</button></div>
      </form>
      <div role="alert">{msg && <p className="msg err" id="tx-score-err">{msg}</p>}</div>
      {out && <ScoreResult out={out} />}
    </section>
  );
}

function BatchPanel() {
  const s = useStore(session);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ok: boolean; text: string} | null>(null);
  const [res, setRes] = useState<any>(null);
  const upload = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const file = (new FormData(e.currentTarget).get("csv") as File | null);
    if (!file || !file.size) { setMsg({ok: false, text: "Choose a CSV file first."}); return; }
    if (file.size > CSV_MAX_BYTES) { setMsg({ok: false, text: `That file is ${(file.size / 1048576).toFixed(1)} MB; the limit is 5 MB. Split it into smaller files.`}); return; }
    const {payments, error} = batchPayments(await file.text());
    if (!payments) { setMsg({ok: false, text: error!}); return; }
    setBusy(true); setMsg(null); setRes(null);
    try { setRes(await api("/v2/payments/batch", {method: "POST", body: payments})); setMsg({ok: true, text: `Scored ${num(payments.length)} payments.`}); }
    catch (x) { setMsg({ok: false, text: fail(x)}); } finally { setBusy(false); }
  };
  return (
    <section className="card" aria-labelledby="tx-bh">
      <div className="card-h"><h2 id="tx-bh">Batch upload</h2></div>
      {s.isDemo && <div className="banner demo" role="note" id="tx-batch-demo"><b>Demo mode refuses real-data ingress</b><span>POST /api/v2/payments/batch answers 403
        demo_mode_ingress_refused on this server, because everything a demo holds is public. It works on a server that is not in demo mode.</span></div>}
      <form id="tx-batch" className="form" onSubmit={upload}>
        <label className="field full">CSV of payments<input name="csv" type="file" accept=".csv,text/csv" /></label>
        <p className="full small muted">First row: timestamp, from_bank, from_account, to_bank, to_account, amount_paid, payment_currency, payment_format (receiving_currency optional).
          Up to 20,000 payments, scored in time order. POST /api/v2/payments/batch.</p>
        <div className="full"><button className="btn primary" type="submit" disabled={busy}>Upload and score</button></div>
      </form>
      <div role="status" aria-live="polite" id="tx-batch-out">
        {msg && <p className={`msg ${msg.ok ? "ok" : "err"}`} role={msg.ok ? undefined : "alert"}>{msg.text}</p>}
        {res && <>
          <p className="small">Exited at L1: {num(res.layer_exit?.L1)} · reached L2: {num(res.layer_exit?.L2)} · flagged: {num(res.flagged?.length)} · ring cases: {num(res.cases?.length)}</p>
          {res.flagged?.length > 0 && <div className="table-wrap"><table><caption className="sr">Flagged payments of the batch, highest risk first</caption>
            <thead><tr><th scope="col" className="r">Row</th><th scope="col" className="r">Risk</th><th scope="col">Decision</th><th scope="col">Case</th></tr></thead>
            <tbody>{res.flagged.slice(0, 50).map((x: any) => <tr key={x.i}><td className="r num">{x.i + 1}</td><td className="r num">{fixed(x.risk, 4)}</td><td>{x.decision}</td><td className="mono">{x.case_id ?? "none"}</td></tr>)}</tbody></table></div>}
        </>}
      </div>
    </section>
  );
}

function Search() {
  const route = useRoute();
  const {f, sort, offset} = readQuery(route.query);
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); location.hash = searchHash(filtersOf(new FormData(e.currentTarget)), sort); };
  const key = JSON.stringify(f);
  return (
    <>
      <Stats />
      <section className="card" aria-labelledby="tx-h">
        <div className="card-h"><h2 id="tx-h">Stored payments</h2></div>
        <form className="toolbar" id="tx-form" role="search" key={key} onSubmit={submit}>
          <label className="field">Account<input name="account" type="search" defaultValue={f.account ?? ""} placeholder="any" size={12} autoComplete="off" /></label>
          <label className="field">Bank<input name="bank" type="search" defaultValue={f.bank ?? ""} placeholder="any" size={6} autoComplete="off" /></label>
          <Pick name="band" label="Band" any="Any band" vals={BANDS} cur={f.band} />
          <Pick name="source" label="Source" any="Any source" vals={SOURCES} cur={f.source} />
          <Pick name="typology" label="Typology" any="Any typology" vals={MOTIFS} cur={f.typology} />
          <Suggest name="format" label="Format" vals={FORMATS} cur={f.format} />
          <Suggest name="currency" label="Currency" vals={CURRENCIES} cur={f.currency} />
          <label className="field">Min amount<input name="min_amount" type="number" min="0" step="any" inputMode="decimal" defaultValue={f.min_amount ?? ""} /></label>
          <label className="field">Max amount<input name="max_amount" type="number" min="0" step="any" inputMode="decimal" defaultValue={f.max_amount ?? ""} /></label>
          <label className="field">From (UTC)<input name="from" type="datetime-local" defaultValue={toInput(f.from)} /></label>
          <label className="field">To (UTC)<input name="to" type="datetime-local" defaultValue={toInput(f.to)} /></label>
          <div className="btn-row"><button className="btn primary" type="submit">Search</button><button className="btn" type="button" id="tx-clear" onClick={() => { location.hash = "#/transactions"; }}>Clear</button></div>
        </form>
        <Results f={f} sort={sort} offset={offset} />
        <p className="src">Source: GET /api/v2/transactions (stored decisions: live events, /assess alerts and the demo replay; filtered, sorted and paged by the server). Risk is the cascade's served model risk;
          the band is the final decision. Account and bank match either side of the payment; format and currency match the stored value exactly.</p>
      </section>
      <div className="grid cols-eq"><ScorePanel /><BatchPanel /></div>
    </>
  );
}

export default function Transactions() {
  const route = useRoute();
  const id = route.params[0];
  const back = useRef<string | null>(null);
  // coming back from a payment, focus returns to its row's link
  useEffect(() => {
    if (id) { back.current = id; return; }
    if (!back.current) return;
    const want = back.current;
    const t = setInterval(() => {
      const a = [...document.querySelectorAll<HTMLElement>("[data-txn]")].find((x) => x.dataset.txn === want);
      if (a) { a.focus(); clearInterval(t); back.current = null; }
    }, 100);
    const stop = setTimeout(() => clearInterval(t), 3000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [id]);
  return id ? <TransactionDetail id={id} key={id} /> : <Search />;
}
