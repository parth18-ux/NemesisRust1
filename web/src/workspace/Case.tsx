// The case workspace at #/investigations/{id}: what the case is and its two-person closure, the merged timeline as the spine, and the
// evidence beside it (money ring, linked alerts and their payments, files, packs); below it the narrative draft, the ledger history, every case action (POST .../actions, a fresh X-Nonce
// each), comments and evidence. Closing takes two people: the requester's Approve and Reject are off, and the server enforces it too.
import {Fragment, useCallback, useEffect, useRef, useState, type FormEvent} from "react";
import {api, getKey} from "../lib/api";
import {CHAIN_NOTE, PRIOS, STAGES, actionBody, actorOf, chainState, closureGate, enc, entryText, fetchAudit, ledgerKey, postAction, roleBlock, seedAccounts, shortTime, slaOf, timeline, voidLabel, voidReasons, words, type Audit, type Inv, type Me, type TlEvent} from "../lib/cases";
import {money} from "../lib/alerts";
import {session, useMe} from "../lib/session";
import {useStore} from "../lib/store";
import {useRoute} from "../lib/router";
import {toast} from "../lib/toast";
import {Evidence} from "./Evidence";
import {AiReports} from "./AiReport";
import {EvidenceFiles} from "./EvidenceFiles";
import {NarrativePanel, focusKey} from "./Assistant";
import {PrioPill, Progress, SlaPill, StatusPill, fail} from "./CasePills";
import {ErrorState, Loading} from "../components/States";
import {How} from "../components/Answer";
import {MoneyMap} from "./MoneyMap";

const MAP_MAX = 8; // accounts whose payments are read for the picture
type Data = {inv: Inv; alerts: Inv[]; auditSource: string; auditEntries: any[]};

const Band = ({band}: {band?: string}) => (band ? <span className={`pill p-${band}`}>{band}</span> : <span className="muted">n/a</span>);

type Send = (action: string, body: Record<string, unknown>) => Promise<void>;
const submitAs = (send: Send, action: string) => (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); send(action, actionBody(action, new FormData(e.currentTarget))); };

/** Closing takes two people: who asked, who decided, and what the person at the desk can do now. */
function Closure({inv, me, busy, send}: {inv: Inv; me: Me; busy: boolean; send: Send}) {
  const {closed, pending, isRequester, canReopen} = closureGate(inv, me);
  const cl = inv.closure || {}, off = busy || !!roleBlock(me, "work on investigations"), asked = closed || pending;
  const last = !asked && cl.requested_by; // an earlier round stays on the record: refused, or approved and then reopened
  return (
    <div className="close-box">
      <h3>Closure (four-eyes)</h3>
      <ol className="stages path">
        <li className={asked ? "done" : "off"}><b>1. One person asks</b><span className="small">{asked ? <>Requested by <b>{cl.requested_by ?? "?"}</b> at <span className="mono">{shortTime(cl.requested_at)}</span></> : last ? <>no request is open; the last one was by <b>{cl.requested_by}</b> at <span className="mono">{shortTime(cl.requested_at)}</span></> : "not asked yet"}</span></li>
        <li className={closed ? "done" : "off"}><b>2. A different person decides</b><span className="small">{closed ? <>approved by <b>{cl.approved_by ?? "?"}</b> at <span className="mono">{shortTime(cl.decided_at)}</span></> : pending ? "waiting for a decision" : last ? <>last time {cl.rejected_by ? <>rejected by <b>{cl.rejected_by}</b></> : <>approved by <b>{cl.approved_by ?? "?"}</b>, then reopened</>}{cl.rejected_by && <> at <span className="mono">{shortTime(cl.decided_at)}</span></>}</> : "analyst or supervisor"}</span></li>
      </ol>
      {asked && <p className="small">Reason: {cl.reason ?? "not available"}</p>}
      {closed ? <div className="row-btns">
        <button className="btn" type="button" data-do="reopen" disabled={off || !canReopen} onClick={() => send("reopen", {action: "reopen"})}>Reopen</button>
        <span className="small muted">Reopening needs a supervisor key.</span></div>
        : pending ? <>
          <div className="row-btns">
            <button className="btn primary" type="button" data-do="approve_close" disabled={off || isRequester} onClick={() => send("approve_close", {action: "approve_close"})}>Approve closure</button>
            <button className="btn" type="button" data-do="reject_close" disabled={off || isRequester} onClick={() => send("reject_close", {action: "reject_close"})}>Reject closure</button></div>
          {isRequester && <p className="small msg err" id="ws-4eyes">You requested this closure, so you cannot decide it: a different analyst or supervisor must approve or reject it.</p>}</>
          : <form className="act" data-act="request_close" onSubmit={submitAs(send, "request_close")}><label className="field">Reason for closing<textarea name="text" rows={2} maxLength={1000} required /></label>
            <button className="btn" type="submit" disabled={off}>Request closure</button></form>}
      <p className="small muted">Closing decides no payment.</p>
    </div>);
}

function Actions({inv, me, free, busy, send}: {inv: Inv; me: Me; free: string[]; busy: boolean; send: Send}) {
  const people = useStore(session).demoAnalysts.filter((k) => k.role === "analyst" || k.role === "supervisor");
  const {closed, pending} = closureGate(inv, me);
  const noRole = roleBlock(me, "work on investigations"), dis = closed || busy || !!noRole;
  return (
    <>
      <p className="small muted">{me ? `Acting as ${me.analyst} (${me.role}).` : getKey() ? "Acting with your analyst key." : "Read only: choose an analyst or supervisor key in the top bar to act."}{" "}
        An analyst can take work themselves; assigning someone else needs a supervisor. Every action is recorded in the hash-chained ledger.</p>
      {noRole && <p className="small muted" id="ws-role">{noRole}</p>}
      <div className="acts">
      <form className="act" data-act="assign" onSubmit={submitAs(send, "assign")}><label className="field">Assignee
        {people.length ? <select name="assignee" defaultValue={inv.assignee ?? ""}>{people.map((p) => <option key={p.analyst} value={p.analyst}>{p.analyst} ({p.role})</option>)}</select>
          : <input name="assignee" type="text" maxLength={128} defaultValue={inv.assignee ?? ""} placeholder="analyst id" />}</label>
        <button className="btn" type="submit" disabled={dis}>Assign</button></form>
      <form className="act" data-act="priority" onSubmit={submitAs(send, "priority")}><label className="field">Priority<select name="priority" defaultValue={inv.priority}>{PRIOS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
        <button className="btn" type="submit" disabled={dis}>Set priority</button></form>
      <form className="act" data-act="status" onSubmit={submitAs(send, "status")}><label className="field">Status<select name="status" defaultValue={inv.status}>{STAGES.slice(0, 3).map((x) => <option key={x} value={x}>{words(x)}</option>)}</select></label>
        <button className="btn" type="submit" disabled={dis || pending}>Set status</button></form>
      <form className="act" data-act="sla" onSubmit={submitAs(send, "sla")}><label className="field">SLA (hours from now)<input name="sla_hours" type="number" min="0.1" max="2160" step="any" inputMode="decimal" placeholder="e.g. 24" /></label>
        <button className="btn" type="submit" disabled={dis}>Set SLA</button></form>
      <form className="act" data-act="add_alert" onSubmit={submitAs(send, "add_alert")}><label className="field">Add alert
        {free.length ? <select name="alert_id">{free.map((a) => <option key={a} value={a}>{a}</option>)}</select> : <input name="alert_id" type="text" maxLength={64} placeholder="alert id" />}</label>
        <button className="btn" type="submit" disabled={dis}>Add alert</button></form>
      </div>
    </>
  );
}

/** The spine of the page: everything that happened, newest first, under the day it happened on. */
function Timeline({ev}: {ev: TlEvent[]}) {
  const day = (e: TlEvent) => shortTime(e.t).slice(0, 10);
  const kind = (e: TlEvent) => (e.kind === "payment" ? "is-pay" : /^case|^comment/.test(e.kind) ? "is-case" : undefined);
  return <ol className="log tl spine">{ev.map((e, i) => (
    <Fragment key={i}>{(i === 0 || day(ev[i - 1]) !== day(e)) && <li className="tl-day"><h3>{day(e)}</h3></li>}
      <li className={kind(e)}><span className="mono tl-t">{shortTime(e.t).slice(11, 16)}</span>
        <div><p><b>{e.kind}</b>{e.who && <> by {e.who}</>}</p><p>{e.link && <><a className="mono" href={e.link.href}>{e.link.label}</a> </>}{e.text}{e.voided && <> <span className="pill p-bad">{e.voided}</span></>}</p></div></li></Fragment>))}</ol>;
}

function Comments({inv, setMsg, onSaved}: {inv: Inv; setMsg: (m: string) => void; onSaved: () => Promise<void>}) {
  const [busy, setBusy] = useState(false);
  const comments: any[] = inv.comments || [];
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true); setMsg("");
    try { await postAction(inv.case_id, actionBody("comment", new FormData(form))); toast(`${inv.case_id}: comment saved`); form.reset(); await onSaved(); }
    catch (err) { setMsg(`Comment: ${fail(err)}`); } finally { setBusy(false); }
  };
  return (
    <section className="card" aria-labelledby="ws-c"><div className="card-h"><h2 id="ws-c">Analyst comments</h2><span className="small muted">{comments.length}</span></div>
      <ul className="log" id="ws-comments">{comments.length ? comments.map((c, i) => [c, i] as const).reverse().map(([c, i]) => (
        <li key={i} data-focus={`comment-${i}`}><b>{c.analyst}</b> · <span className="mono small">{shortTime(c.at)}</span><div>{c.text}</div></li>)) : <li className="muted">No comment yet.</li>}</ul>
      <form className="act col" data-act="comment" onSubmit={add}><label className="field">New comment<textarea name="text" rows={3} maxLength={1000} required /></label>
        <button className="btn primary" type="submit" disabled={busy}>Add comment</button></form></section>
  );
}

export default function Case({id}: {id: string}) {
  const route = useRoute();
  const [d, setD] = useState<Data | {error: string; notFound: boolean} | null>(null);
  const [extra, setExtra] = useState<{txns: Map<string, any>; audit: Audit | null; free: string[]} | null>(null);
  const [msg, setMsg] = useState(""); // one message line for the closure, the actions and the comment form (#ws-msg)
  const [busy, setBusy] = useState(false);
  const who = useMe(), me: Me = who ?? null;
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    let r: any;
    try { r = await api(`/v2/investigations/${enc(id)}`); } catch (e: any) { if (live.current) setD({error: fail(e), notFound: e?.status === 404}); return; }
    const alerts: Inv[] = r.alerts || [];
    const [audit, free, tx] = await Promise.all([
      fetchAudit().catch(() => null),
      api("/v2/alerts?limit=200").then((p) => (p.alerts || []).filter((a: Inv) => !a.case_id).map((a: Inv) => a.alert_id as string)).catch(() => [] as string[]),
      Promise.allSettled(alerts.map((a) => api("/v2/transactions/" + enc(a.event_id || a.alert_id)))),
    ]);
    if (!live.current) return;
    const txns = new Map<string, any>();
    tx.forEach((x, i) => { if (x.status === "fulfilled") txns.set(alerts[i].alert_id, x.value); });
    setExtra({txns, audit, free});
    setD({inv: r.investigation, alerts, auditSource: r.audit_source ?? "", auditEntries: r.audit_entries || []});
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const send: Send = async (action, body) => {
    setBusy(true); setMsg("");
    try { await postAction(id, body); toast(`${id}: ${words(action)} saved`); await load(); }
    catch (e) { setMsg(`${words(action)}: ${fail(e)}`); } finally { if (live.current) setBusy(false); }
  };

  // a source link or an accepted draft names a row: scroll to it once the case is drawn
  const focus = route.query.get("focus");
  const ready = d && "inv" in d;
  useEffect(() => { if (ready && focus) focusKey(focus); }, [ready, focus, d]);

  if (!d) return <Loading rows={8} />;
  if ("error" in d) return d.notFound
    ? <div className="banner" role="alert">No investigation <span className="mono">{id}</span>. <a href="#/investigations">All investigations</a></div>
    : <ErrorState what="The investigation could not be loaded." text={d.error} />;

  const {inv, alerts} = d;
  const {txns, audit, free} = extra!;
  const s = slaOf(inv);
  const ev = timeline(inv, alerts, txns, money);
  const seeds = seedAccounts(alerts);
  const ledger = d.auditEntries;
  const voided = voidReasons(ledger);

  const stage = inv.status === "pending_closure" ? "Waiting for a second person to decide the closure." : inv.status === "closed" ? "Closed by two people." : inv.assignee ? `${inv.assignee} is working on it.` : "Nobody has taken this case yet.";
  const pays = alerts.filter((a) => a.payment).length;

  return (
    <div className="ws">
      <p className="small"><a href="#/investigations">&larr; All investigations</a></p>
      <div id="ws-msg" role="status" aria-live="polite">{msg && <p className="msg err" role="alert">{msg}</p>}</div>
      <section className="answer" aria-labelledby="ws-h">
        <div className="answer-main">
          <p className="answer-k"><StatusPill s={inv.status} /> <PrioPill p={inv.priority} /></p>
          <h2 id="ws-h" className="answer-v"><span className="mono">{inv.case_id}</span> {inv.title}</h2>
          <p className="answer-n">{stage} {inv.summary}</p>
          <dl className="kv ws-kv">
            <dt>Assignee</dt><dd>{inv.assignee || <span className="muted">unassigned</span>}</dd>
            <dt>SLA</dt><dd id="ws-sla"><SlaPill c={inv} /> <span className="small muted mono">{inv.status === "closed" ? "" : `due ${shortTime(inv.sla_due)}`}</span></dd>
            <dt>Progress</dt><dd><Progress c={inv} /> {words(inv.status)}</dd>
            <dt>Opened</dt><dd>by {inv.created_by} · <span className="mono small">{shortTime(inv.created_at)}</span></dd>
          </dl>
          {s.state === "overdue" && <p className="msg err">The SLA is past due.</p>}
          <p className="btn-row"><a className="btn" href={`#/reports/${enc(inv.case_id)}`}>Investigation report</a></p>
        </div>
        <div className="answer-side"><Closure key={`${inv.status}:${(inv.history || []).length}`} inv={inv} me={me} busy={busy} send={send} /></div>
      </section>
      <div className="ws-grid">
        <div className="ws-col">
          <section aria-labelledby="ws-t"><div className="card-h"><h2 id="ws-t">Timeline</h2><span className="small muted">{ev.length} events, newest first, times in UTC</span></div>
            <Timeline ev={ev} />
            <p className="src cap">Source: payments (payment time), ledger entries of the alerts, case actions and comments from GET /api/v2/investigations/{"{id}"} and GET /api/v2/transactions/{"{id}"}, merged by time</p></section>
          <Comments inv={inv} setMsg={setMsg} onSaved={load} />
          <section className="card" aria-labelledby="ws-x"><div className="card-h"><h2 id="ws-x">Actions</h2></div>
            <Actions key={`${inv.status}:${(inv.history || []).length}`} inv={inv} me={me} free={free} busy={busy} send={send} /></section>
          <section className="card" aria-labelledby="ws-ai"><div className="card-h"><h2 id="ws-ai">Narrative draft (template)</h2>
            <a className="btn" href={`#/assistant/${enc(inv.case_id)}`}>Open on its own page</a>
            <a className="btn" id="ws-agent" href={`#/assistant?view=agent&case=${enc(inv.case_id)}`}>Run an agent investigation</a></div>
            <NarrativePanel caseId={inv.case_id} onAccepted={async (saved) => { await load(); location.hash = `#/investigations/${enc(id)}?focus=${ledgerKey(saved.history?.at(-1)?.ledger_seq, saved.history?.at(-1)?.ledger_hash)}`; }} /></section>
          <AiReports key={`ai-${inv.case_id}`} caseId={inv.case_id} me={who} />
        </div>
        <div className="ws-col">
          <section className="card" aria-labelledby="ws-n"><div className="card-h"><h2 id="ws-n">Network excerpt</h2></div>
            <MoneyMap accounts={seeds.slice(0, MAP_MAX)} always={[...txns.values()].map((x) => x.transaction).filter(Boolean)} tall />
            <ul className="plainlist inline" id="ws-accounts">{seeds.map((x) => <li key={`${x.bank}:${x.account}`}><a className="mono" href={`#/network?${new URLSearchParams({account: x.account, bank: x.bank})}`}>{x.bank}:{x.account}</a></li>)}</ul>
            <p className="small muted" id="ws-gmsg">The {seeds.length} accounts of this case's payments. Select one to open it in Network.{seeds.length > MAP_MAX && ` The picture reads the first ${MAP_MAX}.`} <span role="note">A connection is not evidence of wrongdoing.</span></p></section>
          <section className="card" aria-labelledby="ws-a"><div className="card-h"><h2 id="ws-a">Alerts and their payments</h2><span className="small muted">{alerts.length} alert{alerts.length === 1 ? "" : "s"}, {pays} payment{pays === 1 ? "" : "s"}</span></div>
            <ul className="log ws-al">{alerts.map((a) => {
              if (a.missing) return <li key={a.alert_id}><span className="mono">{a.alert_id}</span> <span className="muted">This alert is no longer held by the desk.</span></li>;
              const t = txns.get(a.alert_id)?.transaction, p = a.payment || {}, wf = a.workflow || {}, tid = a.event_id || a.alert_id, types = (t?.typologies || []).map(words).join(", ");
              return <li key={a.alert_id}>
                <p><a className="mono" href={`#/alerts/${enc(a.alert_id)}`}>{a.alert_id}</a> {t && <Band band={t.band} />} <b className="num">{money(p.amount_paid, p.payment_currency)}</b></p>
                <p><span className="mono">{p.from_account}</span> to <a className="mono" href={`#/network?${new URLSearchParams({account: p.to_account ?? "", bank: p.to_bank ?? ""})}`}>{p.to_account}</a>, <span className="mono">{p.timestamp}</span></p>
                <p className="muted">{a.status}, {a.shown_decision}. Risk {typeof t?.risk === "number" ? t.risk.toFixed(4) : "not available"}{types && `, ${types}`}. {wf.assignee ?? "Unassigned"}, {wf.priority ?? "no priority"}. <a href={`#/transactions/${enc(tid)}`}>Open the payment</a></p></li>;
            })}</ul></section>
          <section className="card" aria-labelledby="ws-e"><div className="card-h"><h2 id="ws-e">Evidence and attachments</h2></div>
            <EvidenceFiles key={inv.case_id} caseId={inv.case_id} me={me} onSaved={load} />
            <h3>Signed evidence packs</h3>
            <p className="small muted">One pack for each alert of this investigation.</p>
            <ul className="ev-list">{alerts.filter((a) => !a.missing).map((a) => <Evidence key={a.alert_id} id={a.alert_id} />)}</ul></section>
        </div>
      </div>
      <section className="card" aria-labelledby="ws-l"><div className="card-h"><h2 id="ws-l">Audit history</h2>
        {audit && <span className={`pill ${audit.chainValid ? "p-ok" : "p-bad"}`}>ledger {chainState(audit.chainValid)}</span>}</div>
        <div className="table-wrap"><table><thead><tr><th scope="col" className="r">Seq</th><th scope="col">Time (UTC)</th><th scope="col">Analyst</th><th scope="col">Action</th>
          <th scope="col">Status</th><th scope="col">Hash</th></tr></thead>
          <tbody>{ledger.map((e) => (
            <tr key={e.hash} data-focus={ledgerKey(e.seq, e.hash)}><td className="r num">{e.seq}</td><td className="mono small">{shortTime(e.at)}</td><td>{actorOf(e) ?? <span className="muted">system</span>}</td>
              <td>{entryText(e)}{!e.case_id && <> <span className="small muted mono">{e.alert_id}</span></>}</td>
              <td>{words(e.status ?? e.decision ?? "")}{voidLabel(voided, e) && <> <span className="pill p-bad">{voidLabel(voided, e)}</span></>}</td>
              <td className="mono small" title={e.hash}>{String(e.hash).slice(0, 16)}…</td></tr>))}</tbody></table></div>
        <How label="How the record is kept"><p>{audit && CHAIN_NOTE} Comment and reason texts enter the ledger as SHA-256 hashes.</p></How>
        <p className="src cap">Source: {d.auditSource}</p></section>
    </div>
  );
}
