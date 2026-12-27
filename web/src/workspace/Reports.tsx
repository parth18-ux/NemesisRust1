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
import {Empty, ErrorState, Loading} from "../components/States";

type Load<T> = {data: T} | {error: string} | null;
/** One card's data: its own error state, so one failed call leaves the other cards alone. */
function useLoad<T>(f: () => Promise<T>): Load<T> {
  const [s, setS] = useState<Load<T>>(null);
  useEffect(() => { let live = true; f().then((data) => live && setS({data}), (e) => live && setS({error: reason(e)})); return () => { live = false; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return s;
}
const Wait = <T,>({s, children}: {s: Load<T>; children: (d: T) => ReactNode}) =>
  !s ? <Loading /> : "error" in s ? <ErrorState what="This part could not be loaded." text={s.error} /> : <>{children(s.data)}</>;

function StrCard({alerts}: {alerts: Load<any[]>}) {
  return (
    <section className="card" aria-labelledby="rp-str"><div className="card-h"><h2 id="rp-str">STR drafts (per alert)</h2></div>
      <Wait s={alerts}>{(all) => { const rows = strRows(all); return <>
        <div className="table-wrap"><table aria-label="STR drafts by alert"><thead><tr><th scope="col">Alert</th><th scope="col">Payment time</th><th scope="col">To</th>
          <th scope="col" className="r">Amount</th><th scope="col">Alert status</th><th scope="col">Draft</th></tr></thead>
          <tbody>{rows.length ? rows.map((r) => <tr key={r.id} data-str-row={r.id}><td className="mono">{r.id}</td><td className="mono small">{r.time}</td><td className="mono">{r.to}</td>
            <td className="r num">{r.amount}</td><td>{r.status}</td><td><a className="btn" href={`#/reports/str/${enc(r.id)}`}>View STR draft</a></td></tr>)
            : <tr><td colSpan={6} className="empty">No alert yet, so no STR draft.</td></tr>}</tbody></table></div>
        <p className="src">Source: GET /api/v2/alerts (the first {all.length}); GET /api/v2/alerts/{"{id}"}/str drafts the STR from the alert and its evidence. A template for analyst review, never filed automatically.</p></>; }}</Wait>
    </section>
  );
}

function KeyCard() {
  const s = useLoad(fetchKey);
  return (
    <section className="card" aria-labelledby="rp-key"><div className="card-h"><h2 id="rp-key">Signing key</h2></div>
      <Wait s={s}>{(k) => <>
        <dl className="kv">{keyRows(k).map(([a, b]) => <Fragment key={a}><dt>{a}</dt><dd className="mono hash">{b}</dd></Fragment>)}</dl>
        <div className="row-btns"><button className="btn" type="button" onClick={() => navigator.clipboard.writeText(k.public_key_b64).then(() => toast("Public key copied"), () => toast("Could not copy: select the key text instead"))}>Copy public key</button>
          <span className="src">GET /api/v2/keys/public</span></div></>}</Wait>
    </section>
  );
}

function VerifyCard({alerts}: {alerts: Load<any[]>}) {
  const [id, setId] = useState("");
  return (
    <section className="card" aria-labelledby="rp-ver"><div className="card-h"><h2 id="rp-ver">Verify an evidence pack</h2></div>
      <Wait s={alerts}>{(all) => { const cur = id || all[0]?.alert_id || ""; return all.length ? <>
        <label className="field">Alert
          <select id="rp-pick" value={cur} onChange={(e) => setId(e.target.value)}>{all.map((a) => <option key={a.alert_id} value={a.alert_id}>{a.alert_id}</option>)}</select></label>
        <ul className="ev-list" id="rp-ver-out"><Evidence key={cur} id={cur} /></ul>
        <p className="src">GET /api/v2/alerts/{"{id}"}/evidence, then POST /api/v2/verify, which checks only the signature over <span className="mono">signed_fields</span> (pack hash and alert id).
          The page shows "Verified" only when the server answers valid: true.</p></> : <p className="empty">No alert yet, so no evidence pack.</p>; }}</Wait>
    </section>
  );
}

function AuditCard() {
  const s = useLoad(() => api("/v2/audit"));
  return (
    <section className="card" aria-labelledby="rp-aud"><div className="card-h"><h2 id="rp-aud">Audit trail</h2>
      {s && "data" in s && <span className={`pill ${s.data.chain_valid ? "p-ok" : "p-bad"}`}>{chainState(s.data.chain_valid)}</span>}</div>
      <Wait s={s}>{(a) => <>
        <div className="table-wrap"><table aria-label="Latest ledger entries"><thead><tr><th scope="col" className="r">Seq</th><th scope="col">Time (UTC)</th><th scope="col">Actor</th><th scope="col">Event</th><th scope="col">Hash</th></tr></thead>
          <tbody>{latest(a.entries || [], 10).map((e: any) => <tr key={e.hash}><td className="r num">{e.seq}</td><td className="mono small">{shortTime(e.at)}</td><td>{actorOf(e) ?? <span className="muted">system</span>}</td>
            <td>{entryText(e)}</td><td className="mono small" title={e.hash}>{String(e.hash).slice(0, 16)}…</td></tr>)}</tbody></table></div>
        <p className="src">Latest 10 of {a.total} entries, GET /api/v2/audit. {CHAIN_NOTE}</p></>}</Wait>
    </section>
  );
}

function CasesCard() {
  const s = useLoad(() => api("/v2/investigations?limit=500"));
  return (
    <section className="card" aria-labelledby="rp-h"><div className="card-h"><h2 id="rp-h">Investigation reports</h2></div>
      <p className="small">A printable report per investigation: case details, payments, relationships, model outputs and signals, evidence provenance, analyst notes, the audit history and the narrative draft,
        with a verification section checked against the server when the report is opened.</p>
      <Wait s={s}>{(r) => { const all: any[] = r.investigations || []; return <>
        <div className="table-wrap"><table aria-label="Investigation reports"><thead><tr><th scope="col">Case</th><th scope="col">Title</th><th scope="col">Status</th><th scope="col">Priority</th>
          <th scope="col" className="r">Alerts</th><th scope="col">Updated</th><th scope="col">Report</th></tr></thead>
          <tbody>{all.length ? all.map((c) => <tr key={c.case_id}><td className="mono">{c.case_id}</td><td className="wrap">{c.title}</td><td><span className={`pill ${STATUS_CLS[c.status] ?? ""}`}>{words(c.status)}</span></td>
            <td><PrioPill p={c.priority} /></td><td className="r num">{(c.alert_ids || []).length}</td><td className="mono small">{shortTime(c.updated_at)}</td>
            <td><a className="btn" href={`#/reports/${enc(c.case_id)}`}>Open report</a></td></tr>)
            : <tr><td colSpan={7}><Empty action={<a className="btn" href="#/alerts">Open alert management</a>}>No investigation yet. Open one from an alert first.</Empty></td></tr>}</tbody></table></div>
        <p className="src">Source: GET /api/v2/investigations. Other reports: <a href="/report">benchmark report</a>, <a href="/docs">API docs</a>.</p></>; }}</Wait>
    </section>
  );
}

function Overview() {
  const alerts = useLoad<any[]>(() => api("/v2/alerts?limit=200").then((p) => p.alerts || []));
  return (
    <div className="rp-page">
      <p className="small">STR drafts, signed evidence packs, verification and the audit trail.</p>
      <div className="grid cols-2"><StrCard alerts={alerts} /><div className="stack"><KeyCard /><VerifyCard alerts={alerts} /></div></div>
      <CasesCard />
      <AuditCard />
    </div>
  );
}

export default function Reports() {
  const {params: [a, b], query} = useRoute(), ai = query.get("ai");
  return a === "str" && b ? <StrDraft key={b} id={b} /> : a && ai ? <AiReport key={`${a} ${ai}`} caseId={a} id={ai} /> : a ? <CaseReport key={a} id={a} /> : <Overview />;
}
