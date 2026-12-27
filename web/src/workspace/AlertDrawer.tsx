// The chosen alert (deep link #/alerts/{id}): the reason in plain words, the decision (maker-checker review) always in view, the score and
// its reason codes, the transaction timeline, the evidence pack and triage. It sits beside the list where there is room (`beside`), else it
// is a drawer over it. Focus moves in on open and Escape closes; over the list, Tab stays inside too (Workspace owns #scrim).
import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {api, ApiError} from "../lib/api";
import {REVIEW, PRIOS, STATES, bandLabel, changeText, decide, decisionMessage, fetchAlert, money, plainReasons, reviewGate, timelineRows, toRow, triage, triageBody, words, type Alert, type Me} from "../lib/alerts";
import {roleBlock} from "../lib/cases";
import {toast} from "../lib/toast";
import {Evidence} from "./Evidence";
import {Loading} from "../components/States";
import {How} from "../components/Answer";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
export const Band = ({band}: {band: string}) => (band ? <span className={`pill p-${band}`}>{bandLabel(band)}</span> : <span className="muted">n/a</span>);
const PRIO: Record<string, string> = {critical: "p-bad", high: "p-warn", medium: "p-info", low: ""};
export const PrioPill = ({p}: {p: string}) => (p ? <span className={`pill ${PRIO[p] ?? ""}`}>{p}</span> : <span className="muted">none</span>);
export const StatusCell = ({status, state}: {status: string; state: string}) => (
  <><span className={`pill ${status === "blocked" ? "p-bad" : status === "released" ? "p-ok" : "p-info"}`}>{words(status)}</span> <span className="small muted">{words(state)}</span></>);
export const NetLink = ({bank, account, short}: {bank?: string; account?: string; short?: boolean}) => (account
  ? <a className="small" href={`#/network?${new URLSearchParams({account, bank: bank ?? ""})}`} title={`View ${bank ?? ""}:${account} in the network`}>{short ? "network" : "View in network"}</a> : null);
const enc = encodeURIComponent;

/** What is typed and not saved yet, per alert, so choosing another one does not lose it. */
const drafts = new Map<string, string>();

type Msg = {ok: boolean; text: string; warning: string | null} | null;

export function AlertDrawer({alert, me, people, returnTo, beside, onChange, onClose, onInvestigate}: {
  alert: Alert; me: Me; beside?: boolean; returnTo: React.RefObject<HTMLElement | null>; people: Array<{analyst: string; role: string}>;
  onChange: (a: Alert) => void; onClose: () => void; onInvestigate: () => void;
}) {
  const root = useRef<HTMLElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const clicked = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(drafts.get("note:" + alert.alert_id) ?? ""); // kept when the alert is reloaded, cleared once a decision is recorded
  const [rmsg, setRmsg] = useState<Msg>(null);
  const [tmsg, setTmsg] = useState<{ok: boolean; text: string} | null>(null);
  const [timeline, setTimeline] = useState<any[] | {error: string} | null>(null);
  const [stale, setStale] = useState(false); // the server holds a newer version that could not be read yet: no decision until it is
  const row = toRow(alert);
  const a = alert, as = a.assessed || {}, p = a.payment || {}, wf = a.workflow || {};
  const reasons: any[] = as.payment?.reasons || [], ctx: string[] = as.context?.reasons || [];
  const maxImpact = Math.max(0, ...reasons.map((x) => Math.abs(Number(x.impact)) || 0));
  const why = plainReasons(a);
  const gate = reviewGate(a, me);
  const version = a.actions?.length ?? 0;
  const noTriage = roleBlock(me, "triage alerts or open investigations");

  // the drawer owns the shell's scrim while it is open
  // layout effects run in the commit that adds the drawer, so focus is already inside when the element becomes visible
  useLayoutEffect(() => {
    const scrim = document.getElementById("scrim");
    if (beside || !scrim) return;
    scrim.hidden = false; scrim.addEventListener("click", onClose);
    return () => { scrim.hidden = true; scrim.removeEventListener("click", onClose); };
  }, [onClose, beside]);
  // on opening, and when the window narrows and the alert comes to lie over the list
  useLayoutEffect(() => { if (!beside && !root.current?.contains(document.activeElement) && !document.activeElement?.closest(".copilot")) closeBtn.current?.focus({preventScroll: true}); }, [beside]);
  useLayoutEffect(() => closeBtn.current?.focus({preventScroll: true}), []);
  // focus goes back to what opened the drawer, in the same commit that removes it
  // a deep-linked drawer has no opener: fall back to the main region
  useLayoutEffect(() => () => (returnTo.current ?? document.getElementById("main"))?.focus?.(), [returnTo]);
  // Escape closes wherever focus is (a button disabled while saving drops focus to the page); an open dialog takes Escape itself
  useEffect(() => {
    const at = () => document.activeElement; // beside the list, Escape in the search or the Copilot is not meant for the alert
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector("dialog[open]") && (!beside || at() === document.body || root.current?.contains(at()))) onClose(); };
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, [onClose, beside]);
  useEffect(() => {
    let live = true;
    api(`/v2/transactions/${enc(row.txn)}`).then((d) => live && setTimeline(d.timeline || []), (e) => live && setTimeline({error: fail(e)}));
    return () => { live = false; };
  }, [row.txn, version]);

  const trap = (e: React.KeyboardEvent) => {
    if (beside || e.key !== "Tab" || !root.current) return;
    const f = [...root.current.querySelectorAll<HTMLElement>("a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled])")];
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1)?.focus(); }
    else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0]?.focus(); }
  };

  const onReview = async (action: string, btn: HTMLButtonElement) => {
    clicked.current = btn;
    setBusy(true); setRmsg(null);
    try {
      const d = await decide(a, action, note.trim());
      if (d.alert) onChange(d.alert);
      const m = decisionMessage(d, action);
      setRmsg(m);
      if (d.kind === "ok") { setNote(""); drafts.delete("note:" + a.alert_id); toast(`Alert ${a.alert_id}: ${words(d.alert.status)}`); }
    } catch (e) {
      if (e instanceof ApiError && e.kind === "stale") setStale(true);
      setRmsg({ok: false, text: fail(e), warning: null});
      setTimeout(() => clicked.current?.focus(), 0); // the buttons come back enabled after this render
    } finally { setBusy(false); }
  };

  const onReload = async () => {
    setBusy(true);
    const fresh = await fetchAlert(a.alert_id);
    setBusy(false);
    if (!fresh) { setRmsg({ok: false, text: "The latest version of this alert could not be read. Decisions stay off until it can.", warning: null}); return; }
    setStale(false);
    onChange(fresh);
    setRmsg({ok: false, text: `${changeText(a, fresh)} Decide again if still needed.`, warning: null});
  };

  const onTriage = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget), s = (k: string) => String(f.get(k) || "");
    const {body, error} = triageBody(wf, {assignee: s("assignee"), state: s("state"), priority: s("priority"), sla: s("sla_hours"), comment: s("comment")});
    if (!body) { setTmsg({ok: false, text: error!}); return; }
    setBusy(true);
    try {
      const u = {...(await triage(a.alert_id, body)), demo: a.demo};
      drafts.delete("comment:" + a.alert_id);
      onChange(u);
      setTmsg({ok: true, text: `Saved: ${Object.keys(body).join(", ")}.`});
      toast(`Alert ${a.alert_id} updated`);
    } catch (err) { setTmsg({ok: false, text: fail(err)}); } finally { setBusy(false); }
  };

  return (
    <aside id="al-drawer" className={beside ? "drawer beside" : "drawer"} role="dialog" aria-modal={beside ? undefined : true} aria-labelledby="al-dh" ref={root} onKeyDown={trap}>
      <div className="drawer-h"><h2 id="al-dh">Alert <span className="mono">{a.alert_id}</span></h2><Band band={row.band} />
        {a.demo && <span className="pill p-demo plain" title="Demonstration data">Demo</span>}
        <button className="btn icon" type="button" id="al-close" ref={closeBtn} aria-label="Close details" onClick={onClose}>&#10005;</button></div>
      <div className="drawer-b">
        <div className="al-why"><p className="al-lead">{why[0] ? `${why[0]}.` : "The alert carries no reason code."}</p>
          {why.length > 1 && <ul>{why.slice(1).map((x) => <li key={x}>{x}.</li>)}</ul>}</div>
        <dl className="al-facts">
          <div className="wide"><dt>Payment</dt><dd><b className="num">{money(p.amount_paid, p.payment_currency)}</b> {p.payment_format ? `by ${p.payment_format}` : ""} <span className="mono">{p.timestamp} UTC</span></dd></div>
          <div><dt>From</dt><dd><span className="mono">{row.payer}</span> <NetLink bank={p.from_bank} account={p.from_account} /></dd></div>
          <div><dt>To</dt><dd><span className="mono">{row.entity}</span> <NetLink bank={p.to_bank} account={p.to_account} /></dd></div>
          <div><dt>Risk score</dt><dd><b className="num">{row.score ?? "n/a"}</b> <Band band={row.band} /></dd></div>
          <div><dt>Status</dt><dd><StatusCell status={row.status} state={row.state} /></dd></div>
          <div><dt>Due</dt><dd>{wf.sla_due ? <span className="mono">{wf.sla_due}</span> : "not set"}{row.overdue && <> <span className="pill p-bad">overdue</span></>}</dd></div>
          <div><dt>Payment record</dt><dd><a className="mono" href={`#/transactions/${enc(row.txn)}`}>{row.txn}</a></dd></div>
          <div className="wide"><dt>Investigation</dt><dd>{row.case ? <a className="mono" id="al-inv" href={`#/investigations/${enc(row.case)}`}>{row.case}</a>
            : <><button className="btn" type="button" id="al-open-inv" disabled={!!noTriage} onClick={onInvestigate}>Open investigation</button>{noTriage && <span className="small muted"> {noTriage}</span>}</>}</dd></div>
        </dl>
        <How label="How the score was reached"><dl className="kv">
          <dt>Shown decision</dt><dd>{a.shown_decision}</dd>
          <dt>Engine decision</dt><dd>{as.payment_decision ?? as.payment?.decision ?? "n/a"} (model risk {as.payment?.risk ?? "n/a"}, exit {as.payment?.layer_exit ?? "n/a"})</dd>
          <dt>Context band</dt><dd>{as.context_band ?? "n/a"} {as.raised_by_context && "(raised by context)"}</dd>
          <dt>Risk score</dt><dd>{row.score ?? "n/a"} {as.risk_score?.note ?? ""}</dd>
          <dt>Source</dt><dd>{row.source}{a.event_id && <> · event <span className="mono">{a.event_id}</span></>}</dd>
        </dl></How>

        <section className="sect"><h3>Model reasons</h3>
          {reasons.length ? <ul className="shap-list">{reasons.map((x, i) => {
            const imp = Number(x.impact);
            return <li key={i}>{x.display ?? x.feature}{x.feature && x.display && <span className="small muted"> ({x.feature}, impact {x.impact})</span>}
              {Number.isFinite(imp) && maxImpact > 0 && <progress className={`shap ${imp >= 0 ? "raise" : "lower"}`} max={maxImpact} value={Math.abs(imp)} aria-label={`${imp >= 0 ? "Raises" : "Lowers"} the score by ${Math.abs(imp)}`} />}</li>;
          })}</ul> : <p className="small muted">No model reason codes on this alert.</p>}</section>
        <section className="sect"><h3>Context reasons</h3>{ctx.length ? <ul>{ctx.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p className="small muted">None.</p>}</section>
        {as.intervention && <section className="sect"><h3>Customer intervention</h3>
          <p className="small">{as.intervention.screen?.en?.title ?? as.intervention.show}: {as.intervention.screen?.en?.question ?? ""}</p>
          <p className="small muted">Funds: {as.intervention.funds ?? "n/a"}{as.intervention.step_up?.length ? ` · step-up: ${as.intervention.step_up.join(", ")}` : ""}</p></section>}

        <section className="sect" aria-labelledby="al-tl"><h3 id="al-tl">Transaction timeline</h3>
          {timeline === null ? <Loading rows={2} /> : "error" in (timeline as any) ? <p className="small muted">Timeline unavailable: {(timeline as any).error}</p>
            : (timeline as any[]).length ? <ul className="log tl">{timelineRows(timeline as any[]).map(({e, voided}, i) => (
              <li key={i}><b>{words(e.type)}</b> · <span className="mono small">{e.at}</span>{e.analyst ? ` · ${e.analyst}` : ""}{e.action ? ` · ${words(e.action)}` : ""}
                {voided && <> <span className="pill p-bad">{voided}</span></>}
                <div className="small muted mono">ledger #{e.seq} · {String(e.hash ?? "").slice(0, 16)}…</div></li>))}</ul>
              : <p className="small muted">No ledger entry yet.</p>}</section>

        <section className="sect"><h3>Evidence</h3><ul className="ev-list"><Evidence id={a.alert_id} /></ul>
          {as.signature && <p className="small muted">Assessment signed {as.signature.alg}, key <span className="mono">{as.signature.key_id}</span>.</p>}</section>

        <section className="sect" aria-labelledby="al-th"><h3 id="al-th">Triage</h3>
          <form id="al-triage" className="form" key={`t${version}`} noValidate onSubmit={onTriage}>
            <label className="field">Assignee
              {people.length ? <select name="assignee" defaultValue=""><option value="">(unchanged)</option>{people.map((x) => <option key={x.analyst} value={x.analyst}>{x.analyst} ({x.role})</option>)}</select>
                : <input name="assignee" type="text" maxLength={64} defaultValue={wf.assignee ?? ""} placeholder="analyst id" />}</label>
            <label className="field">Status<select name="state" defaultValue={wf.state || "new"}>{STATES.map((s) => <option key={s} value={s}>{words(s)}</option>)}</select></label>
            <label className="field">Priority<select name="priority" defaultValue={wf.priority ?? ""}><option value="">{wf.priority ? "(unchanged)" : "none"}</option>{PRIOS.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
            <label className="field">SLA hours (optional)<input name="sla_hours" type="text" inputMode="decimal" placeholder="desk default" /></label>
            <label className="field full">Comment<textarea name="comment" maxLength={1000} rows={2} defaultValue={drafts.get("comment:" + a.alert_id)} onChange={(e) => drafts.set("comment:" + a.alert_id, e.target.value)} /></label>
            <div className="full"><button className="btn primary" type="submit" disabled={busy}>Save triage</button>{" "}
              <span className="small muted">{noTriage || (me ? `as ${me.analyst} (${me.role})` : "needs an analyst or supervisor key")}</span></div>
          </form>
          <div id="al-tmsg" role="status" aria-live="polite">{tmsg && <p className={`msg ${tmsg.ok ? "ok" : "err"}`} role={tmsg.ok ? undefined : "alert"}>{tmsg.text}</p>}</div></section>

        <section className="sect"><h3>History</h3>{a.actions?.length ? <ul className="log">{[...a.actions].reverse().map((x: any, i: number) => (
          <li key={i}><b>{x.analyst}</b> · {words(x.action)} · <span className="mono small">{x.at}</span>
            {x.changes && <div className="small muted">{Object.entries(x.changes).map(([k, v]) => `${k}: ${v}`).join(" · ")}</div>}{x.note && <div>{x.note}</div>}</li>))}</ul>
          : <p className="small muted">No action yet.</p>}</section>
      </div>
      <section className="drawer-f" aria-label="Decision">
        <p className="small muted">Decides the payment. A block needs two different analysts (four-eyes); release and block are final.
          Block approvals: {gate.approvals.length ? gate.approvals.join(", ") : "none"}{a.status === "block_pending_second_approval" ? " (waiting for a second analyst)" : ""}.</p>
        <form id="al-review" className="form" noValidate onSubmit={(e) => e.preventDefault()}>
          <textarea className="full" name="note" aria-label="Note on the decision (optional)" placeholder="Note (optional)" maxLength={500} rows={1} value={note} onChange={(e) => { setNote(e.target.value); drafts.set("note:" + a.alert_id, e.target.value); }} disabled={!!gate.why} />
          <div className="full btn-row">{REVIEW.map(([k, label]) => (
            <button key={k} className={`btn ${k === "approve_block" ? "danger" : ""}`} type="button" data-review={k} disabled={busy || stale || !!gate.why || (k === "approve_block" && gate.mine)}
              onClick={(e) => onReview(k, e.currentTarget)}>{label}</button>))}</div>
          {gate.why ? <p className="full small muted" id="al-rwhy">{gate.why}</p>
            : gate.mine ? <p className="full small muted" id="al-rwhy">You approved the block; a different analyst must give the second approval.</p> : null}
        </form>
        <div id="al-rmsg" role="status" aria-live="polite">
          {rmsg && (rmsg.ok ? <p className="msg ok">{rmsg.text}</p> : <p className="msg err" role="alert">{rmsg.text}</p>)}
          {stale && <button className="btn" type="button" id="al-reload" disabled={busy} onClick={onReload}>Reload this alert</button>}
          {rmsg?.warning && <p className="msg err" id="al-warn">{rmsg.warning}</p>}
        </div></section>
    </aside>
  );
}
