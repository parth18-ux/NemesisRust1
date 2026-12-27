// Section H, "Agent investigation": start an AI-05 run from an objective, watch its plan and read-only tool calls, decide its checkpoints,
// read the cited summary. The agent only reads; approving a proposal gives the analyst the exact request, which they send themselves.
// Model text is rendered as React text only, never as HTML.
import {Fragment, useCallback, useEffect, useRef, useState, type FormEvent} from "react";
import {ApiError} from "../lib/api";
import {getStatus} from "../lib/aiAdmin";
import {citation} from "../lib/copilot";
import {enc} from "../lib/cases";
import {useRoute} from "../lib/router";
import {toast} from "../lib/toast";
import {
  MAX_BUSY, OBJECTIVE_MAX, READ_ONLY_NOTE, STATUS_LABEL, advanceRun, announce, backoffMs, canAdvance, canPause, controlRun, createRun, decide, getRun, isTerminal,
  markPerformed, modelRows, perform, performPath, runError, shouldAdvance, stopReason, timeline, type Checkpoint, type Item, type Run,
} from "../lib/runs";
import {Statements} from "./Copilot";

const STATE_LABEL = {done: "done", running: "running", pending: "pending", failed: "failed"} as const;

function Refs({refs, caseId}: {refs: string[]; caseId: string}) {
  if (!refs.length) return null;
  return <span className="ar-refs small">{refs.map((r) => {
    const c = citation(r, caseId);
    return c.href ? <a key={r} href={c.href} className="mono">{c.label}</a> : <span key={r} className="mono">{c.label}</span>;
  })}</span>;
}

function Step({it, caseId}: {it: Item; caseId: string}) {
  const st = it.step;
  return (
    <li className={`ar-step ar-${it.state}`} data-state={it.state}>
      <span className="ar-dot" aria-hidden="true" />
      <div className="ar-body">
        <div className="ar-line"><b>{it.intent}</b><span className="ar-state small mono">{STATE_LABEL[it.state]}</span></div>
        {it.call && <code className="ar-call">{it.call}</code>}
        {st && <p className="small muted">{st.ok ? "ok" : <span className="cp-bad">error: {st.error ?? "the call failed"}</span>} <Refs refs={st.refs} caseId={caseId} /></p>}
      </div>
    </li>
  );
}

type Sent = {ok: boolean; text: string};

function CheckpointCard({c, onDecide, busy, sent, onPerform}: {c: Checkpoint; onDecide: (c: Checkpoint, a: "approve" | "reject") => void; busy: boolean; sent?: Sent; onPerform: (c: Checkpoint) => void}) {
  const pending = c.status === "pending";
  const [confirm, setConfirm] = useState(false);
  const done = !!c.performed_at || !!sent?.ok;
  const body = JSON.stringify(c.request.body, null, 2);
  return (
    <li className={`ar-cp ${pending ? "ar-await" : ""}`} data-checkpoint={c.id} data-status={c.status}>
      <div className="ar-line"><b>{pending ? "Awaiting approval" : c.status === "approved" ? "Approved" : "Rejected"}</b><span className="small mono">{c.kind.replace(/_/g, " ")}</span></div>
      <p>{c.detail || "The agent gave no reason."}</p>
      <p className="small muted">Proposed request, not yet sent</p>
      <pre className="ar-req mono"><code>{`${c.request.method} ${c.request.path}\n${body}`}</code></pre>
      {pending && <div className="row-btns">
        <button type="button" className="btn primary" disabled={busy} aria-label={`Approve checkpoint ${c.id}`} onClick={() => onDecide(c, "approve")}>Approve</button>
        <button type="button" className="btn" disabled={busy} aria-label={`Reject checkpoint ${c.id}`} onClick={() => onDecide(c, "reject")}>Reject</button>
        <span className="small muted">Approving does not send it. You do that next.</span></div>}
      {c.status === "approved" && <div className="row-btns">
        {c.performed_at ? <span className="small" data-performed="true">Performed by {c.performed_by ?? "an analyst"} at {c.performed_at}</span>
          : !done && !confirm && <button type="button" className="btn primary" disabled={busy || !performPath(c.request)} aria-label={`Perform this action for checkpoint ${c.id}`} onClick={() => setConfirm(true)}>Perform this action</button>}
        {!done && confirm && <span role="group" aria-label={`Confirm checkpoint ${c.id}`}>
          <span className="small">Send {c.request.method} {c.request.path} now, with your own key? It cannot be undone.</span>{" "}
          <button type="button" className="btn primary" disabled={busy} aria-label={`Send the request for checkpoint ${c.id}`} onClick={() => { setConfirm(false); onPerform(c); }}>Send now</button>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirm(false)}>Back</button></span>}
        {!done && !confirm && <span className="small muted">Sent with your own key and a fresh nonce, so the route's own checks apply.</span>}</div>}
      {c.decided_by && <p className="small muted">Decided by {c.decided_by}.</p>}
      {sent && <p className={`msg ${sent.ok ? "ok" : "err"}`} role={sent.ok ? "status" : "alert"}>{sent.text}</p>}
    </li>
  );
}

export default function AgentRun() {
  const route = useRoute();
  const caseId = route.query.get("case") ?? "";
  const runId = route.query.get("run") ?? "";
  const [objective, setObjective] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [working, setWorking] = useState(false);   // an advance is in flight
  const [acting, setActing] = useState(false);     // any other call is in flight
  const [auto, setAuto] = useState(false);
  const [busyN, setBusyN] = useState(0);
  const [err, setErr] = useState<{kind: string; text: string} | null>(null);
  const [sent, setSent] = useState<Record<string, Sent>>({});
  const [route_, setRoute] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  useEffect(() => {
    getStatus().then((s) => { if (!live.current) return; setOff(!s.configured); const c = s.routes?.investigation; if (c?.length) setRoute(c.length > 1 ? `${c[0]} (then ${c.slice(1).join(", ")})` : c[0]); }, () => {});
  }, []);
  useEffect(() => {
    if (!runId || run?.run_id === runId) return;
    getRun(runId).then((r) => live.current && setRun(r), (e) => live.current && setErr(runError(e)));
  }, [runId, run?.run_id]);

  const fail = (e: unknown) => { const r = runError(e); setErr(r); if (r.kind === "not_configured") setOff(true); return r; };
  const reload = useCallback(async (id: string) => { try { const r = await getRun(id); if (live.current) setRun(r); } catch { /* keep what is shown */ } }, []);

  const advance = useCallback(async () => {
    if (!run) return;
    setWorking(true); setErr(null);
    try { const r = await advanceRun(run.run_id); if (live.current) { setRun(r); setBusyN(0); } }
    catch (e) {
      const r = fail(e);
      if (r.kind === "busy") setBusyN((n) => n + 1); else { setAuto(false); await reload(run.run_id); }
    } finally { if (live.current) setWorking(false); }
  }, [run, reload]);

  // auto-advance: the next advance follows the last one until the run pauses, needs a decision, ends or stays busy (backing off)
  useEffect(() => {
    if (!auto || !run || working || acting || !shouldAdvance(run.status, busyN)) return;
    const t = setTimeout(advance, busyN ? backoffMs(busyN) : 0);
    return () => clearTimeout(t);
  }, [auto, run, working, acting, busyN, advance]);

  const act = async (fn: () => Promise<unknown>) => {
    setActing(true); setErr(null); setBusyN(0);
    try { await fn(); } catch (e) { fail(e); } finally { if (live.current) setActing(false); }
  };
  const start = (e: FormEvent) => {
    e.preventDefault();
    act(async () => {
      const r = await createRun(objective.trim(), caseId || undefined);
      setRun(r); setSent({}); setAuto(r.status === "planned");
      location.hash = `#/assistant?view=agent${caseId ? `&case=${enc(caseId)}` : ""}&run=${enc(r.run_id)}`;
    });
  };
  const control = (a: "pause" | "resume" | "cancel") => run && act(async () => { setAuto(a === "resume"); setRun(await controlRun(run.run_id, a)); });
  const decideCp = (c: Checkpoint, a: "approve" | "reject") => run && act(async () => {
    await decide(run.run_id, c.id, a);
    await reload(run.run_id);
    toast(a === "approve" ? "Approved: the request has not been sent" : "Rejected");
  });
  const performCp = (c: Checkpoint) => act(async () => {
    if (!run || sent[c.id]?.ok || c.performed_at) return;   // never send twice
    const why = (e: unknown) => e instanceof ApiError ? e.explain : String((e as Error).message);
    try { await perform(c.request); }
    catch (e) { setSent((s) => ({...s, [c.id]: {ok: false, text: why(e)}})); return; }
    let text = "Done: the request was accepted and is recorded in the ledger under your name.";
    try { await markPerformed(run.run_id, c.id); await reload(run.run_id); }
    catch (e) { text = `Sent, but the run was not told: ${why(e)}. Do not send it again.`; }
    setSent((s) => ({...s, [c.id]: {ok: true, text}}));
  });

  const items = run ? timeline(run, working) : [];
  const models = run ? modelRows(run) : [];
  const stop = run && auto ? stopReason(run.status, busyN) : null;
  const cid = run?.case_id ?? caseId;
  const tokens = run ? run.usage.input_tokens + run.usage.output_tokens : 0;
  const idle = working || acting;
  return (
    <section className="ar" aria-labelledby="ar-h">
      <div className="card-h"><h2 id="ar-h">Agent investigation</h2>
        <a className="btn" href={cid ? `#/assistant/${enc(cid)}` : "#/assistant"}>Case narrative</a></div>
      <p className="banner ar-note" id="ar-note" role="note">{READ_ONLY_NOTE}</p>
      {off && <p className="banner" id="ar-off" role="status">AI is not configured on this server. An administrator must add provider keys; runs cannot start until then.</p>}
      {err && <p className="msg err" id="ar-err" role="alert" data-kind={err.kind}>{err.text}</p>}
      {!run && (
        <form className="ar-form" onSubmit={start}>
          <label className="field" htmlFor="ar-objective">What should the agent look into?{cid && <> <span className="small muted">for case {cid}</span></>}</label>
          <textarea id="ar-objective" rows={3} maxLength={OBJECTIVE_MAX} value={objective} onChange={(e) => setObjective(e.target.value)}
            placeholder="e.g. Decide whether this alert is authorised push-payment fraud and prepare a case with cited evidence." />
          <div className="row-btns"><button type="submit" className="btn primary" id="ar-start" disabled={!objective.trim() || acting}>Start the run</button>
            <span className="small muted">{objective.length} of {OBJECTIVE_MAX} characters</span></div>
        </form>
      )}
      {run && (<>
        <div className="ar-head">
          <p className="ar-objective"><span className="eyebrow">Objective</span> {run.objective}</p>
          <div className="ar-status"><span className={`pill ar-pill-${run.status}`} id="ar-status" data-status={run.status}>{STATUS_LABEL[run.status] ?? run.status}</span>
            {run.case_id && <a className="small mono" href={`#/investigations/${enc(run.case_id)}`}>case {run.case_id}</a>}</div>
        </div>
        <div className="row-btns ar-controls" role="group" aria-label="Run controls">
          <button type="button" className="btn primary" id="ar-advance" disabled={idle || !canAdvance(run.status)} onClick={advance}>Advance</button>
          <label className="ar-auto"><input type="checkbox" id="ar-auto" checked={auto} onChange={(e) => { setAuto(e.target.checked); setBusyN(0); }} /> Auto-advance while this page is open</label>
          <button type="button" className="btn" id="ar-pause" disabled={idle || !canPause(run.status)} onClick={() => control("pause")}>Pause</button>
          <button type="button" className="btn" id="ar-resume" disabled={idle || run.status !== "paused"} onClick={() => control("resume")}>Resume</button>
          <button type="button" className="btn" id="ar-cancel" disabled={idle || isTerminal(run.status)} onClick={() => control("cancel")}>Cancel run</button>
          <button type="button" className="btn" id="ar-new" onClick={() => { setRun(null); setAuto(false); setErr(null); location.hash = `#/assistant?view=agent${caseId ? `&case=${enc(caseId)}` : ""}`; }}>New run</button>
        </div>
        <p className="small muted" id="ar-live" role="status" aria-live="polite" aria-atomic="true">{working ? "Working on the next steps…" : busyN ? `Another call is working on this run; trying again in ${Math.round(backoffMs(busyN) / 1000)} s (${busyN} of ${MAX_BUSY}).` : (stop ?? announce(run))}</p>
        {run.error && <p className="msg err" role="alert">The run failed: {run.error}</p>}
        <div className="ar-grid">
          <div className="ar-main">
            <h3>Plan and tool calls</h3>
            {items.length ? <ol className="ar-steps" aria-label="Plan and tool calls">{items.map((it) => <Step key={it.key} it={it} caseId={cid ?? ""} />)}</ol> : <p className="small muted">No plan.</p>}
            {run.checkpoints.length > 0 && <>
              <h3>Checkpoints</h3>
              <ul className="ar-cps" aria-label="Checkpoints">{run.checkpoints.map((c) => <CheckpointCard key={c.id} c={c} busy={idle} sent={sent[c.id]} onDecide={decideCp} onPerform={performCp} />)}</ul></>}
            <h3>Summary</h3>
            {run.summary.statements.length ? <Statements statements={run.summary.statements} caseId={cid ?? ""} idPrefix="ar" />
              : <p className="small muted">{run.status === "completed" ? "The agent finished without a cited statement." : "The summary appears when the agent finishes."}</p>}
          </div>
          <aside className="ar-side" aria-label="Run details">
            <h3>Run details</h3>
            <dl className="kv ar-kv">
              {models.length
                ? <><dt>Model used</dt><dd className="mono small" id="ar-model"><ul className="ar-models">{models.map((m) => <li key={m.label}>{m.label}: {m.text}</li>)}</ul></dd></>
                : <><dt>Configured route</dt><dd className="mono small" id="ar-model">{route_ ?? "not shown by the server"}</dd></>}
              <dt>Model calls</dt><dd>{run.usage.model_calls} of {run.limits.max_steps}</dd>
              <dt>Tool calls</dt><dd>{run.usage.tool_calls} of {run.limits.max_tool_calls}</dd>
              <dt>Tokens in / out</dt><dd className="num">{run.usage.input_tokens} / {run.usage.output_tokens}</dd>
              <dt>Token budget</dt><dd className="num"><progress max={run.limits.run_tokens} value={tokens} aria-label="Tokens used of the run budget" /> {tokens} of {run.limits.run_tokens}</dd>
              <dt>Per advance</dt><dd>{run.limits.steps_per_advance} calls or {run.limits.advance_seconds} s</dd>
              <dt>Created by</dt><dd>{run.created_by}</dd>
              {Object.entries(run.provenance).map(([k, v]) => <Fragment key={k}><dt>Ledger, {k}</dt><dd className="mono small">#{v.ledger_seq}</dd></Fragment>)}
            </dl>
          </aside>
        </div>
      </>)}
    </section>
  );
}
