// Section I, Reports and evidence. #/reports: STR drafts, the signing key, evidence-pack verification, the audit trail and the case
// reports. #/reports/{case}: the case report. #/reports/{case}?ai={id}: one AI report draft. #/reports/str/{alert}: one STR draft.
import {Fragment, useEffect, useState, type ReactNode} from "react";
import {api} from "../lib/api";
import {CHAIN_NOTE, actorOf, chainState, enc, entryText, shortTime, words} from "../lib/cases";
import {STATUS_CLS} from "../lib/cases";
import {fetchKey, keyRows, latest, reason, strRows} from "../lib/reports";
import {toast} from "../lib/toast";
import {useRoute} from "../lib/router";
import {PrioPill} from "./CasePills";
import {Evidence} from "./Evidence";
import {AiReport} from "./AiReport";
import CaseReport from "./CaseReport";
import StrDraft from "./StrDraft";
import {How} from "../components/Answer";
import {EmptyArt} from "../components/Ring";
import {ErrorState, Loading} from "../components/States";

type Load<T> = {data: T} | {error: string} | null;
/** One card's data: its own error state, so one failed call leaves the other cards alone. */
function useLoad<T>(f: () => Promise<T>): Load<T> {
  const [s, setS] = useState<Load<T>>(null);
  useEffect(() => { let live = true; f().then((data) => live && setS({data}), (e) => live && setS({error: reason(e)})); return () => { live = false; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return s;
}
const Wait = <T,>({s, children}: {s: Load<T>; children: (d: T) => ReactNode}) =>
  !s ? <Loading /> : "error" in s ? <ErrorState what="This part could not be loaded." text={s.error} /> : <>{children(s.data)}</>;

const STR_SHOWN = 12;
function StrCard({alerts}: {alerts: Load<any[]>}) {
  return (
    <section className="rp-part" aria-labelledby="rp-str"><h2 id="rp-str">STR drafts (per alert)</h2>
      <p className="small muted">A suspicious transaction report drafted from the alert and its evidence. A template for analyst review, never filed automatically.</p>
      <Wait s={alerts}>{(all) => { const rows = strRows(all); return <>
        {rows.length ? <div className={`table-wrap m-rows rp-rows${rows.length > STR_SHOWN ? " tall" : ""}`}><table role="table" aria-label="STR drafts by alert"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Alert</th><th role="columnheader" scope="col">Payment time</th><th role="columnheader" scope="col">To</th>
          <th role="columnheader" scope="col" className="r">Amount</th><th role="columnheader" scope="col">Alert status</th><th role="columnheader" scope="col">Draft</th></tr></thead>
          <tbody role="rowgroup">{rows.map((r) => <tr role="row" key={r.id} data-str-row={r.id}><td role="cell" className="mono t-id">{r.id}</td><td role="cell" className="mono small t-time">{r.time}</td><td role="cell" className="mono t-to">{r.to}</td>
            <td role="cell" className="r num t-amt">{r.amount}</td><td role="cell" className="t-st">{r.status}</td><td role="cell" className="t-go"><a className="btn" href={`#/reports/str/${enc(r.id)}`}>View STR draft</a></td></tr>)}</tbody></table></div>
          : <p className="empty">No alert yet, so no STR draft.</p>}
        <p className="src cap">Source: GET /api/v2/alerts (the first {all.length}); GET /api/v2/alerts/{"{id}"}/str drafts the STR</p></>; }}</Wait>
    </section>
  );
}

function KeyCard() {
  const s = useLoad(fetchKey);
  return (
    <section className="rp-part" aria-labelledby="rp-key"><h2 id="rp-key">Signing key</h2>
      <p className="small muted">Anyone who holds this public key can check a signature without RuseTect.</p>
      <Wait s={s}>{(k) => <>
        <dl className="kv">{keyRows(k).map(([a, b]) => <Fragment key={a}><dt>{a}</dt><dd className="mono hash">{b}</dd></Fragment>)}</dl>
        <div className="row-btns"><button className="btn" type="button" onClick={() => navigator.clipboard.writeText(k.public_key_b64).then(() => toast("Public key copied"), () => toast("Could not copy: select the key text instead"))}>Copy public key</button></div>
        <p className="src cap">Source: GET /api/v2/keys/public</p></>}</Wait>
    </section>
  );
}

function VerifyCard({alerts}: {alerts: Load<any[]>}) {
  const [id, setId] = useState("");
  return (
    <section aria-labelledby="rp-ver"><h2 className="answer-k" id="rp-ver">Verify an evidence pack</h2>
      <Wait s={alerts}>{(all) => { const cur = id || all[0]?.alert_id || ""; return all.length ? <>
        <label className="field">Alert
          <select id="rp-pick" value={cur} onChange={(e) => setId(e.target.value)}>{all.map((a) => <option key={a.alert_id} value={a.alert_id}>{a.alert_id}</option>)}</select></label>
        <ul className="ev-list" id="rp-ver-out"><Evidence key={cur} id={cur} /></ul>
        <How label="What this checks"><p>The server checks only the signature over <span className="mono">signed_fields</span> (pack hash and alert id). The page shows "Verified" only when the server answers valid: true.</p></How>
        <p className="src cap">Source: GET /api/v2/alerts/{"{id}"}/evidence, then POST /api/v2/verify</p></> : <p className="empty">No alert yet, so no evidence pack.</p>; }}</Wait>
    </section>
  );
}

function AuditCard({s}: {s: Load<any>}) {
  return (
    <section className="rp-part" aria-labelledby="rp-aud"><div className="card-h"><h2 id="rp-aud">Audit trail</h2>
      {s && "data" in s && <span className={`pill ${s.data.chain_valid ? "p-ok" : "p-bad"}`}>{chainState(s.data.chain_valid)}</span>}</div>
      <p className="small muted">{CHAIN_NOTE}</p>
      <Wait s={s}>{(a) => { const rows = latest(a.entries || [], 10); return <>
        {rows.length ? <div className="table-wrap m-rows rp-led"><table role="table" aria-label="Latest ledger entries"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col" className="r">Seq</th><th role="columnheader" scope="col">Time (UTC)</th><th role="columnheader" scope="col">Actor</th><th role="columnheader" scope="col">Event</th><th role="columnheader" scope="col">Hash</th></tr></thead>
          <tbody role="rowgroup">{rows.map((e: any) => <tr role="row" key={e.hash}><td role="cell" className="r num t-id">{e.seq}</td><td role="cell" className="mono small t-time">{shortTime(e.at)}</td><td role="cell" className="t-who">{actorOf(e) ?? <span className="muted">system</span>}</td>
            <td role="cell" className="t-ev">{entryText(e)}</td><td role="cell" className="mono small t-hash" title={e.hash}>{String(e.hash).slice(0, 16)}…</td></tr>)}</tbody></table></div> : <p className="empty">No ledger entry yet.</p>}
        <p className="src cap">Source: GET /api/v2/audit, latest {rows.length} of {a.total} entries</p></>; }}</Wait>
    </section>
  );
}

const CASES_SHOWN = 12;
function CasesCard() {
  const [every, setEvery] = useState(false);
  const s = useLoad(() => api("/v2/investigations?limit=500"));
  return (
    <section className="rp-part" aria-labelledby="rp-h"><h2 id="rp-h">Investigation reports</h2>
      <p className="small muted">One printable document for each case, with payments, evidence, notes and audit history. Its signatures are checked again each time it is opened.</p>
      <Wait s={s}>{(r) => { const all: any[] = r.investigations || []; return <>
        {all.length ? <ul className="rp-docs">{(every ? all : all.slice(0, CASES_SHOWN)).map((c) => <li key={c.case_id}>
          <p className="rp-kicker">{c.case_id}</p>
          <h3><a href={`#/reports/${enc(c.case_id)}`}>{c.title}</a></h3>
          <p className="rp-doc-n"><span className={`pill ${STATUS_CLS[c.status] ?? ""}`}>{words(c.status)}</span> <PrioPill p={c.priority} /> <span className="small muted">{(c.alert_ids || []).length} alert{(c.alert_ids || []).length === 1 ? "" : "s"} · updated {shortTime(c.updated_at)}</span></p></li>)}</ul>
          : <div className="quiet"><EmptyArt /><p>No investigation yet. Open one from an alert, and its report appears here.</p><a className="btn" href="#/alerts">Open alert management</a></div>}
        {!every && all.length > CASES_SHOWN && <button className="btn" type="button" id="rp-every" onClick={() => setEvery(true)}>Show all {all.length} reports</button>}
        <p className="src cap">Source: GET /api/v2/investigations</p></>; }}</Wait>
    </section>
  );
}

const CHAIN = (v: boolean | null) => (v ? "The chain holds" : v === null ? "Check not finished" : "The chain is broken");
function Overview() {
  const alerts = useLoad<any[]>(() => api("/v2/alerts?limit=200").then((p) => p.alerts || []));
  const audit = useLoad(() => api("/v2/audit"));
  return (
    <div className="rp-page">
      <section className="answer" id="rp-state" aria-labelledby="rp-state-h">
        <div className="answer-main"><h2 className="answer-k" id="rp-state-h">State of the audit record</h2>
          <Wait s={audit}>{(a) => <><p className="answer-v"><b className="words">{a.total || a.chain_valid === false ? CHAIN(a.chain_valid) : "Nothing recorded yet"}</b></p>
            <p className="answer-n">{a.total} {a.total === 1 ? "entry" : "entries"} in the audit trail. {!a.total && a.chain_valid !== false ? "The first alert or case action starts it." : a.chain_valid ? `The server checked every hash and every link between entries${a.chain_signed === true ? ", and the signed end of every chain" : ""}.` : a.chain_valid === null ? "The server has not checked every entry yet. Load the page again." : "An entry was changed or removed. Do not rely on these reports until this is explained."}</p></>}</Wait></div>
        <div className="answer-side"><VerifyCard alerts={alerts} /></div>
      </section>
      <CasesCard />
      <StrCard alerts={alerts} />
      <div className="rp-two"><AuditCard s={audit} /><KeyCard /></div>
    </div>
  );
}

export default function Reports() {
  const {params: [a, b], query} = useRoute(), ai = query.get("ai");
  return a === "str" && b ? <StrDraft key={b} id={b} /> : a && ai ? <AiReport key={`${a} ${ai}`} caseId={a} id={ai} /> : a ? <CaseReport key={a} id={a} /> : <Overview />;
}
