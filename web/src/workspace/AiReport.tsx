// AI report drafts: the card on the case page (the case's reports and "Draft with AI") and one report at #/reports/{case}?ai={id}: its
// sourced statements, edits while it is a draft, the approval by a second person, provenance, download and print.
// Model and server text is only ever shown as React text.
import {Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode} from "react";
import {getKey} from "../lib/api";
import {saveBlob} from "../lib/alerts";
import {getStatus} from "../lib/aiAdmin";
import {enc, shortTime, type Me} from "../lib/cases";
import {TYPES, citation} from "../lib/copilot";
import {useMe} from "../lib/session";
import {useLive} from "../lib/store";
import {toast} from "../lib/toast";
import {AI_OFF, KINDS, REVIEWED, STATUS, TEXT_MAX, aiReportError, bytes, canWrite, decide, draftReport, editsOf, exportReport, gate, getReport, kindOf, listReports, reportHref,
  requestApproval, saveEdits, uploadGroups, type Provenance, type Report, type ReportList, type Statement} from "../lib/aiReports";
import {ErrorState, Loading} from "../components/States";

const NO_KEY = "Choose an analyst or supervisor key at the top of the page to see AI reports.";
const NO_ROLE = "AI reports are for analysts and supervisors. This key can only read other records.";

const Status = ({s}: {s: string}) => <span className={`pill ${STATUS[s]?.[1] ?? ""}`} data-ai-status={s}>{STATUS[s]?.[0] ?? s}</span>;

// ---------------------------------------------------------------- the card on the case page

/** `me` undefined: who the key belongs to is still being asked, so nothing is requested yet (a viewer's request would only be refused). */
export function AiReports({caseId, me}: {caseId: string; me: Me | undefined}) {
  const live = useLive();
  const [list, setList] = useState<ReportList | null>(null);
  const [listErr, setListErr] = useState("");
  const [off, setOff] = useState(false);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [made, setMade] = useState<Report | null>(null);
  const asked = useRef(0);
  const may = !!getKey() && me !== undefined && (!me || canWrite(me.role));

  const load = useCallback(async () => {
    const n = ++asked.current;
    const latest = () => live.current && n === asked.current; // a slower, older answer changes nothing
    try { const l = await listReports(caseId); if (latest()) { setList(l); setListErr(""); } } catch (e) { if (latest()) setListErr(aiReportError(e).text); }
  }, [caseId, live]);
  useEffect(() => {
    if (!may) return;
    load();
    getStatus().then((s) => { if (!live.current) return; const c = s.routes?.reasoning ?? []; setOff(!s.configured || !c.length); setTo(c.join(", then ")); }, () => {}); // not known: the server decides
  }, [may, load, live]);

  const draft = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const kind = String(new FormData(e.currentTarget).get("kind"));
    setBusy(true); setErr(""); setMade(null);
    try {
      const r = await draftReport(caseId, kind);
      if (!live.current) return;
      toast("Report drafted"); setMade(r); // a link, not a jump: a comment may be half written on this page
      await load();
    } catch (x) {
      if (!live.current) return;
      const f = aiReportError(x);
      if (f.kind === "off") setOff(true); else setErr(f.text + (f.unsure ? " If the draft was stored, it is in the list below; if not, look again in a few minutes." : ""));
      await load();
    } finally { if (live.current) setBusy(false); }
  };

  const waiting = list?.reports.filter((r) => r.status === "pending_approval").length ?? 0;
  return (
    <section className="card air" id="air" aria-labelledby="air-h"><div className="card-h"><h2 id="air-h">AI report drafts</h2>
      {waiting > 0 && <span className="pill p-warn" id="air-waiting">{waiting} waiting for approval</span>}</div>
      {!getKey() ? <p className="small muted" id="air-role">{NO_KEY}</p> : me === undefined ? <Loading rows={2} /> : !may ? <p className="small muted" id="air-role">{NO_ROLE}</p> : <>
        <div className="air-new">
          <form className="act" id="air-form" onSubmit={draft}>
            <label className="field">Kind of report<select name="kind" disabled={busy || off}>{KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select></label>
            <button className="btn primary" type="submit" disabled={busy || off}>{busy ? "Drafting…" : "Draft with AI"}</button></form>
          <div className="small" id="air-sent"><p><b>What is sent{to && <> to <span className="mono">{to}</span></>}:</b> the AI reads this case with its title, summary and comments, its alerts and its payments. It can also read
            other cases with their comments, other alerts and payments, the account network, the dashboard, the model card and the audit ledger.</p>
            {list && <p>{list.ai_uploads ? "It can also read the details and saved AI extractions of evidence files, also those of other cases. The files themselves are not sent."
              : "Evidence files and their extractions are not sent. File text that someone pasted into the title, summary or comments is sent with them."}</p>}
            <p>The server replaces the account numbers, UPI IDs and names that it recognises with placeholders, unless it is set to let the AI provider see them. A name typed in free text can still be sent.</p>
            <p className="muted">Every report starts as a draft. Another analyst or a supervisor must approve it. Approval does not file it anywhere.</p></div>
        </div>
        {off && <p className="banner" id="air-off" role="status">{AI_OFF}</p>}
        <div id="air-msg" role="status" aria-live="polite">{busy && <p className="banner">The AI is reading the case and writing the draft. This can take a few minutes. Keep this page open.</p>}
          {made && <p className="msg ok">The draft is ready. <a id="air-made" href={reportHref(caseId, made.report_id)}>Open the new report: {kindOf(made.kind)}</a></p>}
          {err && <p className="msg err" role="alert">{err}</p>}</div>
        {listErr ? <ErrorState what="The reports of this case could not be listed." text={listErr} onRetry={load} />
          : !list ? <Loading label="Loading reports…" rows={2} />
            : !list.reports.length ? <p className="small muted" id="air-none">No AI report for this case yet.</p>
              : <ul className="ev-list" aria-label="AI reports of this case">{list.reports.map((r) => (
                <li key={r.report_id} className="ev-row air-row" data-ai-report={r.report_id}>
                  <div><a href={reportHref(caseId, r.report_id)}>{kindOf(r.kind)}</a> <Status s={r.status} /></div>
                  <p className="small muted">Drafted by {r.created_by} · {shortTime(r.created_at)}{r.approved_by && <> · approved by {r.approved_by}</>}</p></li>))}</ul>}
        {list?.more && <p className="small muted">Only the newest {list.reports.length} reports are shown.</p>}</>}
    </section>
  );
}

// ---------------------------------------------------------------- one report

/** Sources as links; two that name the same record are shown once. */
function Sources({list, caseId}: {list: string[]; caseId: string}) {
  const c = [...new Map(list.map((s) => citation(s, caseId)).map((x) => [`${x.label} ${x.href}`, x])).values()];
  return <p className="ar-refs small"><span className="muted">Sources:</span>{c.map((x) => x.href ? <a key={x.label} className="mono" href={x.href}>{x.label}</a> : <span key={x.label} className="mono">{x.label}</span>)}</p>;
}

type EditProps = {text: string | undefined; locked: boolean; onOpen: () => void; onText: (t: string) => void; onDrop: () => void};
function StatementRow({s, caseId, canEdit, e}: {s: Statement; caseId: string; canEdit: boolean; e: EditProps}) {
  const box = useRef<HTMLTextAreaElement>(null), btn = useRef<HTMLButtonElement>(null), was = useRef(false);
  const open = e.text !== undefined, n = bytes(e.text ?? ""), bad = open && (n === 0 || n > TEXT_MAX);
  useEffect(() => { if (open && !was.current) box.current?.focus(); was.current = open; }, [open]);
  return (
    <li data-st={s.id}>
      <span className={`nb nb-${s.type === "fact" ? "observed_fact" : s.type}`}>{s.type === "fact" ? "Fact" : TYPES[s.type] ?? s.type.replace(/_/g, " ")}</span>
      <div className="air-st"><p className="cp-st-text">{s.text}</p>
        <Sources list={s.sources} caseId={caseId} />
        {s.edited_by_human && <p className="small air-edited"><b>Edited by a person:</b> {s.edits.map((x) => `${x.by}, ${shortTime(x.at)}`).join("; ")}</p>}
        {open ? <div className="no-print air-edit">
          <label className="field" htmlFor={`air-${s.id}`}>New text of statement {s.id}</label>
          <textarea id={`air-${s.id}`} ref={box} rows={4} value={e.text} readOnly={e.locked} aria-invalid={bad} aria-describedby={`air-${s.id}-n`} onChange={(x) => e.onText(x.target.value)} />
          <div className="row-btns"><button className="btn" type="button" aria-label={`Discard the new text of statement ${s.id}`} onClick={() => { e.onDrop(); setTimeout(() => btn.current?.focus()); }}>Discard</button>
            <span className={`small ${bad ? "cp-bad" : "muted"}`} id={`air-${s.id}-n`}>{n === 0 ? "The text cannot be empty." : `${n} of ${TEXT_MAX} bytes${n > TEXT_MAX ? ": too long, shorten it" : ""}. A letter with an accent or in another script takes 2 to 4.`}</span></div></div>
          : canEdit && <button className="btn no-print" type="button" ref={btn} data-ai-edit aria-label={`Edit statement ${s.id}`} disabled={e.locked} onClick={e.onOpen}>Edit</button>}</div>
    </li>
  );
}

const Files = ({title, list}: {title: string; list: string[]}) => <><p className="small"><b>{title}</b></p><ul className="rp-list">{list.map((x) => <li key={x} className="mono small hash">{x}</li>)}</ul></>;

/** The files the AI read, and the case's files that it did not: a file that is only linked is never shown as a source. */
export function Uploads({p}: {p: Provenance}) {
  const {read, unread} = uploadGroups(p);
  return (
    <div id="air-files"><h4>Evidence files</h4>
      {!read ? <p className="small">Whether the AI read a file was not recorded for this report.</p> : !read.length ? <p className="small"><b>The AI read no evidence file for this report.</b></p>
        : <Files title="Read by the AI (its details and its saved extraction, if it had one; not the file itself)" list={read.map((x) => x.sha + (x.other ? " (not linked to this case)" : ""))} />}
      {unread.length > 0 ? <Files title={read ? "Linked to the case, not read by the AI" : "Linked to the case"} list={unread} /> : !read?.length && <p className="small muted">No file was linked to the case when this report was drafted.</p>}</div>
  );
}

/** What the AI opened (the GET paths) apart from the ids that were only named in those answers. */
export function SourcesRead({list}: {list: string[]}) {
  const get = list.filter((x) => x.startsWith("GET ")), ids = list.filter((x) => !x.startsWith("GET "));
  const ul = (l: string[]) => l.length ? <ul className="rp-list air-refs">{l.map((x) => <li key={x} className="mono small hash">{x}</li>)}</ul> : <p className="small muted">None recorded.</p>;
  return (
    <div id="air-read"><h4>Records the AI opened</h4>{ul(get)}
      <h4>Ids that appeared in them</h4><p className="small muted">An id in this list does not mean that the AI opened that record or file.</p>{ul(ids)}
      <p className="small muted">Entries whose name holds an account or other identifier are left out of both lists.</p></div>
  );
}

function ProvenanceBlock({r}: {r: Report}) {
  const p = r.provenance, led = (n: number) => <a key={n} className="mono" href={`#/investigations/${enc(r.case_id)}?focus=ledger-${n}`}>#{n}</a>;
  const many = (x: ReactNode[]) => (x.length ? <span className="ar-refs">{x}</span> : "none");
  const rows: [string, ReactNode][] = [
    ["Model", <span className="mono">{p.provider ?? "?"} {p.model ?? "?"}{p.model_version && p.model_version !== p.model ? ` (${p.model_version})` : ""}</span>],
    ["Fallback", p.fallback_from ? <>used because <span className="mono">{p.fallback_from}</span> did not answer</> : "not used"],
    ["Generated", shortTime(p.generated_at)], ["AI settings", `revision ${p.config_rev ?? "?"}`],
    ["Tokens", p.usage ? `${p.usage.input_tokens} in, ${p.usage.output_tokens} out, ${p.usage.reads} reads` : "not recorded"], ["Ruleset", p.ruleset ?? "not recorded"],
    ["AI output", p.ai_output ? <>ledger <span className="mono">#{p.ai_output.ledger_seq}</span> <span className="mono small hash">{p.ai_output.output_sha256}</span></> : "not recorded"],
    ["Ledger, report", many((r.ledger ?? []).map((l) => led(l.seq)))], ["Ledger, case", many((p.case_ledger_seqs ?? []).map(led))]];
  return (
    <details className="rp-s air-prov" id="air-prov"><summary><h3>Provenance: where this report comes from</h3></summary>
      <dl className="kv">{rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>
      <Uploads p={p} />
      <SourcesRead list={p.sources_read ?? []} />
      <h4>Evidence packs of the case's alerts (SHA-256)</h4>
      {p.evidence_packs?.length ? <ul className="rp-list">{p.evidence_packs.map((x) => <li key={x.alert_id} className="small"><a className="mono" href={`#/alerts/${enc(x.alert_id)}`}>{x.alert_id}</a> <span className="mono hash">{x.pack_hash ?? "no pack"}</span></li>)}</ul> : <p className="small muted">None.</p>}
      <h4>Fraud model files in use (SHA-256)</h4>
      <ul className="rp-list">{Object.entries(p.models_sha256 ?? {}).map(([k, v]) => <li key={k} className="small"><span className="mono">{k}</span> <span className="mono hash">{String(v)}</span></li>)}</ul>
    </details>
  );
}

export function AiReport({caseId, id}: {caseId: string; id: string}) {
  const live = useLive(), me = useMe();
  const [r, setR] = useState<Report | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ok: boolean; text: string} | null>(null);
  const [confirm, setConfirm] = useState(false);
  const asked = useRef(0), box = useRef<HTMLDivElement>(null), msg = useRef<HTMLDivElement>(null), approve = useRef<HTMLButtonElement>(null);
  const may = !!getKey() && me !== undefined && (!me || canWrite(me.role));
  useEffect(() => { if (confirm) box.current?.focus(); }, [confirm]);
  const dirty = !!r && editsOf(r, drafts).edits.length > 0;
  useEffect(() => { // unsaved text: ask before the page is closed or a link leaves it (not caught: another key at the top of the page)
    if (!dirty) return;
    const close = (e: BeforeUnloadEvent) => e.preventDefault();
    const leave = (e: MouseEvent) => {
      if ((e.target as Element).closest?.('a[href^="#/"]') && !e.ctrlKey && !e.metaKey && !e.shiftKey && !window.confirm("Your new text is not saved. Leave this page and lose it?")) e.preventDefault();
    };
    addEventListener("beforeunload", close); document.addEventListener("click", leave, true);
    return () => { removeEventListener("beforeunload", close); document.removeEventListener("click", leave, true); };
  }, [dirty]);

  const show = (x: Report) => { setR(x); setLoadErr(""); };
  /** The stored report; when it cannot be read, what is shown stays. */
  const load = useCallback(async (first: boolean) => {
    const n = ++asked.current;
    try { const x = await getReport(id); if (live.current && n === asked.current) show(x); return true; }
    catch (e) { if (first && live.current && n === asked.current) setLoadErr(aiReportError(e).text); return false; }
  }, [id, live]);
  useEffect(() => { if (may) load(true); }, [may, load]);

  const run = async (what: string, fn: () => Promise<Report>, done: string) => {
    setBusy(what); setNote(null); setConfirm(false);
    asked.current++; // an older read must not replace this answer
    try {
      const x = await fn();
      if (!live.current) return;
      show(x); setNote({ok: true, text: done});
    } catch (e) {
      const f = aiReportError(e), fresh = await load(false); // refused or unanswered: show the report as it is stored now
      if (live.current) setNote({ok: false, text: f.text + (f.kind === "gone" || fresh ? "" : " The report could not be read again: reload the page.")});
    } finally { if (live.current) { setBusy(""); setTimeout(() => msg.current?.focus()); } }
  };
  const download = async (format: "json" | "md") => {
    setBusy("Downloading…"); setNote(null);
    try { const b = await exportReport(id, format); if (live.current) saveBlob(`ai-report-${id}.${format}`, b); }
    catch (e) { if (live.current) setNote({ok: false, text: aiReportError(e).text}); } finally { if (live.current) setBusy(""); }
  };

  const back = <a href={`#/investigations/${enc(caseId)}`}>Case {caseId}</a>;
  if (!getKey() || (me !== undefined && !may)) return <div className="banner" id="air-role">{getKey() ? NO_ROLE : NO_KEY} {back}</div>;
  if (loadErr) return <ErrorState id="air-err" what="The AI report could not be loaded." text={loadErr}>{back}</ErrorState>;
  if (!r) return <Loading label="Loading the AI report…" rows={6} />;
  if (r.case_id !== caseId) return <div className="banner err" role="alert" id="air-err">This report belongs to case {r.case_id}, not to case {caseId}. <a href={reportHref(r.case_id, r.report_id)}>Open it under its own case</a></div>;

  const g = gate(r, me ?? null), open = Object.keys(drafts).length, {edits, error} = editsOf(r, drafts), draft = r.status === "draft";
  const drop = (sid: string) => setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== sid)));
  const save = () => run("Saving…", async () => { const x = await saveEdits(r, edits); if (live.current) setDrafts({}); return x; }, `${edits.length} ${edits.length === 1 ? "statement" : "statements"} saved.`);
  return (
    <article className="rp" id="air-report" aria-labelledby="air-title">
      <div className="rp-bar no-print"><a href={`#/investigations/${enc(caseId)}`}>&larr; Case workspace</a><span className="sp" />
        <button className="btn" type="button" id="air-json" disabled={!!busy} onClick={() => download("json")}>Download JSON</button>
        <button className="btn" type="button" id="air-md" disabled={!!busy} onClick={() => download("md")}>Download Markdown</button>
        <button className="btn" type="button" id="air-print" onClick={() => window.print()}>Print or save as PDF</button></div>
      {r.banner && <p className="banner demo air-banner" id="air-banner" role="note"><b>{r.banner}</b><span>Written by an AI model. Check every statement against its sources before you rely on it.</span></p>}
      <header className="rp-head">
        <div><p className="rp-kicker">RuseTect AI report · <span className="mono">{r.case_id}</span></p>
          <h2 id="air-title">{kindOf(r.kind)}</h2></div>
        <div className={`rp-seal ${r.status === "approved" ? "ok" : "warn"}`}><p className="verdict">{r.status === "approved" ? "Approved" : "Not approved yet"}</p>
        <p><Status s={r.status} /></p>
        <dl className="kv air-dl"><dt>Drafted by</dt><dd>{r.created_by} with AI · {shortTime(r.created_at)}</dd><dt>Last changed</dt><dd>{shortTime(r.updated_at)}</dd>
          {r.editors.length > 0 && <><dt>Edited by</dt><dd>{r.editors.join(", ")}</dd></>}
          <dt>Approved by</dt><dd>{r.approved_by ? <>{r.approved_by} · {shortTime(r.approved_at)} (nothing was filed or sent)</> : "nobody yet"}</dd></dl></div>
      </header>

      <section className="rp-s no-print air-act" aria-labelledby="air-next"><h3 id="air-next">Review</h3>
        <div ref={msg} tabIndex={-1} id="air-msg" role="status" aria-live="polite">{busy ? <p className="small muted">{busy}</p> : note && <p className={`msg ${note.ok ? "ok" : "err"}`} role={note.ok ? undefined : "alert"}>{note.text}</p>}</div>
        <p className="small" id="air-why">{draft ? "This is a draft. Check and correct it, then its author asks for approval." : r.status === "approved" ? "This report is approved and can no longer be changed. Nothing was filed or sent."
          : "This report waits for a second person: another analyst or a supervisor."}{g.why && <> <b>{g.why}</b></>}</p>
        <div className="row-btns">
          {draft && <button className="btn primary" type="button" id="air-request" disabled={!g.request || open > 0 || !!busy} onClick={() => run("Asking for approval…", () => requestApproval(id), "Approval requested. Another analyst or a supervisor can now decide.")}>Request approval</button>}
          {r.status === "pending_approval" && !confirm && <>
            <button className="btn primary" type="button" id="air-approve" ref={approve} disabled={!g.decide || !!busy} onClick={() => setConfirm(true)}>Approve</button>
            <button className="btn" type="button" id="air-reject" disabled={!g.decide || !!busy} onClick={() => run("Rejecting…", () => decide(r, "reject"), "Rejected. The report is a draft again.")}>Reject, back to draft</button></>}</div>
        {draft && open > 0 && <p className="small muted">Save or discard your new text before you ask for approval.</p>}
        {confirm && <div className="air-confirm" role="group" ref={box} tabIndex={-1} aria-label="Confirm the approval">
          <p>Approve this report? You approve the text shown on this page, as last changed {shortTime(r.updated_at)}. Your name is recorded. Nothing is filed or sent.</p>
          <div className="row-btns"><button className="btn primary" type="button" id="air-approve-yes" disabled={!!busy} onClick={() => run("Approving…", () => decide(r, "approve"), "Approved.")}>Approve now</button>
            <button className="btn" type="button" disabled={!!busy} onClick={() => { setConfirm(false); setTimeout(() => approve.current?.focus()); }}>Back</button></div></div>}
      </section>

      {r.sections.map((s, i) => <section key={i} className="rp-s" aria-labelledby={`air-s${i}`}><h3 id={`air-s${i}`}>{s.title}</h3>
        <ul className="cp-statements air-list">{s.statements.map((x) => <StatementRow key={x.id} s={x} caseId={caseId} canEdit={g.edit} e={{text: drafts[x.id], locked: !!busy || !g.edit,
          onOpen: () => { setNote(null); setDrafts((d) => ({...d, [x.id]: x.text})); }, onText: (t) => setDrafts((d) => ({...d, [x.id]: t})), onDrop: () => drop(x.id)}} />)}</ul></section>)}
      {!r.sections.length && <section className="rp-s"><p>No statement is left in this report: the AI gave none that passed the server's checks.</p></section>}
      {open > 0 && <div className="air-save no-print" role="group" aria-label="Save your changes" id="air-save">
        <p className="small">{g.edit ? <>{edits.length} of {open} open {open === 1 ? "statement" : "statements"} changed. <b>If you save, you become an editor and cannot approve or reject this report.</b>{error && <span className="cp-bad"> {error}</span>}</>
          : "This report is no longer a draft, so your new text cannot be saved. Copy it if you still need it."}</p>
        <div className="row-btns"><button className="btn primary" type="button" id="air-save-yes" disabled={!g.edit || !edits.length || !!error || !!busy} onClick={save}>Save changes</button>
          <button className="btn" type="button" id="air-cancel" disabled={!!busy} onClick={() => { setDrafts({}); setTimeout(() => msg.current?.focus()); }}>{g.edit ? "Cancel" : "Close"}</button></div></div>}

      <section className="rp-s" aria-labelledby="air-c"><h3 id="air-c">Contradictions</h3>
        {r.contradictions.length ? <ul className="rp-list">{r.contradictions.map((c) => <li key={c.id}><p className="cp-st-text">{c.text}</p><Sources list={c.sources} caseId={caseId} /></li>)}</ul> : <p className="small muted">The AI listed none.</p>}</section>
      <section className="rp-s" aria-labelledby="air-m"><h3 id="air-m">Missing information</h3>
        {r.missing_information.length ? <ul className="rp-list">{r.missing_information.map((m) => <li key={m.id}>{m.text} <span className="small muted">({m.model_stated ? "stated by the AI, unverified" : "recorded by the server"})</span></li>)}</ul> : <p className="small muted">The AI listed none.</p>}
        {r.statements_dropped > 0 && <p className="small" id="air-dropped">{r.statements_dropped} {r.statements_dropped === 1 ? "item was left out because it" : "items were left out because they"} failed the server's checks (source, type or length).</p>}</section>
      <section className="rp-s" aria-labelledby="air-r"><h3 id="air-r">Review history</h3>
        <ul className="rp-list" id="air-history"><li>{r.created_by} drafted it with AI <span className="small muted">· {shortTime(r.created_at)}</span></li>
          {r.review.map((x, i) => <li key={i}>{x.by} {REVIEWED[x.action] ?? x.action} <span className="small muted">· {shortTime(x.at)}</span></li>)}</ul></section>
      <ProvenanceBlock r={r} />
    </article>
  );
}
