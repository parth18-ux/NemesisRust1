// Section H, the narrative assistant. The draft is a deterministic template over the stored case data
// (GET /api/v2/investigations/{id}/narrative, generated_by "template v1"): it is labelled as template-generated, never as AI.
// Each statement shows its type and links to the record it was read from. The analyst edits a text and accepts it as a case
// comment (POST .../actions, action "comment"), so the acceptance is in the ledger. "Ask Copilot" opens the copilot panel; it shows only when
// GET /api/v2/ai/status exists and says "AI not configured" when the server says so.
import {useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode} from "react";
import {api, ApiError} from "../lib/api";
import {COMMENT_MAX, NOTICE, TEMPLATE_LABEL, TYPE_LABEL, acceptText, aiStatus, enc, focusSelector, ledgerKey, postAction, sourceLink, statementsOf, words, type AiStatus} from "../lib/cases";
import {toast} from "../lib/toast";
import {setOpen} from "../lib/copilot";
import {useRoute} from "../lib/router";
import AgentRun from "./AgentRun";
import {EmptyArt} from "../components/Ring";
import {ErrorState, Loading} from "../components/States";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));

/** Scrolls to an element carrying data-focus and marks it for a moment. */
export function focusKey(key: string) {
  const el = document.querySelector(focusSelector(key));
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

/** One statement: the text reads as prose; what kind of statement it is, and the record it comes from, stand in the margin. */
const Line = ({kind, badge, text, sources, caseId, id}: {kind: string; badge: ReactNode; text: string; sources?: any[]; caseId: string; id?: string}) => (
  <li className={`nr-st nr-${kind}`} data-st={id}><p className="nr-text">{text}</p> <div className="nr-m">{badge} <Sources caseId={caseId} sources={sources} /></div></li>);

export function Body({n}: {n: Record<string, any>}) {
  return <div className="nr-page">
    {(n.sections || []).map((sec: any) => { const st = statementsOf(n, sec.id); return (
      <div className="nr-sec" key={sec.id}><h3>{sec.title}</h3>
        {st.length ? <ul className="nr-list">{st.map((s: any) => <Line key={s.id} id={s.id} kind={s.type} badge={<TypeBadge t={s.type} />} text={s.text} sources={s.sources} caseId={n.case_id} />)}</ul>
          : <p className="small muted">{sec.id === "analyst_conclusions" ? "No analyst conclusion recorded yet." : "Nothing in the stored data for this section."}</p>}</div>); })}
    <div className="nr-sec"><h3>Suggested additional checks</h3>
      <ul className="nr-list">{(n.suggested_checks || []).map((c: any, i: number) => <Line key={i} kind="check" badge={<span className="nb nb-check">Check</span>} text={c.text} sources={c.sources} caseId={n.case_id} />)}</ul></div>
    <div className="nr-sec"><h3>Open questions</h3>
      {(n.open_questions || []).length ? <ul className="nr-list">{n.open_questions.map((q: any, i: number) => <Line key={i} kind="question" badge={<span className="nb nb-question">Question</span>} text={q.text} sources={q.sources} caseId={n.case_id} />)}</ul>
        : <p className="small muted">None.</p>}</div>
  </div>;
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

/** `auto`: the draft is asked for at once (the assistant page); on the case page it waits for the button. */
export function NarrativePanel({caseId, onAccepted, auto}: {caseId: string; onAccepted?: (inv: any) => void; auto?: boolean}) {
  const [n, setN] = useState<Record<string, any> | null>(null);
  const [state, setState] = useState<"idle" | "busy" | {error: string}>("idle");
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ok: boolean; text: string; key?: string} | null>(null);
  const [saving, setSaving] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const asked = useRef(0);

  const generate = useCallback(async () => {
    const k = ++asked.current, last = () => live.current && k === asked.current; // an answer for another case, or an older one, changes nothing
    setState("busy"); setMsg(null);
    try {
      const d = await api(`/v2/investigations/${enc(caseId)}/narrative`);
      if (!last()) return;
      setN(d); setText(acceptText(d)); setState("idle");
    } catch (e) { if (last()) setState({error: fail(e)}); }
  }, [caseId]);
  useEffect(() => { asked.current++; setN(null); setState("idle"); setMsg(null); if (auto) generate(); }, [auto, generate]);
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
      <div className="nr-out">
        <p className={state === "busy" ? "muted small" : "sr"} role="status">{state === "busy" ? "Generating the draft from stored data…" : n && state === "idle" ? "Draft ready." : ""}</p>
        {typeof state === "object" && <p className="msg err" role="alert">{state.error}</p>}
        {n && <>
          <Legend />
          <Body n={n} />
          <p className="src cap">Source: GET /api/v2/investigations/{caseId}/narrative · {n.generated_by} ({TEMPLATE_LABEL}) · requires_human_review: {String(n.requires_human_review)} ·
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
  const agent = <a className="btn" id="as-agent" href={`#/assistant?view=agent${id ? `&case=${enc(id)}` : ""}`}>Agent investigation</a>;
  if (!list.length) return (
    <section className="quiet as-none" aria-labelledby="as-h"><EmptyArt /><h2 className="verdict" id="as-h">No case to write about yet</h2>
      <p>Open an investigation from an alert. Its draft narrative then appears here, with every statement linked to its record.</p>
      <div className="row-btns"><a className="btn primary" href="#/alerts">Open alert management</a>{agent}</div><AskCopilot /></section>);
  const c = list.find((x) => x.case_id === id);
  return (
    <div className="as-desk">
      <aside className="as-side" aria-label="Case and tools">
        <label className="field">Investigation
          <select id="as-pick" value={id} onChange={(e) => { location.hash = "#/assistant/" + enc(e.target.value); }}>
            {!c && <option value={id}>{id}</option>}{list.map((x) => <option key={x.case_id} value={x.case_id}>{x.case_id} · {x.title} ({words(x.status)})</option>)}</select></label>
        <div className="row-btns"><a className="btn" href={`#/investigations/${enc(id)}`}>Open the case workspace</a><a className="btn" href={`#/reports/${enc(id)}`}>Report</a>{agent}</div>
        <AskCopilot />
      </aside>
      <section className="as-doc" aria-labelledby="as-h">
        <p className="rp-kicker">Case narrative · <span className="mono">{id}</span></p>
        <h2 id="as-h">{c?.title ?? id}</h2>
        <NarrativePanel caseId={id} auto />
      </section>
    </div>
  );
}
