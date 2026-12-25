// Evidence files of a case: upload, download, delete (supervisor) and AI extraction. The list comes from the server's store. A file is never previewed, and server or model text is only ever shown as React text.
import {useCallback, useEffect, useRef, useState, type FormEvent} from "react";
import {getKey} from "../lib/api";
import {saveBlob} from "../lib/alerts";
import {shortTime, type Me} from "../lib/cases";
import {TYPES} from "../lib/copilot";
import {useLive} from "../lib/store";
import {toast} from "../lib/toast";
import {AI_OFF, NOT_CONFIGURED, QUESTION_MAX, deleteFile, evidenceError, extract, fileName, getContent, kindOf, listFiles, sizeText, uploadFile,
  type Citation, type Extraction, type FileList, type Meta} from "../lib/evidenceFiles";
import {ErrorState, Loading} from "../components/States";

/** `ok` null: neither done nor failed, the server is set up not to do it. */
type Note = {ok: boolean | null; text: string} | null;

const NoteLine = ({n}: {n: Note}) => n && <p className={n.ok === null ? "banner" : `msg ${n.ok ? "ok" : "err"}`} role={n.ok === false ? "alert" : undefined}>{n.text}</p>;

function Cite({c}: {c: Citation}) {
  const found = c.verification === "verified", at = c.page != null ? "page" : "line", n = c.page ?? c.line;
  return <li data-verification={c.verification}><q className="ef-q">{c.quote}</q>{" "}
    <span className="small muted">{n == null ? "no page or line given" : `${at} ${n}`}</span>{" "}
    <span className={`pill ${found ? "p-info" : "p-warn"}`}>{found ? `Quote found at the cited ${at}` : "Quote not verified"}</span></li>;
}

function ExtractionView({x, ai}: {x: Extraction; ai: boolean}) {
  return (
    <div className="ef-x" data-extraction>
      <p className="banner demo" role="note"><b>AI-extracted, unverified</b><span>Check every statement against the file. A quote that was found only means the words are in the file, not that the
        statement is true. It is not added to the case record, but it is kept with the file{ai ? ", and AI report drafts can use it" : ""}.</span></p>
      {x.question && <p className="small"><b>Question:</b> {x.question}</p>}
      {x.statements.length > 0 ? <ul className="cp-statements">{x.statements.map((s) => (
        <li key={s.id}><span className={`nb nb-${s.type === "fact" ? "observed_fact" : s.type}`}>{s.type === "fact" ? "Claimed fact" : TYPES[s.type] ?? s.type}</span>
          <div><span className="cp-st-text">{s.text}</span><ul className="plainlist">{s.citations.map((c, i) => <Cite key={i} c={c} />)}</ul></div></li>))}</ul>
        : <p className="small muted">No statement came back.</p>}
      {x.limitations.length > 0 && <><p className="small"><b>Limitations</b></p><ul className="small">{x.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul></>}
      <p className="small muted">Model: {x.provider ?? "?"} {x.model ?? "?"}{x.extracted_at ? ` · ${shortTime(x.extracted_at)}` : ""}</p>
    </div>
  );
}

export function FileRow({f, caseId, write, ai, canDelete, onDeleted}: {f: Meta; caseId: string; write: boolean; ai: boolean; canDelete: boolean; onDeleted: () => Promise<void>}) {
  const live = useLive();
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<Note>(null);
  const [gone, setGone] = useState("");
  const [open, setOpen] = useState<"" | "ask" | "delete">("");
  const [question, setQuestion] = useState("");
  const [mine, setMine] = useState<Extraction | null>(null); // asked here: newer than what a list read before it says
  const x = mine ?? f.extraction;
  const confirm = useRef<HTMLDivElement>(null), del = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open === "delete") confirm.current?.focus(); }, [open]);
  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what); setNote(null);
    try { await fn(); } catch (e) {
      if (!live.current) return;
      const r = evidenceError(e);
      if (r.kind === "gone") setGone(r.text); else setNote({ok: r.kind === "error" ? false : null, text: r.text});
    } finally { if (live.current) setBusy(""); }
  };
  const download = () => run("Downloading…", async () => { const b = await getContent(f, setBusy); if (live.current) saveBlob(fileName(f), b); });
  const remove = () => run("Deleting…", async () => { await deleteFile(f.sha256); if (!live.current) return; toast("Evidence file deleted"); await onDeleted(); });
  const ask = (e: FormEvent) => { e.preventDefault(); run("Reading the file with AI…", async () => {
    const q = question.trim(), got = await extract(f.sha256, q);
    if (live.current) setMine({...got, question: q});
  }); };
  const name = `${kindOf(f.media_type)} ${f.sha256.slice(0, 12)}…`;
  return (
    <li className="ev-row" data-ef={f.sha256}>
      <div><b>{kindOf(f.media_type)}</b> · {sizeText(f.size)} · <span className="mono small" title={f.sha256}>{f.sha256.slice(0, 12)}…</span></div>
      <p className="small muted">Uploaded by {f.uploaded_by} · {shortTime(f.uploaded_at)} · expires {shortTime(f.expires_at)}</p>
      {f.case_id !== caseId && <p className="small">The same file was first uploaded {f.case_id ? `for case ${f.case_id}` : "without a case"}, so AI reports link it {f.case_id ? "there" : "to no case"}, not here.</p>}
      {gone && <p className="small" role="status">{gone}</p>}
      {!gone && <div className="ev-btns">
        <button className="btn" type="button" data-ef-dl disabled={!write || !!busy} aria-label={`Download ${name}`} onClick={download}>Download</button>
        <button className="btn" type="button" data-ef-ask disabled={!write || !ai || !!busy} aria-expanded={open === "ask"} aria-label={`Extract with AI from ${name}`} onClick={() => setOpen(open === "ask" ? "" : "ask")}>Extract with AI</button>
        <button className="btn" type="button" ref={del} data-ef-del disabled={!canDelete || !!busy} aria-label={`Delete ${name}`} onClick={() => setOpen("delete")}>Delete</button></div>}
      {!gone && open === "delete" && <div className="row-btns" role="group" ref={confirm} tabIndex={-1} aria-label={`Confirm deleting ${name}`}>
        <span className="small">Delete this file for good, for every case that uses it? It cannot be undone.</span>
        <button className="btn danger" type="button" data-ef-del-yes disabled={!!busy} onClick={remove}>Delete now</button>
        <button className="btn" type="button" disabled={!!busy} onClick={() => { setOpen(""); del.current?.focus(); }}>Back</button></div>}
      {!gone && open === "ask" && <form className="act col" onSubmit={ask}>
        <label className="field">Question about this file<textarea name="question" rows={2} maxLength={QUESTION_MAX} required value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="e.g. Which payments went to the new payee?" /></label>
        <button className="btn primary" type="submit" disabled={!!busy || !question.trim()}>Extract</button></form>}
      <div className="ev-out" role="status" aria-live="polite">{busy ? <span className="small muted">{busy}</span> : <NoteLine n={note} />}
        {!gone && x && <ExtractionView x={x} ai={ai} />}</div>
    </li>
  );
}

export function EvidenceFiles({caseId, me, onSaved}: {caseId: string; me: Me; onSaved: () => Promise<void>}) {
  const live = useLive();
  const [list, setList] = useState<FileList | null>(null);
  const [listErr, setListErr] = useState("");
  const [off, setOff] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<Note>(null);
  const asked = useRef(0);
  const key = !!getKey();
  // an unknown identity leaves the role to the server, as the case actions do
  const write = me ? ["analyst", "supervisor"].includes(me.role) : key;
  const canDelete = me ? me.role === "supervisor" : key;

  const load = useCallback(async () => {
    if (!getKey()) return;
    const n = ++asked.current;
    const latest = () => live.current && n === asked.current; // a slower, older answer changes nothing
    try {
      const l = await listFiles(caseId);
      if (latest()) { setList(l); setListErr(""); setOff(l.configured ? "" : NOT_CONFIGURED); }
    } catch (e) {
      if (!latest()) return;
      const r = evidenceError(e);
      if (r.kind === "off") setOff(r.text); else setListErr(r.text);
    }
  }, [caseId, live]);
  useEffect(() => { load(); }, [load]);
  const changed = async () => { await Promise.all([load(), onSaved()]); }; // onSaved: the audit history has a new entry

  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget, file = new FormData(form).get("file") as File, max = list?.limit_bytes;
    setNote(null);
    if (max && file.size > max) { setNote({ok: false, text: `This file is ${sizeText(file.size)}: at most ${sizeText(max)} can be uploaded.`}); return; }
    setBusy("Uploading…");
    try {
      const m = await uploadFile(file, caseId, setBusy);
      if (!live.current) return;
      form.reset();
      toast("Evidence file uploaded");
      setNote({ok: true, text: `${kindOf(m.media_type)} file stored (${sizeText(m.size)}).`});
      await changed();
    } catch (x) {
      if (!live.current) return;
      const r = evidenceError(x);
      if (r.kind === "off") setOff(r.text); else setNote({ok: false, text: r.text});
    } finally { if (live.current) setBusy(""); }
  };

  const dis = !write || !!busy || !!off;
  return (
    <div className="ef" id="ef">
      <h3>Files</h3>
      <form className="act col" id="ef-form" onSubmit={send}>
        <label className="field">File to attach (PDF, PNG, JPEG, text or CSV{list?.limit_bytes ? `, at most ${sizeText(list.limit_bytes)}` : ""})
          <input name="file" type="file" required accept=".pdf,.png,.jpg,.jpeg,.txt,.csv" disabled={dis} /></label>
        <button className="btn primary" type="submit" disabled={dis}>{busy ? "Uploading…" : "Upload file"}</button></form>
      <p className="small muted" id="ef-role">{!write ? "Uploading, downloading and extracting need an analyst or supervisor key; deleting needs a supervisor key."
        : `${canDelete ? "" : "Deleting needs a supervisor key. "}Files are stored encrypted and deleted when they expire. File names are not kept.`}</p>
      <div id="ef-msg" role="status" aria-live="polite">{off && <p className="banner">{off}</p>}{busy && <p className="small muted">{busy}</p>}<NoteLine n={note} /></div>
      {listErr && <ErrorState what="The files of this case could not be listed." text={listErr} onRetry={load} />}
      {!!list?.unreadable && <p className="msg err">{list.unreadable} stored {list.unreadable === 1 ? "file" : "files"} of this case cannot be decrypted. Was the server's encryption key changed?</p>}
      {!off && !listErr && !!list?.files.length && !list.ai_extraction && <p className="banner" id="ef-ai-off">Extract with AI is off. {AI_OFF}</p>}
      {off || listErr ? null : !key ? <p className="small muted">Choose a key to see the files of this case.</p>
        : !list ? <Loading label="Loading files…" rows={2} />
          : !list.files.length ? !list.unreadable && <p className="small muted">No file attached to this case.</p>
            : <ul className="ev-list" aria-label="Evidence files">{list.files.map((f) => <FileRow key={`${f.sha256} ${f.uploaded_at}`} f={f} caseId={caseId} write={write} ai={!!list.ai_extraction} canDelete={canDelete} onDeleted={changed} />)}</ul>}
      {list?.more && <p className="small muted">Only the newest {list.files.length} files are shown.</p>}
    </div>
  );
}
