// Section H, the narrative assistant. The draft is a deterministic template over the stored case data
// (GET /api/v2/investigations/{id}/narrative, generated_by "template v1"): it is labelled as template-generated, never as AI.
// Each statement shows its type and links to the record it was read from. The analyst edits a text and accepts it as a case
// comment (POST .../actions, action "comment"), so the acceptance is in the ledger. "Ask Copilot" opens the copilot panel; it shows only when
// GET /api/v2/ai/status exists and says "AI not configured" when the server says so.
import {useEffect, useRef, useState, type FormEvent} from "react";
import {api, ApiError} from "../lib/api";
import {COMMENT_MAX, NOTICE, TEMPLATE_LABEL, TYPE_LABEL, acceptText, aiStatus, enc, ledgerKey, postAction, sourceLink, statementsOf, words, type AiStatus} from "../lib/cases";
import {toast} from "../lib/toast";
import {setOpen} from "../lib/copilot";
import {useRoute} from "../lib/router";
import AgentRun from "./AgentRun";
import {Empty, ErrorState, Loading} from "../components/States";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));

/** Scrolls to an element carrying data-focus and marks it for a moment. */
export function focusKey(key: string) {
  const el = document.querySelector(`[data-focus="${CSS.escape(key)}"]`);
  if (!el) return false;
  el.scrollIntoView({block: "center"});
  el.classList.add("hl");
  setTimeout(() => el.classList.remove("hl"), 2400);
  return true;
}

export const TypeBadge = ({t}: {t: string}) => <span className={`nb nb-${t}`} title={t}>{TYPE_LABEL[t] ?? words(t)}</span>;

export const Legend = () => <p className="nr-legend small">{Object.keys(TYPE_LABEL).map((t) => <span key={t}><TypeBadge t={t} /> </span>)}</p>;

function Sources({caseId, sources}: {caseId: string; sources?: any[]}) {
  return <span className="nr-src">{(sources || []).map((s, i) => {
    const {href, label, focus} = sourceLink(caseId, s);
    return href
      ? <a key={i} className="src-link" href={href} data-focus-to={focus || undefined} onClick={(e) => { if (focus && focusKey(focus)) e.preventDefault(); }}>{label}</a>
      : <span key={i} className="src-link">{label}</span>;
  })}</span>;
}

export function Body({n}: {n: Record<string, any>}) {
  return <>
    {(n.sections || []).map((sec: any) => { const st = statementsOf(n, sec.id); return (
      <div className="nr-sec" key={sec.id}><h3>{sec.title}</h3>
        {st.length ? <ul className="nr-list">{st.map((s: any) => (
          <li key={s.id} className={`nr-st nr-${s.type}`} data-st={s.id}><TypeBadge t={s.type} /> <span className="nr-text">{s.text}</span> <Sources caseId={n.case_id} sources={s.sources} /></li>))}</ul>
          : <p className="small muted">{sec.id === "analyst_conclusions" ? "No analyst conclusion recorded yet." : "Nothing in the stored data for this section."}</p>}</div>); })}
    <div className="nr-sec"><h3>Suggested additional checks</h3><p className="small muted">Chosen by which signals fired.</p>
      <ul className="nr-list">{(n.suggested_checks || []).map((c: any, i: number) => (
        <li key={i} className="nr-st"><span className="nb nb-check">Check</span> <span className="nr-text">{c.text}</span> <Sources caseId={n.case_id} sources={c.sources} /></li>))}</ul></div>
    <div className="nr-sec"><h3>Open questions</h3>
      {(n.open_questions || []).length ? <ul className="nr-list">{n.open_questions.map((q: any, i: number) => (
        <li key={i} className="nr-st"><span className="nb nb-question">Question</span> <span className="nr-text">{q.text}</span> <Sources caseId={n.case_id} sources={q.sources} /></li>))}</ul>
        : <p className="small muted">None.</p>}</div>
  </>;
}

/** The entry point to the copilot: hidden when the server has no /v2/ai/status, "AI not configured" when it says so. */
export function AskCopilot() {
  const [st, setSt] = useState<AiStatus | null>(null);
  useEffect(() => { let live = true; aiStatus().then((s) => live && setSt(s)); return () => { live = false; }; }, []);
  if (!st) return null;
  const off = st.configured !== true;
  return (
    <div className="row-btns" id="as-copilot">
      <button className="btn" type="button" id="as-copilot-open" aria-describedby="as-copilot-note" onClick={() => setOpen(true)}>Ask Copilot</button>
      <span className="small muted" id="as-copilot-note">{off ? "AI not configured" : "Ask about this case in the copilot panel."}</span>
    </div>
  );
}

export function NarrativePanel({caseId, onAccepted}: {caseId: string; onAccepted?: (inv: any) => void}) {
  const [n, setN] = useState<Record<string, any> | null>(null);
  const [state, setState] = useState<"idle" | "busy" | {error: string}>("idle");
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ok: boolean; text: string; key?: string} | null>(null);
  const [saving, setSaving] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { setN(null); setState("idle"); setMsg(null); }, [caseId]);

  const generate = async () => {
    setState("busy"); setMsg(null);
    try {
      const d = await api(`/v2/investigations/${enc(caseId)}/narrative`);
      if (!live.current) return;
      setN(d); setText(acceptText(d)); setState("idle");
    } catch (e) { if (live.current) setState({error: fail(e)}); }
  };
  const accept = async (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) { setMsg({ok: false, text: "Write the conclusion to accept first."}); return; }
    setSaving(true);
    try {
      const inv = await postAction(caseId, {action: "comment", text: t});
      const h = (inv.history || []).at(-1) || {};
      toast(`${caseId}: draft accepted into a comment (ledger #${h.ledger_seq})`);
      if (!live.current) return;
      setMsg({ok: true, key: ledgerKey(h.ledger_seq, h.ledger_hash), text: `Accepted by ${h.analyst} as a case comment: ledger entry #${h.ledger_seq} (hash ${String(h.ledger_hash).slice(0, 12)}…). `});
      onAccepted?.(inv);
    } catch (err) { if (live.current) setMsg({ok: false, text: `Not saved: ${fail(err)}`}); } finally { if (live.current) setSaving(false); }
  };

  return (
    <div className="nr" data-nr={caseId}>
      <div className="banner nr-banner" role="note"><b>{NOTICE}</b>{" "}
        <span className="pill plain p-info" id="nr-template">{TEMPLATE_LABEL}</span>{" "}
        <span className="small">Built from fixed templates over the stored case data (no language model, no AI). It never blocks or changes a decision.</span></div>
      <div className="row-btns"><button className="btn primary" type="button" data-nr-gen disabled={state === "busy"} onClick={generate}>{n ? "Regenerate draft" : "Generate draft"}</button></div>
      <div className="nr-out" aria-live="polite">
        {state === "busy" && <p className="muted small" role="status">Generating the draft from stored data…</p>}
        {typeof state === "object" && <p className="msg err" role="alert">{state.error}</p>}
        {n && <>
          <Legend />
          <Body n={n} />
          <p className="src">GET /api/v2/investigations/{caseId}/narrative · {n.generated_by} ({TEMPLATE_LABEL}) · requires_human_review: {String(n.requires_human_review)} ·
            digest <span className="mono">{String(n.digest).slice(0, 16)}…</span> · optional LLM rephrasing: {n.llm_rephrase?.enabled ? "enabled" : "not enabled"}.</p>
          <form className="nr-accept" onSubmit={accept}>
            <label className="field">Edit before accepting (saved as a case comment, at most {COMMENT_MAX} characters)
              <textarea name="text" rows={5} maxLength={COMMENT_MAX} required value={text} onChange={(e) => setText(e.target.value)} /></label>
            <div className="row-btns"><button className="btn primary" type="submit" data-nr-accept disabled={saving}>Accept into case comment</button>
              <span className="small muted">Recorded as an analyst action in the hash-chained ledger.</span></div>
            <div className="nr-msg" role="status" aria-live="polite">
              {msg && (msg.ok ? <p className="msg ok">{msg.text}<a href={`#/investigations/${enc(caseId)}?focus=${msg.key}`}>See it in the audit history</a>.</p>
                : <p className="msg err" role="alert">{msg.text}</p>)}</div>
          </form></>}
      </div>
    </div>
  );
}

type CaseRow = {case_id: string; title: string; status: string};

/** #/assistant[/case]: the narrative panel with a case picker; #/assistant?view=agent[&case=ID][&run=ID]: an agent investigation run. */
export default function Assistant() {
  return useRoute().query.get("view") === "agent" ? <AgentRun /> : <Narrative />;
}

function Narrative() {
  const route = useRoute();
  const [list, setList] = useState<CaseRow[] | null | {error: string}>(null);
  useEffect(() => {
    let live = true;
    api("/v2/investigations?limit=500").then((r) => live && setList(r.investigations || []), (e) => live && setList({error: fail(e)}));
    return () => { live = false; };
  }, []);
  if (list === null) return <Loading rows={4} />;
  if (!Array.isArray(list)) return <ErrorState what="The investigations could not be loaded." text={list.error} />;
  const id = route.params[0] || route.query.get("case") || list[0]?.case_id || "";
  return (
    <section className="card" aria-labelledby="as-h">
      <div className="card-h"><h2 id="as-h">Case narrative</h2>
        {id && <><a className="btn" href={`#/investigations/${enc(id)}`}>Open the case workspace</a> <a className="btn" href={`#/reports/${enc(id)}`}>Report</a></>}
        <a className="btn" id="as-agent" href={`#/assistant?view=agent${id ? `&case=${enc(id)}` : ""}`}>Agent investigation</a></div>
      <p className="small">A draft narrative of one investigation, generated from fixed templates (template v1), not by an AI model. Every statement is typed (fact, model output, rule finding,
        interpretation, analyst conclusion) and links to the stored record it was read from.</p>
      <AskCopilot />
      {list.length ? <label className="field">Investigation
        <select id="as-pick" value={id} onChange={(e) => { location.hash = "#/assistant/" + enc(e.target.value); }}>
          {list.map((c) => <option key={c.case_id} value={c.case_id}>{c.case_id} · {c.title} ({words(c.status)})</option>)}</select></label>
        : <Empty action={<a className="btn" href="#/alerts">Open alert management</a>}>No investigation yet. Open one from an alert first.</Empty>}
      {id && <NarrativePanel caseId={id} />}
    </section>
  );
}
