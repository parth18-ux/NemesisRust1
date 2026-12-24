// The case workspace at #/investigations/{id}: header, narrative draft, linked alerts and their payments, the network excerpt (account
// links), the merged timeline, the ledger history (paged GET /api/v2/audit), every case action (POST .../actions, a fresh X-Nonce
// each), comments and evidence. Closing takes two people: the requester's Approve and Reject are off, and the server enforces it too.
import {useCallback, useEffect, useRef, useState, type FormEvent} from "react";
import {api, getKey} from "../lib/api";
import {CHAIN_NOTE, PRIOS, STAGES, actionBody, actorOf, caseLedger, closureGate, enc, fetchAudit, postAction, seedAccounts, shortTime, slaOf, timeline, voidLabel, voidedSeqs, words, type Audit, type Inv, type Me} from "../lib/cases";
import {money} from "../lib/alerts";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {useRoute} from "../lib/router";
import {toast} from "../lib/toast";
import {Evidence} from "./Evidence";
import {EvidenceFiles} from "./EvidenceFiles";
import {NarrativePanel, focusKey} from "./Assistant";
import {PrioPill, Progress, SlaPill, StatusPill, fail} from "./CasePills";

type Data = {inv: Inv; alerts: Inv[]; auditSource: string; auditEntries: any[]};

const Band = ({band}: {band?: string}) => (band ? <span className={`pill p-${band}`}>{band}</span> : <span className="muted">n/a</span>);

function Actions({inv, me, free, msg, setMsg, onSaved}: {inv: Inv; me: Me; free: string[]; msg: string; setMsg: (m: string) => void; onSaved: () => Promise<void>}) {
  const s = useStore(session);
  const people = s.demoAnalysts.filter((k) => k.role === "analyst" || k.role === "supervisor");
  const {closed, pending, isRequester, canReopen} = closureGate(inv, me);
  const cl = inv.closure || {};
  const [busy, setBusy] = useState(false);
  const send = async (action: string, body: Record<string, unknown>) => {
    setBusy(true); setMsg("");
    try {
      await postAction(inv.case_id, body);
      toast(`${inv.case_id}: ${words(action)} saved`);
      await onSaved();
    } catch (e) { setMsg(`${words(action)}: ${fail(e)}`); } finally { setBusy(false); }
  };
  const form = (action: string) => (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); send(action, actionBody(action, new FormData(e.currentTarget))); };
  const dis = closed || busy;
  return (
    <>
      <p className="small muted">{me ? `Acting as ${me.analyst} (${me.role}).` : getKey() ? "Acting with your analyst key." : "Read only: choose an analyst or supervisor key in the top bar to act."}{" "}
        Every action is recorded in the hash-chained ledger.</p>
      <div id="ws-msg" role="status" aria-live="polite">{msg && <p className="msg err" role="alert">{msg}</p>}</div>
      <form className="act" data-act="assign" onSubmit={form("assign")}><label className="field">Assignee
        {people.length ? <select name="assignee" defaultValue={inv.assignee ?? ""}>{people.map((p) => <option key={p.analyst} value={p.analyst}>{p.analyst} ({p.role})</option>)}</select>
          : <input name="assignee" type="text" maxLength={128} defaultValue={inv.assignee ?? ""} placeholder="analyst id" />}</label>
        <button className="btn" type="submit" disabled={dis}>Assign</button></form>
      <p className="small muted">An analyst can take work themselves; assigning someone else needs a supervisor.</p>
      <form className="act" data-act="priority" onSubmit={form("priority")}><label className="field">Priority<select name="priority" defaultValue={inv.priority}>{PRIOS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
        <button className="btn" type="submit" disabled={dis}>Set priority</button></form>
      <form className="act" data-act="status" onSubmit={form("status")}><label className="field">Status<select name="status" defaultValue={inv.status}>{STAGES.slice(0, 3).map((x) => <option key={x} value={x}>{words(x)}</option>)}</select></label>
        <button className="btn" type="submit" disabled={dis || pending}>Set status</button></form>
      <form className="act" data-act="sla" onSubmit={form("sla")}><label className="field">SLA (hours from now)<input name="sla_hours" type="number" min="0.1" max="2160" step="any" inputMode="decimal" placeholder="e.g. 24" /></label>
        <button className="btn" type="submit" disabled={dis}>Set SLA</button></form>
      <form className="act" data-act="add_alert" onSubmit={form("add_alert")}><label className="field">Add alert
        {free.length ? <select name="alert_id">{free.map((a) => <option key={a} value={a}>{a}</option>)}</select> : <input name="alert_id" type="text" maxLength={64} placeholder="alert id" />}</label>
        <button className="btn" type="submit" disabled={dis}>Add alert</button></form>
      <div className="close-box">
        <h3>Closure (four-eyes)</h3>
        <p className="small">Rule: one person requests the closure with a reason; a <b>different</b> analyst or supervisor approves or rejects it. Closing decides no payment.</p>
        {closed ? <>
          <p className="small">Closed: requested by <b>{cl.requested_by ?? "?"}</b>, approved by <b>{cl.approved_by ?? "?"}</b> at <span className="mono">{shortTime(cl.decided_at)}</span>.</p>
          <p className="small muted">Reason: {cl.reason ?? ""}</p>
          <button className="btn" type="button" data-do="reopen" disabled={busy || !canReopen} onClick={() => send("reopen", {action: "reopen"})}>Reopen</button>
          <span className="small muted">Reopening needs a supervisor key.</span></>
          : pending ? <>
            <p className="small">Requested by <b>{cl.requested_by}</b> at <span className="mono">{shortTime(cl.requested_at)}</span>.</p>
            <p className="small muted">Reason: {cl.reason ?? ""}</p>
            <div className="row-btns">
              <button className="btn primary" type="button" data-do="approve_close" disabled={busy || isRequester} onClick={() => send("approve_close", {action: "approve_close"})}>Approve closure</button>
              <button className="btn" type="button" data-do="reject_close" disabled={busy || isRequester} onClick={() => send("reject_close", {action: "reject_close"})}>Reject closure</button></div>
            {isRequester && <p className="small msg err" id="ws-4eyes">You requested this closure, so you cannot decide it: a different analyst or supervisor must approve or reject it.</p>}</>
            : <form className="act" data-act="request_close" onSubmit={form("request_close")}><label className="field">Reason for closing<textarea name="text" rows={2} maxLength={1000} required /></label>
              <button className="btn" type="submit" disabled={busy}>Request closure</button></form>}
      </div>
    </>
  );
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
  const [msg, setMsg] = useState(""); // one message line for the actions and the comment form (#ws-msg)
  // in demo mode the session store does not follow the chosen key, so ask the server who it is (a new key remounts the section)
  const [me, setMe] = useState<Me>(null);
  useEffect(() => { if (getKey()) api("/v2/whoami").then(setMe, () => setMe(null)); }, []);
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

  // a source link or an accepted draft names a row: scroll to it once the case is drawn
  const focus = route.query.get("focus");
  const ready = d && "inv" in d;
  useEffect(() => { if (ready && focus) focusKey(focus); }, [ready, focus, d]);

  if (!d) return <p className="muted" role="status">Loading…</p>;
  if ("error" in d) return d.notFound
    ? <div className="banner" role="alert">No investigation <span className="mono">{id}</span>. <a href="#/investigations">All investigations</a></div>
    : <div className="banner err" role="alert">{d.error}</div>;

  const {inv, alerts} = d;
  const {txns, audit, free} = extra!;
  const s = slaOf(inv);
  const ev = timeline(inv, alerts, txns, money);
  const seeds = seedAccounts(alerts);
  const ledger = audit ? caseLedger(audit.entries, inv.case_id, alerts.map((a) => a.alert_id)) : d.auditEntries;
  const voided = voidedSeqs(ledger);

  return (
    <div className="ws">
      <p className="small"><a href="#/investigations">&larr; All investigations</a></p>
      <section className="card ws-head" aria-labelledby="ws-h">
        <div className="card-h"><h2 id="ws-h"><span className="mono">{inv.case_id}</span> · {inv.title}</h2><StatusPill s={inv.status} /> <PrioPill p={inv.priority} />
          <a className="btn" href={`#/reports/${enc(inv.case_id)}`}>Investigation report</a></div>
        <dl className="kv ws-kv">
          <dt>Assignee</dt><dd>{inv.assignee || <span className="muted">unassigned</span>}</dd>
          <dt>SLA</dt><dd id="ws-sla"><SlaPill c={inv} /> <span className="small muted mono">{inv.status === "closed" ? "" : `due ${shortTime(inv.sla_due)}`}</span></dd>
          <dt>Progress</dt><dd><Progress c={inv} /> {words(inv.status)}</dd>
          <dt>Opened</dt><dd>by {inv.created_by} · <span className="mono small">{shortTime(inv.created_at)}</span></dd>
          <dt>Alerts</dt><dd>{alerts.length}</dd>
          <dt>Summary</dt><dd>{inv.summary || <span className="muted">none</span>}</dd>
        </dl>
        {s.state === "overdue" && <p className="msg err">The SLA is past due.</p>}
      </section>
      <section className="card" aria-labelledby="ws-ai"><div className="card-h"><h2 id="ws-ai">Narrative draft (template)</h2>
        <a className="btn" href={`#/assistant/${enc(inv.case_id)}`}>Open on its own page</a>
        <a className="btn" id="ws-agent" href={`#/assistant?view=agent&case=${enc(inv.case_id)}`}>Run an agent investigation</a></div>
        <NarrativePanel caseId={inv.case_id} onAccepted={async (saved) => { await load(); location.hash = `#/investigations/${enc(id)}?focus=ledger-${(saved.history || []).at(-1)?.ledger_seq}`; }} /></section>
      <div className="ws-grid">
        <div className="ws-col">
          <section className="card" aria-labelledby="ws-a"><div className="card-h"><h2 id="ws-a">Alerts and their payments</h2></div>
            <div className="table-wrap"><table><thead><tr><th scope="col">Alert</th><th scope="col">Status</th><th scope="col">Transaction</th><th scope="col">Payment</th>
              <th scope="col" className="r">Risk</th><th scope="col">Typology</th><th scope="col">Triage</th></tr></thead>
              <tbody>{alerts.map((a) => {
                if (a.missing) return <tr key={a.alert_id}><td className="mono">{a.alert_id}</td><td colSpan={6} className="muted">This alert is no longer held by the desk.</td></tr>;
                const t = txns.get(a.alert_id)?.transaction, p = a.payment || {}, wf = a.workflow || {}, tid = a.event_id || a.alert_id;
                return <tr key={a.alert_id}><td><a className="mono" href={`#/alerts/${enc(a.alert_id)}`}>{a.alert_id}</a></td><td title={a.shown_decision}>{a.status}</td>
                  <td><a className="mono" href={`#/transactions/${enc(tid)}`}>{tid}</a></td>
                  <td className="small"><span className="mono">{p.from_account}</span> &rarr; <a className="mono" href={`#/network?${new URLSearchParams({account: p.to_account ?? "", bank: p.to_bank ?? ""})}`}>{p.to_account}</a>
                    {" "}· <span className="num">{money(p.amount_paid, p.payment_currency)}</span> · <span className="mono">{p.timestamp}</span></td>
                  <td className="r">{t ? <><span className="num">{typeof t.risk === "number" ? t.risk.toFixed(4) : "n/a"}</span> <Band band={t.band} /></> : <span className="muted">n/a</span>}</td>
                  <td>{(t?.typologies || []).map(words).join(", ") || <span className="muted">none</span>}</td>
                  <td className="small">{wf.assignee ?? "unassigned"} · {wf.priority ?? "no priority"}</td></tr>;
              })}</tbody></table></div></section>
          <section className="card" aria-labelledby="ws-n"><div className="card-h"><h2 id="ws-n">Network excerpt</h2>
            <span className="caption" role="note">A connection is not evidence of wrongdoing.</span></div>
            <ul className="plainlist" id="ws-accounts">{seeds.map((x) => <li key={`${x.bank}:${x.account}`}><a className="mono" href={`#/network?${new URLSearchParams({account: x.account, bank: x.bank})}`}>{x.bank}:{x.account}</a></li>)}</ul>
            <p className="small" id="ws-gmsg">The {seeds.length} accounts of this investigation's payments. Select an account to open it, with its neighbours, in Network intelligence.</p></section>
          <section className="card" aria-labelledby="ws-t"><div className="card-h"><h2 id="ws-t">Timeline</h2><span className="small muted">{ev.length} events, newest first</span></div>
            <ul className="log tl">{ev.map((e, i) => (
              <li key={i}><span className="pill plain">{e.kind}</span> <span className="mono small">{shortTime(e.t)}</span>{e.who && <> · <b>{e.who}</b></>}
                <div>{e.link && <><a className="mono" href={e.link.href}>{e.link.label}</a> </>}{e.text}{e.voided && <> <span className="pill p-bad">{e.voided}</span></>}</div></li>))}</ul>
            <p className="src">Payments (payment time), ledger entries of the alerts, case actions and comments, merged by time.</p></section>
          <section className="card" aria-labelledby="ws-l"><div className="card-h"><h2 id="ws-l">Audit history</h2>
            {audit && <span className={`pill ${audit.chainValid ? "p-ok" : "p-bad"}`}>ledger chain {audit.chainValid ? "valid" : "NOT valid"}</span>}</div>
            <div className="table-wrap"><table><thead><tr><th scope="col" className="r">Seq</th><th scope="col">Time (UTC)</th><th scope="col">Analyst</th><th scope="col">Action</th>
              <th scope="col">Status</th><th scope="col">Hash</th></tr></thead>
              <tbody>{ledger.map((e) => (
                <tr key={e.seq} data-focus={`ledger-${e.seq}`}><td className="r num">{e.seq}</td><td className="mono small">{shortTime(e.at)}</td><td>{actorOf(e) ?? <span className="muted">system</span>}</td>
                  <td>{words(e.action || e.type)}{!e.case_id && <> <span className="small muted mono">{e.alert_id}</span></>}</td>
                  <td>{words(e.status ?? e.decision ?? "")}{voidLabel(voided, e.seq) && <> <span className="pill p-bad">{voidLabel(voided, e.seq)}</span></>}</td>
                  <td className="mono small" title={e.hash}>{String(e.hash).slice(0, 16)}…</td></tr>))}</tbody></table></div>
            <p className="src">{d.auditSource}{audit ? "; the case's entries and its alerts' entries, from GET /api/v2/audit" : ""}. {audit && CHAIN_NOTE} Comment and reason texts enter the ledger as SHA-256 hashes.</p></section>
        </div>
        <div className="ws-col">
          <section className="card" aria-labelledby="ws-x"><div className="card-h"><h2 id="ws-x">Actions</h2></div>
            <Actions key={`${inv.status}:${(inv.history || []).length}`} inv={inv} me={me} free={free} msg={msg} setMsg={setMsg} onSaved={load} /></section>
          <Comments inv={inv} setMsg={setMsg} onSaved={load} />
          <section className="card" aria-labelledby="ws-e"><div className="card-h"><h2 id="ws-e">Evidence and attachments</h2></div>
            <EvidenceFiles key={inv.case_id} caseId={inv.case_id} me={me} onSaved={load} />
            <h3>Signed evidence packs</h3>
            <p className="small muted">One pack for each alert of this investigation.</p>
            <ul className="ev-list">{alerts.filter((a) => !a.missing).map((a) => <Evidence key={a.alert_id} id={a.alert_id} />)}</ul></section>
        </div>
      </div>
    </div>
  );
}
