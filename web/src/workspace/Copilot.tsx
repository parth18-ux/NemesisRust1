// The copilot panel: a right-hand dock opened from "Ask Copilot" (top bar, section H) or Ctrl/Cmd+Shift+K. It sends the current page
// and selection as context, streams the answer (lib/copilot.ts), and shows each statement with its type and numbered citations that
// link to the cited alert, payment or ledger entry. Model text is rendered as React text only, never as HTML.
import {useEffect, useRef, useState, type FormEvent} from "react";
import {api} from "../lib/api";
import {useRoute} from "../lib/router";
import {useStore} from "../lib/store";
import {toast} from "../lib/toast";
import {ask, cancel, chat, citation, contextOf, NOT_CONFIGURED, numbered, reset, setOpen, TYPES, type Statement, type Turn} from "../lib/copilot";

export const SHORTCUT = "Ctrl+Shift+K";
export const toggle = () => setOpen(!chat.get().open);

function Cites({list, caseId, idPrefix}: {list: string[]; caseId: string; idPrefix: string}) {
  return <ol className="cp-cites" aria-label="Citations">{list.map((s, i) => {
    const c = citation(s, caseId);
    return <li key={s} id={`${idPrefix}-cite-${i + 1}`}>{c.href ? <a href={c.href} className="mono"><b>{i + 1}</b> {c.label}</a> : <span className="mono"><b>{i + 1}</b> {c.label}</span>}</li>;
  })}</ol>;
}

/** Typed statements with numbered citations that link to the cited alert, payment or ledger entry (shared with the agent run view). */
export function Statements({statements, caseId, idPrefix = "cp"}: {statements: Statement[]; caseId: string; idPrefix?: string}) {
  const n = numbered(statements);
  return <>
    {statements.length > 0 && <ul className="cp-statements">{statements.map((s) => (
      <li key={s.id} data-st={s.id}>
        <span className={`nb nb-${s.type}`}>{TYPES[s.type] ?? s.type.replace(/_/g, " ")}</span>
        <span className="cp-st-text">{s.text}{n.of(s).map((k) => <a key={k} className="cp-ref" href={`#${idPrefix}-cite-${k}`} aria-label={`citation ${k}`}
          onClick={(e) => { e.preventDefault(); document.getElementById(`${idPrefix}-cite-${k}`)?.scrollIntoView({block: "nearest"}); document.querySelector<HTMLElement>(`#${idPrefix}-cite-${k} a`)?.focus(); }}>{k}</a>)}</span>
      </li>))}</ul>}
    {n.list.length > 0 && <Cites list={n.list} caseId={caseId} idPrefix={idPrefix} />}
  </>;
}

export function TurnView({t, caseId}: {t: Turn; caseId: string}) {
  const looked = t.tools.filter((x) => x.name !== "answer");
  return (
    <div className="cp-turn" data-status={t.status}>
      <p className="cp-q">{t.question}</p>
      {looked.length > 0 && (
        <details className="cp-looked"><summary>What I looked at ({looked.length})</summary>
          <ul>{looked.map((x) => {
            const path = (x.args as {path?: unknown} | null)?.path;
            return <li key={x.id}><span className="mono">{typeof path === "string" ? path : x.name}</span>{" "}
              <span className={x.ok === false ? "cp-bad small" : "muted small"}>{x.summary ?? "reading…"}</span></li>;
          })}</ul></details>
      )}
      {t.text && <p className="cp-text">{t.text}</p>}
      <Statements statements={t.statements} caseId={caseId} />
      {t.status === "streaming" && <p className="small muted" role="status">Working…</p>}
      {t.status === "cancelled" && <p className="small muted" role="status">Stopped.</p>}
      {t.error && <p className={`msg ${t.status === "limited" ? "" : "err"} cp-err`} role="alert" data-kind={t.status}>{t.error}</p>}
      {t.status === "done" && !t.statements.length && !t.text && <p className="small muted">No cited answer came back. Try rephrasing.</p>}
      {t.status === "done" && (t.dropped ?? 0) > 0 && <p className="small muted">{t.dropped} statement{t.dropped === 1 ? "" : "s"} left out: not backed by a record the copilot read.</p>}
      {t.status === "done" && t.statements.length > 0 && (
        <div className="cp-foot"><button type="button" className="btn" onClick={() => { navigator.clipboard?.writeText(t.statements.map((s) => `[${TYPES[s.type] ?? s.type}] ${s.text}`).join("\n")).then(() => toast("Copied"), () => {}); }}>Copy</button>
          {t.usage && <span className="small muted mono">{t.usage.input_tokens + t.usage.output_tokens} tokens</span>}</div>)}
    </div>
  );
}

export function CopilotPanel() {
  const s = useStore(chat);
  const route = useRoute();
  const [text, setText] = useState("");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const last = s.turns.at(-1);
  const running = last?.status === "streaming";
  const meta = [...s.turns].reverse().find((t) => t.meta)?.meta;
  const ctx = contextOf(route);
  const where = ctx.selection ? `${ctx.selection.kind} ${ctx.selection.id}` : `page ${ctx.page}`;

  useEffect(() => { document.body.classList.toggle("copilot-docked", s.open); return () => document.body.classList.remove("copilot-docked"); }, [s.open]);
  useEffect(() => {
    if (!s.open) return;
    input.current?.focus();
    let live = true;
    api("/v2/ai/status").then((r) => live && setConfigured(r?.configured === true), () => live && setConfigured(null));
    return () => { live = false; };
  }, [s.open]);
  useEffect(() => { log.current?.scrollTo({top: log.current.scrollHeight}); }, [s.turns]);

  if (!s.open) return null;
  const send = (e?: FormEvent) => { e?.preventDefault(); if (!text.trim() || running) return; ask(text, ctx); setText(""); };
  return (
    <aside className="copilot" id="copilot" aria-label="Copilot"
      onKeyDown={(e) => { if (e.key === "Escape") { if (running) cancel(); else setOpen(false); } }}>
      <div className="cp-h">
        <h2>Copilot</h2><span className="small muted cp-where">grounded on {where}</span>
        <button type="button" className="btn" id="cp-new" onClick={() => reset()}>New</button>
        <button type="button" className="btn icon" id="cp-close" aria-label="Close the copilot" onClick={() => setOpen(false)}>×</button>
      </div>
      {configured === false && <p className="banner cp-off" id="cp-off" role="status">{NOT_CONFIGURED} Keys are set as server environment variables.</p>}
      <div className="cp-log" ref={log} aria-live="polite" aria-label="Conversation">
        {!s.turns.length && <p className="small muted">Ask about the alert, payment or case you are looking at. Every statement cites the records it was read from.</p>}
        {s.turns.map((t) => <TurnView key={t.id} t={t} caseId={ctx.selection?.kind === "case" ? ctx.selection.id : ""} />)}
      </div>
      <p className="small muted cp-note">Copilot explains and drafts. It cannot approve, block or release payments.</p>
      <form className="cp-form" onSubmit={send}>
        <label className="sr" htmlFor="cp-input">Ask the copilot</label>
        <textarea id="cp-input" ref={input} rows={2} maxLength={4000} value={text} placeholder={`Ask about this ${ctx.selection?.kind ?? "page"}…`}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <div className="cp-send">
          <span className="small muted mono" id="cp-model">{meta ? `${meta.provider} · ${meta.model}` : "provider and model show when an answer starts"}</span>
          {running ? <button type="button" className="btn" id="cp-stop" onClick={() => cancel()}>Stop</button>
            : <button type="submit" className="btn primary" id="cp-send" disabled={!text.trim()}>Send</button>}
        </div>
      </form>
    </aside>
  );
}

/** Mounted once in the workspace shell: the panel and the keyboard shortcut. */
export function CopilotHost() {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); toggle(); } };
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, []);
  return <CopilotPanel />;
}

export function AskCopilotButton() {
  const open = useStore(chat).open;
  return <button type="button" className="btn" id="ask-copilot" aria-expanded={open} aria-controls="copilot" aria-keyshortcuts="Control+Shift+K Meta+Shift+K"
    title={`Ask Copilot (${SHORTCUT})`} onClick={toggle}><span>Ask </span>Copilot</button>;
}
