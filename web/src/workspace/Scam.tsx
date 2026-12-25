// Section C, Scam intelligence. Messages: score a message (POST /api/v2/message), the redacted history (GET /v2/messages),
// payments the lure memory raised and campaigns (GET /v2/alerts first page with "Load more", GET /v2/campaigns) and the model
// card (GET /v2/message-model). Screening: sanctions (POST /v2/sanctions/screen), payee check (POST /v2/payee/check) and the
// consortium ledger (GET /v2/consortium, POST /check and /publish). The model card figures are live from GET /api/v2/message-model,
// which serves results/message_model_eval.json; the sanctions and payee thresholds are imported from results/ and captioned.
// Keeps the DOM ids the old module used (#sc-form, #sc-input, #sc-go, #sc-htable, ...). Server text is rendered as text only.
import {useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode} from "react";
import {api, ApiError, pages} from "../lib/api";
import {useRoute} from "../lib/router";
import {toast} from "../lib/toast";
import {BAND_PILL, CHANNELS, LURE_FEATURES, REGISTRIES, SAMPLES, cardRows, fixed, highlight, historyPath, lureRows, messageBody, newest, num, payBody, payShown, pct, short, words, type Sent} from "../lib/scam";
import {nowStamp} from "../lib/transactions";
import {SCAM_SOURCES, payeeV2, sanctionsV2, thresholds} from "../lib/scamFacts";
import {Src} from "../components/Src";
import {ErrorState, Loading} from "../components/States";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const enc = encodeURIComponent;
const Err = ({text}: {text: string}) => <p className="msg err" role="alert">{text}</p>;
const Card = ({id, title, children}: {id?: string; title: string; children: ReactNode}) => (
  <section className="card" id={id} aria-labelledby={`${id}-h`}><div className="card-h"><h2 id={`${id}-h`}>{title}</h2></div>{children}</section>);
const BandPill = ({band}: {band?: string}) => <span className={`pill ${BAND_PILL[band ?? ""] ?? ""}`} data-band={band}>{band ?? "n/a"}</span>;
const Yes = ({v}: {v: boolean}) => <span className={`pill ${v ? "p-ok" : "p-bad"}`}>{v ? "yes" : "no"}</span>;

/** A POST form's state: busy flag, the answer and the error. */
function useAction<T>() {
  const [busy, setBusy] = useState(false), [out, setOut] = useState<T | null>(null), [err, setErr] = useState("");
  const run = async (p: () => Promise<T>) => {
    setBusy(true); setErr("");
    try { setOut(await p()); } catch (e) { setOut(null); setErr(fail(e)); } finally { setBusy(false); }
  };
  return {busy, out, err, run};
}

// ---------------------------------------------------------------- messages

type Model = {meta?: {model?: string; trained_on?: string}; thresholds?: {caution?: number; high?: number}} | null;

/** The old console's demo payments after a scored message: a new payee, or the UPI id named in the message (POST /v2/payment). */
function PayAfter({r, sent}: {r: any; sent: Sent}) {
  const a = useAction<any>();
  const [to, setTo] = useState("");
  const upi: string | undefined = r.entities?.upi_ids?.[0];
  const linked = !!(sent.bank && sent.account);
  const pay = (bank: string, acct: string) => { setTo(acct); a.run(() => api("/v2/payment", {method: "POST", body: payBody(sent, bank, acct, nowStamp())})); };
  const o = a.out ? payShown(a.out) : null;
  return (
    <div className="sect" id="sc-pay"><h3>Demo payment after this message</h3>
      {linked ? <>
        <p className="small muted">Sends a 2,500 ACH payment from {sent.bank}:{sent.account} through POST /api/v2/payment, to show what the lure memory does to the decision.</p>
        <div className="row-btns">
          <button className="btn" type="button" id="sc-pay-new" disabled={a.busy} onClick={() => pay("011", "NEW-PAYEE-" + Math.floor(Math.random() * 1e6))}>Then pay a new payee</button>
          <button className="btn" type="button" id="sc-pay-upi" disabled={a.busy || !upi} title={upi ? undefined : "The message names no UPI id"} onClick={() => upi && pay("upi", upi)}>Pay the UPI ID in the message</button></div>
        {a.err && <Err text={`Payment not scored: ${a.err}`} />}
        {o && <div className={`note ${o.tone}`} id="sc-pay-out" role="status"><b>Payment to {to} → <span data-pay-decision>{o.decision}</span></b>
          {o.before && <> (payment model alone: <span data-pay-before>{o.before}</span>)</>}
          {o.lure.map((l) => <div key={l} className="small">{l}</div>)}
          {o.prompt && <div className="small"><i>{o.prompt}</i></div>}</div>}
      </> : <p className="small muted">Give a payer bank and account above and check the message again to try a payment from that payer.</p>}
    </div>);
}

function Result({r, sent, model}: {r: any; sent: Sent; model: Model}) {
  const hl = highlight(sent.text, r.key_phrases);
  const ents = Object.entries<any>(r.entities || {}).filter(([, v]) => Array.isArray(v) && v.length);
  const watch = r.band !== "safe" && ["upi_ids", "phones", "accounts"].some((k) => (r.entities?.[k] || []).length);
  const phrases: string[] = r.key_phrases || [];
  return (
    <div className="sc-res" data-result={r.band}>
      <div className="sc-head"><BandPill band={r.band} />
        <span className="kpi-mini"><b className="mono" id="sc-risk">{fixed(r.risk, 4)}</b> risk</span>
        <span className="kpi-mini"><b className="mono">{fixed(r.model_risk, 4)}</b> model probability</span>
        <span className="small muted">message <span className="mono">{r.message_id ?? "n/a"}</span> · channel {r.channel}</span></div>
      <p className="small"><b>Recommended action (backend):</b> {r.action}</p>
      <div className="sect"><h3>Text with the model's key phrases</h3>
        <p className="sc-text" id="sc-text">{hl.segs.map((s, i) => (s.mark ? <mark key={i} className="kp">{s.text}</mark> : s.text))}</p>
        {phrases.length ? <>
          <p className="small">Key phrases returned by the model (largest positive contributions):{" "}
            {phrases.map((p) => <span key={p}><span className={`pill plain ${hl.found.has(p) ? "p-warn" : ""}`} data-kp={p}>{p}</span>{" "}</span>)}</p>
          {phrases.some((p) => !hl.found.has(p)) && <p className="small muted">Unmarked phrases are the model's normalised n-grams (for example amounts become "₹ amount") and do not occur literally in the text.</p>}
        </> : <p className="small muted">The model returned no key phrases (it returns them only for caution and high bands).</p>}</div>
      <div className="sect"><h3>Evidence</h3><dl className="kv">
        <dt>Workflow</dt><dd>{r.workflow ? <><b>{r.workflow.label}</b> ({r.workflow.matches} pattern matches): {r.workflow.description}</> : <span className="muted">none matched{r.band === "safe" ? " (not reported for the safe band)" : ""}</span>}
          {(r.other_workflows || []).length > 0 && <><br /><span className="small">Also resembles: {r.other_workflows.map((w: any) => w.label).join(", ")}</span></>}</dd>
        <dt>Tactics</dt><dd>{(r.tactics || []).length ? r.tactics.map((t: any) => <span key={t.label}><span className="pill p-info plain">{t.label}</span>{" "}</span>) : <span className="muted">none</span>}</dd>
        <dt>Rule signals</dt><dd>{(r.hard_signals || []).length ? <ul className="sc-ul">{r.hard_signals.map((h: any) => <li key={h.label}>{h.label}</li>)}</ul> : <span className="muted">none</span>}
          <span className="small muted">A rule signal lifts the risk to at least the caution threshold.</span></dd>
        <dt>Entities</dt><dd>{ents.length ? ents.map(([k, v]) => <span key={k}><span className="small">{words(k)}: <span className="mono">{v.join(", ")}</span></span><br /></span>) : <span className="muted">none</span>}</dd>
        <dt>Model</dt><dd>{model ? <>{model.meta?.model ?? "n/a"}; trained on {model.meta?.trained_on ?? "n/a"}. Thresholds: caution {model.thresholds?.caution}, high {model.thresholds?.high}.{" "}
          <span className="small muted">The backend publishes no version string for this model.</span></> : <span className="muted">model description not available (GET /api/v2/messages was refused)</span>}</dd>
      </dl></div>
      <div className="sect"><h3>Lure fusion</h3>
        <p className="small"><b>Customer warning:</b> {r.alert?.notify ? "pushed" : "not pushed"}: {r.alert?.reason ?? "n/a"}.</p>
        {r.alert?.message && <p className="msg ok small">{r.alert.message}</p>}
        {r.band === "safe" ? <p className="small muted">A safe message is not remembered for later payments.</p> : (
          <ul className="sc-ul small">
            {sent.account ? <li>Linked to payer <span className="mono">{sent.bank}:{sent.account}</span>: a later payment by this payer to a new payee, inside the lure memory's look-back window, is raised to at least a step-up and carries the reason "{LURE_FEATURES[0]}".</li>
              : <li>No payer account given, so no payment of a customer is linked to this message.</li>}
            {watch ? <li>Its UPI ids, phone numbers and account numbers joined the payee watchlist: a payment to one of them inside the look-back window is raised to at least an analyst hold and carries the reason "{LURE_FEATURES[1]}".</li>
              : <li>No payee identifier in the text, so nothing joined the payee watchlist.</li>}</ul>)}
      </div>
      <PayAfter r={r} sent={sent} />
    </div>
  );
}

function CheckMessage({model, onScored}: {model: Model; onScored: () => void}) {
  const [text, setText] = useState("");
  const [sent, setSent] = useState<Sent | null>(null);
  const [problem, setProblem] = useState("");
  const a = useAction<any>();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s: Sent = {text: String(f.get("text") || ""), channel: String(f.get("channel")), bank: String(f.get("bank") || "").trim(), account: String(f.get("account") || "").trim()};
    const m = messageBody(s);
    if ("error" in m) { setProblem(m.error); return; }
    setProblem(""); setSent(s);
    a.run(async () => { const r = await api("/v2/message", {method: "POST", body: m.body}); onScored(); return r; });
  };
  return (
    <Card id="sc-check" title="Check a message">
      <p className="small">Scored by the served scam-message model (POST /api/v2/message). Submit only text you are allowed to share: it is sent to this server only, and a redacted copy is kept in this server's message history.</p>
      <form id="sc-form" className="form" onSubmit={submit} noValidate>
        <label className="field full">Message or call transcript (1 to 5,000 characters)
          <textarea name="text" id="sc-input" rows={5} maxLength={5000} value={text} onChange={(e) => setText(e.target.value)} /></label>
        <label className="field">Channel<select name="channel">{CHANNELS.map((c) => <option key={c}>{c}</option>)}</select></label>
        <span />
        <label className="field">Payer bank (needed with an account)<input type="text" name="bank" maxLength={64} autoComplete="off" /></label>
        <label className="field">Payer account (optional: links the message to this payer's later payments)<input type="text" name="account" maxLength={64} autoComplete="off" /></label>
        <div className="row-btns full"><button className="btn primary" type="submit" id="sc-go" disabled={a.busy}>Check message</button>
          <button className="btn" type="button" data-sample="scam" onClick={() => setText(SAMPLES.scam)}>Example: scam</button>
          <button className="btn" type="button" data-sample="benign" onClick={() => setText(SAMPLES.benign)}>Example: benign</button></div>
      </form>
      <div id="sc-out" aria-live="polite">
        {a.busy && <p className="muted small" role="status">Scoring…</p>}
        {problem && <Err text={problem} />}
        {a.err && <Err text={`Not scored: ${a.err}`} />}
        {a.out && sent && <Result r={a.out} sent={sent} model={model} />}
      </div>
    </Card>
  );
}

function ModelCard() {
  const [c, setC] = useState<any>(null), [err, setErr] = useState("");
  const load = useCallback(() => { setErr(""); api("/v2/message-model").then(setC, (e) => setErr(fail(e))); }, []);
  useEffect(load, [load]);
  return (
    <Card id="sc-card" title="Model card">
      {err ? <ErrorState what="The model card could not be loaded." text={err} onRetry={load} /> : !c ? <Loading /> : <>
        <p className="small">{c.task ?? ""}</p>
        <p className="banner demo small" role="note">{c.data?.note ?? "No data note in the evaluation file."}</p>
        <dl className="kv"><dt>Messages</dt><dd>{num(c.data?.total)} ({num(c.data?.scam)} scam; {num(c.data?.india)} Indian, {num(c.data?.uci)} UCI)</dd>
          <dt>Protocol</dt><dd>{c.protocol ?? "n/a"}</dd>
          <dt>Thresholds</dt><dd>caution {thresholds.caution.v}, high {thresholds.high.v}</dd></dl>
        <div className="table-wrap mt"><table><caption className="small muted">Served decision, out of fold</caption>
          <thead><tr><th scope="col">Corpus</th><th scope="col" className="r">Precision caution+</th><th scope="col" className="r">Recall caution+</th><th scope="col" className="r">Precision high</th><th scope="col" className="r">Recall high</th></tr></thead>
          <tbody>{cardRows(c).map((r) => <tr key={r.set}><th scope="row">{r.set === "india" ? "Indian (synthetic)" : "UCI SMS (real)"}</th>
            <td className="r mono">{pct(r.cautionPrecision)}</td><td className="r mono">{pct(r.cautionRecall)}</td><td className="r mono">{pct(r.highPrecision)}</td><td className="r mono">{pct(r.highRecall)}</td></tr>)}</tbody></table></div>
        <Src facts={[thresholds.caution]} list={SCAM_SOURCES} />
        <p className="src">GET /api/v2/message-model. {c.served_decision?.note ?? ""}</p></>}
    </Card>
  );
}

function History({rev, onModel}: {rev: number; onModel: (m: Model) => void}) {
  const [filter, setFilter] = useState({q: "", band: ""});
  const [h, setH] = useState<any>(null), [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    api(historyPath(filter.q, filter.band)).then((x) => { if (live) { setH(x); setErr(""); onModel(x.model ?? null); } }, (e) => { if (live) { setH(null); setErr(fail(e)); } });
    return () => { live = false; };
  }, [filter, rev, onModel]);
  const apply = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const f = new FormData(e.currentTarget); setFilter({q: String(f.get("q") || ""), band: String(f.get("band") || "")}); };
  return (
    <Card id="sc-hh" title="Message history">
      <form id="sc-hf" className="toolbar" onSubmit={apply}>
        <label className="field grow">Search redacted text<input type="search" name="q" maxLength={200} /></label>
        <label className="field">Band<select name="band"><option value="">any</option><option>high</option><option>caution</option><option>safe</option></select></label>
        <button className="btn" type="submit">Filter</button></form>
      <div id="sc-hist" aria-live="polite">
        {err && <ErrorState what="The message history could not be loaded." text={err} onRetry={() => setFilter({...filter})} />}
        {!err && !h && <Loading />}
        {h && <>
          <p className="small muted">{num(h.total)} matching of {num(h.stored)} stored (at most {h.capacity}); {h.scope}. Text is redacted: identifiers are replaced by [PHONE], [UPI], [ACCOUNT] and the like.</p>
          {(h.messages || []).length ? (
            <div className="table-wrap"><table id="sc-htable"><caption className="sr-only">Scored messages, newest first</caption>
              <thead><tr><th scope="col">Id</th><th scope="col">Scored at (UTC)</th><th scope="col">Band</th><th scope="col" className="r">Risk</th><th scope="col">Workflow</th><th scope="col">Redacted text</th><th scope="col">Warning</th></tr></thead>
              <tbody>{h.messages.map((m: any) => <tr key={m.message_id}>
                <td className="mono">{m.message_id}</td><td className="mono small">{m.at}</td><td><BandPill band={m.band} /></td><td className="r mono">{fixed(m.risk, 3)}</td>
                <td>{m.workflow ?? <span className="muted">none</span>}</td><td className="sc-wrap">{m.text}</td><td>{m.notified ? "pushed" : <span className="muted">no</span>}</td></tr>)}</tbody></table></div>
          ) : <p className="empty">No message matches. Check a message above to start the history.</p>}</>}
      </div>
    </Card>
  );
}

const PAGE = 50;
function Links({rev}: {rev: number}) {
  const [alerts, setAlerts] = useState<any[]>([]), [more, setMore] = useState(false), [aErr, setAErr] = useState(""), [loaded, setLoaded] = useState(false);
  const [camps, setCamps] = useState<any[] | null>(null), [cErr, setCErr] = useState("");
  const [again, setAgain] = useState(0), retry = () => setAgain((n) => n + 1);
  const gen = useRef<AsyncGenerator<any[]> | null>(null);
  const take = useCallback(async (fresh: boolean) => {
    try {
      const r = await gen.current!.next();
      if (r.done) { setMore(false); return; }
      setAlerts((old) => { const seen = new Set(fresh ? [] : old.map((a) => a.alert_id)); return (fresh ? [] : old).concat(r.value.filter((a) => !seen.has(a.alert_id))); });
      setAErr("");
    } catch (e) { setAErr(fail(e)); }
  }, []);
  useEffect(() => { // only the first page of alerts: the next ones come with "Load more"
    let live = true;
    gen.current = pages(`/v2/alerts?limit=${PAGE}`, (p) => { if (live) setMore(p.next != null); });
    take(true).then(() => live && setLoaded(true));
    api("/v2/campaigns").then((c) => live && (setCamps(c), setCErr("")), (e) => live && setCErr(fail(e)));
    return () => { live = false; };
  }, [rev, take, again]);
  const lured = lureRows(alerts);
  const linked = (camps ?? []).filter((c) => (c.linked_by || []).length).length;
  return (
    <Card id="sc-links" title="Linked payments and campaigns">
      <div className="sect"><h3>Payments raised by the lure memory</h3>
        {aErr && <ErrorState what="The alerts could not be loaded." text={aErr} onRetry={retry} />}
        {lured.length ? (
          <div className="table-wrap"><table id="sc-lured"><caption className="sr-only">Alerts whose payment a scam message raised</caption>
            <thead><tr><th scope="col">Alert</th><th scope="col">Payer</th><th scope="col">Payee</th><th scope="col">Decision</th><th scope="col">Lure reason</th></tr></thead>
            <tbody>{lured.map(([a, rs]) => <tr key={a.alert_id}><td><a className="mono" href={`#/alerts/${enc(a.alert_id)}`}>{a.alert_id}</a></td>
              <td className="mono">{a.payment.from_bank}:{a.payment.from_account}</td><td className="mono">{a.payment.to_bank}:{a.payment.to_account}</td>
              <td>{a.assessed?.final_decision ?? a.shown_decision ?? "n/a"}</td><td>{rs.map((r: any) => <span key={r.feature}>{r.feature} ({r.display})<br /></span>)}</td></tr>)}</tbody></table></div>
        ) : loaded && !aErr && <p className="small muted">No stored alert on the first {alerts.length} loaded carries a lure reason{more ? " (load more to look further)" : ""}. A payment is linked only when the backend's lure memory raised it (payer warned by a risky message, or payee named in one).</p>}
        <p className="small muted">Looked at {num(alerts.length)} alert(s), newest first.{" "}
          {more && <button className="btn" type="button" id="sc-more" onClick={() => take(false)}>Load more alerts</button>}</p></div>
      <div className="sect"><h3>Scam campaigns</h3>
        {cErr && <ErrorState what="The campaigns could not be loaded." text={cErr} onRetry={retry} />}
        {camps && (camps.length ? (
          <ul className="log">{camps.map((c) => <li key={c.campaign_id}><b className="mono">{c.campaign_id}</b> · {c.size} alerts ({(c.alerts || []).map((id: string) => <span key={id}><a className="mono" href={`#/alerts/${enc(id)}`}>{id}</a>{" "}</span>)})
            · linked by {(c.linked_by || []).map(words).join(", ") || "n/a"} · {(c.victims || []).length} payers, {(c.payees || []).length} payees
            {c.sample_script && <><br /><span className="small muted">Script (redacted): {c.sample_script}</span></>}</li>)}</ul>
        ) : <p className="small muted">No campaign: the backend links alerts into a campaign only by a shared payee, a payee identifier in a message, or near-identical scripts.</p>)}
        <p className="src">GET /api/v2/alerts (first page, then Load more), GET /api/v2/campaigns. {linked} campaign(s) with a stated link. A message in the history is not itself joined to an alert: the backend links messages to payments through the lure memory only.</p></div>
    </Card>
  );
}

function Messages() {
  const [model, setModel] = useState<Model>(null);
  const [rev, setRev] = useState(0);
  const bump = useCallback(() => setRev((r) => r + 1), []);
  return (
    <>
      <div className="grid cols-2"><CheckMessage model={model} onScored={bump} /><ModelCard /></div>
      <History rev={rev} onModel={setModel} />
      <Links rev={rev} />
    </>
  );
}

// ---------------------------------------------------------------- screening

function Sanctions() {
  const a = useAction<any>();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget), type = String(f.get("type") || "");
    a.run(() => api("/v2/sanctions/screen", {method: "POST", body: {name: String(f.get("name") || "").trim(), ...(type ? {type} : {})}}));
  };
  return (
    <Card id="sn" title="Sanctions screening">
      <form className="form" onSubmit={submit}>
        <label className="field full">Name<input name="name" type="text" required maxLength={300} autoComplete="off" /></label>
        <label className="field">Type<select name="type"><option value="">any</option><option>individual</option><option>entity</option></select></label>
        <div className="row-btns full"><button className="btn primary" type="submit" disabled={a.busy}>Screen name</button></div>
      </form>
      <div aria-live="polite">
        {a.err && <Err text={a.err} />}
        {a.out && <div id="sn-out" data-hit={String(a.out.hit)}>
          <p className="small"><span className={`pill ${a.out.hit ? "p-bad" : "p-ok"}`}>{a.out.hit ? "hit" : "no hit"}</span> threshold <span className="mono">{a.out.threshold}</span> (fitted on validation only)</p>
          <div className="table-wrap"><table><caption className="sr-only">Five closest list entries</caption>
            <thead><tr><th scope="col">List entry</th><th scope="col">List id</th><th scope="col">Program</th><th scope="col" className="r">Score</th><th scope="col">Result</th></tr></thead>
            <tbody>{(a.out.matches || []).map((m: any) => <tr key={m.list_id}><td>{m.name}</td><td className="mono">{m.list_id}</td><td>{m.program}</td><td className="r mono">{fixed(m.score, 4)}</td>
              <td><span className={`pill plain ${m.score >= a.out.threshold ? "p-bad" : ""}`}>{m.score >= a.out.threshold ? "hit" : "below"}</span></td></tr>)}</tbody></table></div></div>}
      </div>
      <p className="src">POST /api/v2/sanctions/screen against service/models/sanctions_sdn.csv (a synthetic list).</p>
    </Card>
  );
}

const Registry = () => <label className="field">Registry<select name="registry">{REGISTRIES.map((r) => <option key={r} value={r}>{words(r)}</option>)}</select></label>;
const Checks = ({rows}: {rows: Array<{name: string; v: boolean}>}) => (
  <ul className="checks">{rows.map((c) => <li key={c.name}><span className={`pill ${c.v ? "p-ok" : "p-bad"}`}>{c.v ? "pass" : "fail"}</span> <span className="mono small">{c.name}</span></li>)}</ul>);

function Payee() {
  const a = useAction<any>();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget), type = String(f.get("account_type") || "");
    a.run(() => api("/v2/payee/check", {method: "POST", body: {entered_name: String(f.get("entered_name") || "").trim(), account_name: String(f.get("account_name") || "").trim(), ...(type ? {account_type: type} : {})}}));
  };
  const v = a.out?.verdict as string | undefined;
  return (
    <Card id="py" title="Payee check">
      <form className="form" onSubmit={submit}>
        <label className="field full">Name the payer typed<input name="entered_name" type="text" required maxLength={300} autoComplete="off" /></label>
        <label className="field full">Account holder name<input name="account_name" type="text" required maxLength={300} autoComplete="off" /></label>
        <label className="field">Account type<select name="account_type"><option value="">any</option><option>individual</option><option>business</option></select></label>
        <div className="row-btns full"><button className="btn primary" type="submit" disabled={a.busy}>Check payee</button></div>
      </form>
      <div aria-live="polite">
        {a.err && <Err text={a.err} />}
        {a.out && <div id="py-out" data-verdict={v}>
          <p className="small"><span className={`pill ${v === "match" ? "p-ok" : v === "close_match" ? "p-warn" : "p-bad"}`}>{words(v)}</span> score <span className="mono">{fixed(a.out.score, 4)}</span></p>
          <p className="small">{a.out.reason}</p>
          {a.out.suggested_name && <p className="small">Holder: <b>{a.out.suggested_name}</b></p>}</div>}
      </div>
      <p className="src">POST /api/v2/payee/check. Verdicts: match, close match, no match.</p>
    </Card>
  );
}

const MatcherEval = () => (
      <Card id="sn-eval" title="Matcher v2 evaluation">
        <dl className="kv"><dt>Threshold</dt><dd className="mono">{sanctionsV2.threshold.v}</dd>
          <dt>Fresh test precision</dt><dd className="mono">{fixed(sanctionsV2.precision.v, 4)}</dd>
          <dt>Fresh test recall</dt><dd className="mono">{fixed(sanctionsV2.recall.v, 4)}</dd>
          <dt>Adopted</dt><dd><Yes v={sanctionsV2.adopted.v} /></dd></dl>
        <Checks rows={sanctionsV2.checks} />
        <Src facts={[sanctionsV2.threshold, sanctionsV2.precision, sanctionsV2.recall, sanctionsV2.adopted, ...sanctionsV2.checks]} list={SCAM_SOURCES} />
      </Card>);

const PayeeEval = () => (
      <Card id="py-eval" title="Payee check v2 evaluation">
        <dl className="kv"><dt>Thresholds</dt><dd className="mono">match {payeeV2.tHi.v}, close {payeeV2.tLo.v}</dd>
          <dt>Match precision, fresh test</dt><dd className="mono">{fixed(payeeV2.precision.v, 4)}</dd>
          <dt>Same person: match or close</dt><dd className="mono">{fixed(payeeV2.sameClose.v, 4)}</dd>
          <dt>Adopted</dt><dd><Yes v={payeeV2.adopted.v} /> <span className="small muted">{payeeV2.adopted.v ? "" : "v1 stays served"}</span></dd></dl>
        <Checks rows={payeeV2.checks} />
        <Src facts={[payeeV2.tHi, payeeV2.tLo, payeeV2.precision, payeeV2.sameClose, payeeV2.adopted, ...payeeV2.checks]} list={SCAM_SOURCES} />
      </Card>);

function Consortium() {
  const [led, setLed] = useState<any>(null), [err, setErr] = useState("");
  const check = useAction<any>(), pub = useAction<any>();
  const load = useCallback(() => api("/v2/consortium").then((x) => { setLed(x); setErr(""); }, (e) => setErr(fail(e))), []);
  useEffect(() => { load(); }, [load]);
  const submitCheck = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    check.run(() => api("/v2/consortium/check", {method: "POST", body: {registry: f.get("registry"), identifier: String(f.get("identifier") || "").trim()}}));
  };
  const submitPublish = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {bank: f.get("bank"), registry: f.get("registry"), identifier: String(f.get("identifier") || "").trim(), reason: String(f.get("reason") || "").trim() || undefined};
    pub.run(async () => { const r = await api("/v2/consortium/publish", {method: "POST", body}); toast(`Published as entry ${r.seq}`); load(); return r; });
  };
  const banks = Object.keys(led?.members ?? {});
  const {shown, hidden} = newest<any>(led?.entries ?? [], 20);
  return (
    <Card id="cs" title="Consortium">
      <p className="small">Banks share salted hashes of mule identifiers, never raw account numbers. For a mule account the identifier is <span className="mono">bank:account</span>.</p>
      <form className="form" onSubmit={submitCheck} aria-label="Check an identifier">
        <Registry /><label className="field">Identifier to check<input name="identifier" type="text" required maxLength={200} autoComplete="off" /></label>
        <div className="row-btns full"><button className="btn primary" type="submit" disabled={check.busy}>Check identifier</button></div>
      </form>
      <div aria-live="polite">
        {check.err && <Err text={check.err} />}
        {check.out && <p className="small" id="cs-out" data-flagged={String(check.out.flagged)}><span className={`pill ${check.out.flagged ? "p-bad" : "p-ok"}`}>{check.out.flagged ? "flagged" : "not flagged"}</span>{" "}
          {check.out.flagged ? `reported by ${check.out.banks.length} bank(s): ${check.out.banks.join(", ")}; ${check.out.entries} entr${check.out.entries === 1 ? "y" : "ies"}` : "no entry for this identifier"}</p>}
      </div>
      <div className="sect"><h3>Publish a flag</h3>
        <p className="small muted">Needs an analyst or supervisor key; the server refuses other roles (403) and refuses outright in some modes. The server signs as the bank named here only on the public demo.</p>
        <form className="form" onSubmit={submitPublish} aria-label="Publish a flag">
          <label className="field">Publishing bank<select name="bank">{banks.map((b) => <option key={b}>{b}</option>)}</select></label>
          <Registry />
          <label className="field">Identifier<input name="identifier" type="text" required maxLength={200} autoComplete="off" /></label>
          <label className="field">Reason (kept to 120 characters)<input name="reason" type="text" maxLength={120} placeholder="confirmed mule" /></label>
          <div className="row-btns full"><button className="btn" type="submit" disabled={pub.busy}>Publish</button></div>
        </form>
        <div aria-live="polite">{pub.err && <Err text={pub.err} />}{pub.out && <p className="msg ok small" id="cs-pub">Published entry {pub.out.seq} for {pub.out.bank} (token {short(pub.out.token)}).</p>}</div></div>
      <div className="sect"><h3>Signed ledger</h3>
        {err && <ErrorState what="The consortium ledger could not be loaded." text={err} onRetry={load} />}
        {led && <>
          <p className="small"><span className={`pill ${led.valid ? "p-ok" : "p-bad"}`}>{led.valid ? "chain valid" : "chain broken"}</span> {led.entries.length} entr{led.entries.length === 1 ? "y" : "ies"} · merkle root <code title={led.merkle_root}>{short(led.merkle_root, 16)}</code></p>
          {shown.length ? <div className="table-wrap"><table id="cs-ledger"><caption className="sr-only">Newest consortium entries</caption>
            <thead><tr><th scope="col" className="r">Seq</th><th scope="col">Bank</th><th scope="col">Registry</th><th scope="col">Token</th><th scope="col">Reason</th><th scope="col">Hash</th></tr></thead>
            <tbody>{shown.map((e) => <tr key={e.seq}><td className="r mono">{e.seq}</td><td>{e.bank}</td><td>{words(e.registry)}</td><td className="mono"><code title={e.token}>{short(e.token)}</code></td><td className="sc-wrap">{e.reason}</td><td className="mono"><code title={e.hash}>{short(e.hash)}</code></td></tr>)}</tbody></table></div>
            : <p className="empty">The ledger has no entry yet.</p>}
          {hidden > 0 && <p className="small muted">{hidden} older entr{hidden === 1 ? "y" : "ies"} not shown.</p>}</>}
        <p className="src">GET /api/v2/consortium, POST /api/v2/consortium/check, POST /api/v2/consortium/publish.</p></div>
    </Card>
  );
}

function Screening() {
  return <div className="grid cols-3"><div className="stack"><Sanctions /><MatcherEval /></div><div className="stack"><Payee /><PayeeEval /></div><Consortium /></div>;
}

export default function Scam() {
  const screening = useRoute().params[0] === "screening";
  return (
    <>
      <nav className="seg sc-tabs" aria-label="Scam intelligence views">
        <a href="#/scam" aria-current={screening ? undefined : "page"}>Messages</a>
        <a href="#/scam/screening" aria-current={screening ? "page" : undefined}>Screening</a>
      </nav>
      {screening ? <Screening /> : <Messages />}
    </>
  );
}
