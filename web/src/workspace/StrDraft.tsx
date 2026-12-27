// One STR draft at #/reports/str/{alert}: GET /api/v2/alerts/{id}/str, a template over the evidence pack (no language model), for analyst
// review. Nothing is filed: the page has no submit; Download saves the draft as the server sent it.
import {Fragment, useEffect, useState} from "react";
import {saveJson} from "../lib/alerts";
import {enc, words} from "../lib/cases";
import {fetchStr, reason, show, strSections} from "../lib/reports";
import {money} from "../lib/alerts";
import {ErrorState, Loading} from "../components/States";

export default function StrDraft({id}: {id: string}) {
  const [s, setS] = useState<any | {error: string} | null>(null);
  useEffect(() => {
    let live = true;
    setS(null);
    fetchStr(id).then((d) => live && setS(d), (e) => live && setS({error: reason(e)}));
    return () => { live = false; };
  }, [id]);
  if (!s) return <Loading label={`Loading the STR draft of ${id}…`} rows={6} />;
  if (s.error) return <ErrorState what="The STR draft could not be loaded." text={s.error}><a href="#/reports">All reports</a></ErrorState>;
  const sec = strSections(s);
  return (
    <article className="rp" aria-labelledby="str-h" data-str={id}>
      <div className="rp-bar no-print"><a href="#/reports">&larr; Reports and evidence</a> <a href={`#/alerts/${enc(id)}`}>Alert {id}</a>
        <span className="sp" /><button className="btn" type="button" id="str-json" onClick={() => saveJson(`str-draft-${String(id).replace(/[^\w.-]/g, "_")}.json`, s)}>Download JSON</button>
        <button className="btn primary" type="button" onClick={() => window.print()}>Print or save as PDF</button></div>
      <header className="rp-head">
        <div><p className="rp-kicker">Suspicious transaction report · alert <span className="mono">{id}</span></p>
          <h2 id="str-h">STR draft for {id}</h2><p className="rp-lead">{s.summary}</p></div>
        <div className="rp-seal warn" role="note"><p className="verdict">Not filed</p><p id="str-status">{s.status}</p>
          <p className="small">Nothing leaves RuseTect from this page.</p></div></header>
      <div className="str-grid">
        <div className="str-main">
          <section className="rp-s" aria-labelledby="str-a"><h3 id="str-a">A. Reporting entity</h3><p>{show(sec.entity)}</p></section>
          <section className="rp-s" aria-labelledby="str-b"><h3 id="str-b">B. Transactions</h3>
            <div className="table-wrap"><table aria-label="Transactions in the draft"><thead><tr><th scope="col">Date and time</th><th scope="col">From</th><th scope="col">To</th>
              <th scope="col" className="r">Amount</th><th scope="col">Mode</th></tr></thead>
              <tbody>{sec.transactions.map((t: any, i: number) => <tr key={i}><td className="mono small">{t.date_time}</td><td className="mono">{t.from}</td><td className="mono">{t.to}</td>
                <td className="r num">{money(t.amount, t.currency)}</td><td>{show(t.mode)}</td></tr>)}</tbody></table></div></section>
          <section className="rp-s" aria-labelledby="str-c"><h3 id="str-c">C. Linked accounts and alerts</h3>
            <dl className="kv">{Object.entries(sec.linked).map(([k, v]) => <Fragment key={k}><dt>{words(k)}</dt><dd className="mono">{show(v)}</dd></Fragment>)}</dl></section>
          <section className="rp-s" aria-labelledby="str-d"><h3 id="str-d">D. Grounds of suspicion</h3><ul className="rp-list">{sec.grounds.map((g, i) => <li key={i}>{g}</li>)}</ul></section>
          <section className="rp-s" aria-labelledby="str-e"><h3 id="str-e">E. Action taken</h3><ul className="rp-list">{sec.actions.map((g, i) => <li key={i}>{g}</li>)}</ul></section>
        </div>
        <aside className="str-side"><section className="rp-s" aria-labelledby="str-f"><h3 id="str-f">F. Attachments and provenance</h3>
          <dl className="kv">{Object.entries(sec.attachments).map(([k, v]) => <Fragment key={k}><dt>{words(k)}</dt><dd className="mono hash">{show(v)}</dd></Fragment>)}</dl>
          <p className="small muted">{s.disclaimer}</p><p className="src cap">Source: GET /api/v2/alerts/{id}/str</p></section></aside>
      </div>
    </article>
  );
}
