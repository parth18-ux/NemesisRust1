// The browser-built case report at #/reports/{case}: ten sections from the case, payments, evidence packs, narrative and ledger, with
// a verification section the server answers when the report is opened. Print gives a PDF; "Download JSON" saves the data shown.
import {Fragment, useEffect, useRef, useState, type ReactNode} from "react";
import {money, refusedNote, saveJson} from "../lib/alerts";
import {NOTICE, actorOf, enc, entryText, voidReasons, voidLabel, words} from "../lib/cases";
import {fixed} from "../lib/transactions";
import {allVerified, chainVerdict, errOf, gather, notesOf, okOf, packVerdict, reason, relationships, reportData, roleText, seedsOf, stamp, type Gathered} from "../lib/reports";
import {arrange, cyStyle, loadCytoscape} from "../lib/cytoscape";
import {hashOf, snapshot} from "../lib/network";
import {Body, Legend} from "./Assistant";
import {Evidence} from "./Evidence";
import {ErrorState} from "../components/States";

/** The network snapshot: the same graph module and styles as the Network section, depth 1 around each account above. */
function Snapshot({seeds}: {seeds: Array<{bank: string; account: string}>}) {
  const box = useRef<HTMLDivElement>(null);
  const [msg, setMsg] = useState("Network snapshot, one step around each account above.");
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let live = true, cy: any;
    Promise.all([loadCytoscape(), snapshot(seeds, money)]).then(([cytoscape, g]) => {
      if (!live) return;
      cy = cytoscape({container: el, style: cyStyle(), elements: g.els, minZoom: 0.2, maxZoom: 3, boxSelectionEnabled: false});
      arrange(cy, undefined);
      cy.on("tap", "node.account", (e: any) => { location.hash = hashOf({account: e.target.id().split(":").slice(2).join(":"), bank: e.target.id().split(":")[1], depth: 1, from: "", to: ""}); });
      setMsg(`Network snapshot: ${g.accounts} account(s), ${g.payments} payment(s), one step around each account above.${g.failed ? ` ${g.failed} account(s) could not be loaded.` : ""}`);
    }).catch((e) => { if (live) setMsg(`Network snapshot unavailable: ${reason(e)}`); });
    return () => { live = false; cy?.destroy(); };
  }, [seeds]);
  return <><div ref={box} id="rp-graph" className="ws-graph rp-graph" role="img" aria-label="Network snapshot of the accounts in this investigation" />
    <p className="small muted" id="rp-gmsg">{msg}</p></>;
}

const Dl = ({rows}: {rows: Array<[string, ReactNode]>}) => <dl className="kv">{rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>;

export default function CaseReport({id}: {id: string}) {
  const [R, setR] = useState<Gathered | {error: string; notFound: boolean} | null>(null);
  useEffect(() => {
    let live = true;
    setR(null);
    gather(id).then((g) => live && setR(g), (e) => live && setR({error: reason(e), notFound: e?.status === 404}));
    return () => { live = false; };
  }, [id]);

  if (!R) return <p className="muted" role="status">Building the report of {id}: reading the case, payments, evidence packs, narrative and ledger, and verifying…</p>;
  if ("error" in R) return R.notFound
    ? <div className="banner" role="alert">No investigation <span className="mono">{id}</span>. <a href="#/reports">All reports</a></div>
    : <ErrorState what="The report could not be built." text={R.error} />;

  const {d, alerts, txns, packs, narr, audit, verify} = R, inv = d.investigation;
  const ledger: any[] = d.audit_entries || [];
  const chain = chainVerdict(audit), voided = voidReasons(ledger);
  const verdicts = alerts.map((_, i) => packVerdict(packs[i], verify[i]));
  const allOk = allVerified(chain, verdicts);
  const {roles, near} = relationships(alerts, txns);
  const notes = notesOf(inv, alerts, packs);
  const n = okOf(R.narr);
  const cl = inv.closure;
  const seeds = seedsOf(roles);

  return (
    <article className="rp" aria-labelledby="rp-title">
      <div className="rp-bar no-print"><a href="#/reports">&larr; All reports</a> <a href={`#/investigations/${enc(id)}`}>Case workspace</a>
        <span className="sp" /><button className="btn" type="button" id="rp-json" onClick={() => saveJson(`report-${String(inv.case_id).replace(/[^\w.-]/g, "_")}.json`, reportData(R, ledger, chain, verdicts))}>Download JSON</button>
        <button className="btn primary" type="button" id="rp-print" onClick={() => window.print()}>Print or save as PDF</button></div>
      <header className="rp-head">
        <div><p className="rp-kicker">RuseTect investigation report · <span className="mono">{inv.case_id}</span></p>
          <h2 id="rp-title">{inv.title}</h2>
          <p className="small muted">For analyst and compliance review. Rendered {stamp(R.renderedAt)} from the stored case data. Nothing in this report blocked or changed a decision.</p></div>
        <div className={`rp-seal ${allOk ? "ok" : "bad"}`} id="rp-verdict"><p className="verdict">{allOk ? "Signatures verified" : "Not fully verified"}</p>
          <p>{verdicts.filter((v) => v.ok).length} of {verdicts.length} evidence pack{verdicts.length === 1 ? "" : "s"} accepted by the server. Audit chain {chain.ok ? "valid" : "not verified"}.</p>
          <p className="small">Checked when this page opened. Details are in section 10, Verification.</p></div>
      </header>

      <section className="rp-s" aria-labelledby="rp1"><h3 id="rp1">1. Case details</h3>
        <Dl rows={[["Status", words(inv.status)], ["Priority", inv.priority], ["Assignee", inv.assignee || "unassigned"], ["Opened by", inv.created_by],
          ["Summary", inv.summary || "none"], ["Alerts", (inv.alert_ids || []).join(", ")]]} /></section>

      <section className="rp-s" aria-labelledby="rp2"><h3 id="rp2">2. Timestamps</h3>
        <Dl rows={[["Opened", <span className="mono">{stamp(inv.created_at)}</span>], ["Last updated", <span className="mono">{stamp(inv.updated_at)}</span>],
          ["SLA due", <span className="mono">{stamp(inv.sla_due)}{inv.sla_breached ? " (breached)" : ""}</span>],
          ["Closure", cl ? <>requested {stamp(cl.requested_at)} by {cl.requested_by}{cl.decided_at ? `; ${cl.approved_by ? "approved" : "rejected"} ${stamp(cl.decided_at)} by ${cl.approved_by || cl.rejected_by}` : "; awaiting a second person"}</> : "not requested"],
          ["Report rendered", <span className="mono">{stamp(R.renderedAt)}</span>]]} /></section>

      <section className="rp-s" aria-labelledby="rp3"><h3 id="rp3">3. Transaction references</h3>
        <div className="table-wrap"><table aria-label="Transaction references"><thead><tr><th scope="col">Alert</th><th scope="col">Transaction</th><th scope="col">Payment time</th><th scope="col">From</th>
          <th scope="col">To</th><th scope="col" className="r">Amount</th><th scope="col">Decision shown</th><th scope="col">Status</th></tr></thead>
          <tbody>{alerts.map((a) => { const p = a.payment || {}; return (
            <tr key={a.alert_id}><td className="mono">{a.alert_id}</td><td><a className="mono" href={`#/transactions/${enc(a.event_id || a.alert_id)}`}>{a.event_id || a.alert_id}</a></td>
              <td className="mono small">{p.timestamp}</td><td className="mono">{p.from_bank}/{p.from_account}</td><td className="mono">{p.to_bank}/{p.to_account}</td>
              <td className="r num">{money(p.amount_paid, p.payment_currency)}</td><td>{a.shown_decision}</td><td>{words(a.status)}</td></tr>); })}</tbody></table></div></section>

      <section className="rp-s" aria-labelledby="rp4"><h3 id="rp4">4. Entity relationships</h3>
        <p className="small">Accounts in this investigation's payments. A connection is not evidence of wrongdoing.</p>
        <ul className="rp-list">{[...roles].map(([k, r]) => <li key={k}><span className="mono">{k}</span>: {roleText(r)} <span className="small muted">· alerts {[...r.alerts].join(", ")}</span></li>)}</ul>
        {near.length > 0 && <><p className="small">Accounts one stored payment away (from the transaction detail):</p>
          <ul className="rp-list small">{near.slice(0, 30).map((r) => <li key={r.account + r.relation}><span className="mono">{r.account}</span> {r.relation}: {r.payments} payment(s), {money(r.total_amount)}, {r.flagged_payments} flagged</li>)}</ul></>}
        <Snapshot seeds={seeds} /></section>

      <section className="rp-s" aria-labelledby="rp5"><h3 id="rp5">5. Model outputs and detection signals</h3>
        <div className="table-wrap"><table aria-label="Model outputs and detection signals"><thead><tr><th scope="col">Alert</th><th scope="col" className="r">Model risk</th><th scope="col">Band</th><th scope="col">Model reasons</th>
          <th scope="col">Motifs</th><th scope="col">Rules fired (ruleset)</th></tr></thead>
          <tbody>{alerts.map((a, i) => { const x = okOf(txns[i]), c = okOf(packs[i])?.alert?.assessed?.context || {}; return (
            <tr key={a.alert_id}><td className="mono">{a.alert_id}</td>
              <td className="r">{x ? <span className="num">{fixed(x.risk?.score, 5)}</span> : <span className="muted">{errOf(txns[i])}</span>}</td>
              <td>{x?.risk?.band ? <span className={`pill p-${x.risk.band}`}>{x.risk.band}</span> : ""}</td>
              <td className="small">{(x?.explanations?.model_reasons || []).map((r: any) => `${r.feature} = ${r.display}`).join("; ") || "none stored"}</td>
              <td className="small">{(x?.explanations?.motif_reasons || []).map((r: any) => r.display).join("; ") || "none"}</td>
              <td className="small">{(c.reasons || []).join("; ") || "none"}{c.ruleset ? ` (${c.ruleset})` : ""}</td></tr>); })}</tbody></table></div>
        <p className="small muted">Risk is the cascade's served score, not a fraud probability; rules come from the evidence pack.</p></section>

      <section className="rp-s" aria-labelledby="rp6"><h3 id="rp6">6. Evidence provenance</h3>
        <div className="table-wrap"><table aria-label="Evidence provenance"><thead><tr><th scope="col">Alert</th><th scope="col">Pack hash (SHA-256)</th><th scope="col">Signing key</th><th scope="col">Ledger seqs</th></tr></thead>
          <tbody>{alerts.map((a, i) => { const p = okOf(packs[i]); return (
            <tr key={a.alert_id}><td className="mono">{a.alert_id}</td><td className="mono small hash">{p ? p.pack_hash : <span className="muted">{errOf(packs[i])}</span>}</td>
              <td className="mono small">{p?.signature?.alg} {p?.signature?.key_id}</td><td className="mono small">{(p?.audit_entries || []).map((e: any) => e.seq).join(", ")} {refusedNote(p)}</td></tr>); })}</tbody></table></div>
        <div className="no-print"><p className="small">Evidence packs and STR drafts (template, for analyst review; never filed automatically):</p>
          <ul className="ev-list">{alerts.map((a) => <Evidence key={a.alert_id} id={a.alert_id} />)}</ul></div></section>

      <section className="rp-s" aria-labelledby="rp7"><h3 id="rp7">7. Analyst notes</h3>
        {notes.length ? <ul className="rp-list">{notes.map((x, i) => <li key={i}><b>{x.who}</b> <span className="small muted">{x.where}{x.at && <> · <span className="mono">{stamp(x.at)}</span></>}</span><div>{x.text}</div></li>)}</ul>
          : <p className="small muted">No analyst note recorded.</p>}</section>

      <section className="rp-s" aria-labelledby="rp8"><h3 id="rp8">8. Narrative draft</h3>
        <p className="rp-notice"><b>{NOTICE}</b></p>
        {n ? <><Legend /><Body n={n} /><p className="src">{n.generated_by} · digest <span className="mono">{n.digest}</span></p></>
          : <p className="msg err">The narrative could not be generated: {errOf(R.narr)}</p>}</section>

      <section className="rp-s" aria-labelledby="rp9"><h3 id="rp9">9. Audit history</h3>
        <div className="table-wrap"><table aria-label="Audit history"><thead><tr><th scope="col" className="r">Seq</th><th scope="col">Time</th><th scope="col">Entry</th><th scope="col">By</th><th scope="col">Hash</th></tr></thead>
          <tbody>{ledger.map((e) => (
            <tr key={e.hash}><td className="r num">{e.seq}</td><td className="mono small">{stamp(e.at)}</td>
              <td>{entryText(e)} <span className="small muted mono">{e.case_id || e.alert_id || ""}</span>{voidLabel(voided, e) && <> <b>{voidLabel(voided, e)}</b></>}</td>
              <td>{actorOf(e) || "system"}</td><td className="mono small hash">{e.hash}</td></tr>))}</tbody></table></div>
        <p className="small muted">Entries of this case and its alerts, and deletes of its files. Comment texts enter the ledger as SHA-256 hashes.</p></section>

      <section className="rp-s rp-verify" aria-labelledby="rp10" id="rp-verify"><h3 id="rp10">10. Verification (checked at render time)</h3>
        <p className={`rp-v ${chain.ok ? "ok" : "bad"}`} data-chain={String(chain.ok)}><b>{chain.ok ? "Chain valid" : "Not verified"}</b> · {chain.text}</p>
        <ul className="rp-list">{alerts.map((a, i) => (
          <li key={a.alert_id} className={`rp-v ${verdicts[i].ok ? "ok" : "bad"}`} data-pack={a.alert_id} data-valid={String(verdicts[i].ok)}><b>{verdicts[i].ok ? "Verified" : "Not verified"}</b>
            {" "}· <span className="mono">{a.alert_id}</span> · {verdicts[i].text}</li>))}</ul>
        <p className="small muted">The signature check covers the pack hash and alert id the server signed. The server signs a pack when it is read, so this proves the pack
          came from this instance's key; it does not recompute the pack hash independently.</p></section>
      <p className="src cap">Source: GET /api/v2/investigations/{"{id}"}, its transactions, evidence and narrative, GET /api/v2/graph, GET /api/v2/audit, POST /api/v2/verify</p>
    </article>
  );
}
