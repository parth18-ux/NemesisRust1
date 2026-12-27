// Section G, Investigations: the list with tabs, SLA state and a create dialog (GET/POST /api/v2/investigations), and the one-screen
// case workspace at #/investigations/{id} (see Case.tsx). Keeps the DOM hooks the smoke test reads (.tabs, tr[data-case], .prog).
import {useEffect, useRef, useState, type FormEvent} from "react";
import {api} from "../lib/api";
import {createBody, enc, roleBlock, searchCases, shortTime, slaOf, tabOf, TABS, type Inv} from "../lib/cases";
import {CaseFields, PrioPill, Progress, SlaPill, StatusPill, fail} from "./CasePills";
import {useRoute} from "../lib/router";
import {useMe} from "../lib/session";
import {toast} from "../lib/toast";
import Case from "./Case";
import {ErrorState, Loading} from "../components/States";
import {How} from "../components/Answer";
import {EmptyArt} from "../components/Ring";

const num = (n: number) => n.toLocaleString("en-US");

function CreateDialog({onClose}: {onClose: () => void}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [free, setFree] = useState<string[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { dlg.current?.showModal(); }, []);
  useEffect(() => {
    let live = true;
    api("/v2/alerts?limit=200").then((p) => live && setFree((p.alerts || []).filter((a: Inv) => !a.case_id).map((a: Inv) => a.alert_id)), (e) => { if (live) { setFree([]); setMsg(fail(e)); } });
    return () => { live = false; };
  }, []);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const {body, error} = createBody(new FormData(e.currentTarget), [...picked]);
    if (!body) { setMsg(error!); return; }
    setBusy(true);
    try {
      const inv = await api("/v2/investigations", {method: "POST", body});
      toast(`Investigation ${inv.case_id} opened with ${inv.alert_ids.length} alert(s)`);
      location.hash = "#/investigations/" + enc(inv.case_id);
    } catch (err) { setMsg(fail(err)); setBusy(false); }
  };
  return (
    <dialog ref={dlg} aria-labelledby="iv-ch" onClose={onClose}>
      <form id="iv-cform" onSubmit={submit}>
        <h2 id="iv-ch">New investigation</h2>
        <CaseFields />
        <fieldset className="field"><legend>Alerts (an alert belongs to one investigation, and closing it does not free the alert)</legend>
          {free === null ? <Loading label="Loading alerts…" rows={2} /> : free.length ? <ul className="plainlist">{free.map((id) => (
            <li key={id}><label><input type="checkbox" checked={picked.has(id)} onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(id); else n.delete(id); return n; })} /> <span className="mono">{id}</span></label></li>))}</ul>
            : <p className="small muted">No alert outside an investigation.</p>}</fieldset>
        <div id="iv-cmsg" role="status" aria-live="polite">{msg && <p className="msg err" role="alert">{msg}</p>}</div>
        <div className="row"><button className="btn" type="button" onClick={() => dlg.current?.close()}>Cancel</button><button className="btn primary" type="submit" disabled={busy}>Create</button></div>
      </form>
    </dialog>
  );
}

function List() {
  const route = useRoute();
  const tab = tabOf(route.query.get("tab")), mine = route.query.get("mine") === "1";
  const me = useMe();
  const noCases = roleBlock(me ?? null, "open investigations");
  const [q, setQ] = useState("");
  const [all, setAll] = useState<Inv[] | null>(null);
  const [total, setTotal] = useState(0);
  const [err, setErr] = useState("");
  const [again, setAgain] = useState(0);
  const [creating, setCreating] = useState(false);
  // "Mine" is the server's assignee filter; the search has no server side, so it covers the loaded rows and says so
  const asking = mine && me === undefined; // who this is, is still being asked
  const path = "/v2/investigations?" + new URLSearchParams({limit: "500", ...(mine && me ? {assignee: me.analyst} : {})});
  useEffect(() => {
    if (asking) return;
    let live = true;
    setErr(""); setAll(null);
    api(path).then((r) => { if (live) { setAll(r.investigations || []); setTotal(r.total ?? 0); } }, (e) => live && setErr(fail(e)));
    return () => { live = false; };
  }, [path, asking, again]);
  const loaded = searchCases(all ?? [], q), rows = loaded.filter(tab[2]);
  const href = (k: string, m = mine) => `#/investigations?${m ? "mine=1&" : ""}tab=${k}`;
  const open = (all ?? []).filter((c) => c.status !== "closed"), late = open.filter((c) => slaOf(c).state === "overdue").length, wait = open.filter((c) => c.status === "pending_closure").length;
  const next = open.filter((c) => Date.parse(c.sla_due || "")).sort((a, b) => Date.parse(a.sla_due) - Date.parse(b.sla_due))[0];
  const make = <button className="btn primary" type="button" id="iv-new" disabled={!!noCases} onClick={() => setCreating(true)}>New investigation</button>;
  return (
    <>
      <section className="answer" aria-labelledby="iv-h">
        <div className="answer-main"><h2 className="answer-k" id="iv-h">{mine && me ? `Work of ${me.analyst}` : "On the desk"}</h2>
          <p className="answer-v">{all ? <><b>{num(open.length)}</b> open {open.length === 1 ? "case" : "cases"}{all.length < total && ` in the newest ${num(all.length)} of ${num(total)}`}</> : err ? "Not available" : "Reading the cases…"}</p>
          {all && <p className="answer-n">{late ? `${num(late)} past the due time. ` : ""}{wait ? `${num(wait)} waiting for a second person to decide the closure. ` : ""}
            {next ? <>Due first: <a href={`#/investigations/${enc(next.case_id)}`}>{next.title}</a>, {slaOf(next).label}.</> : !open.length && "Nothing is waiting for you here."}</p>}</div>
        <div className="answer-side"><p className="btn-row">{make}<a className="btn" href="#/alerts">Open one from the alerts</a></p>
          {noCases && <p className="small muted">{noCases}</p>}</div>
      </section>
      <section aria-label="Investigation lists">
      <div className="fbar" role="search"><div className="fbar-row">
        <label className="field grow"><span className="sr">Search by case id or title</span><input id="iv-q" type="search" placeholder="Search by case id or title" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="field"><span className="sr">Assigned to</span><select id="iv-who" value={mine ? "mine" : ""} onChange={(e) => { location.hash = href(tab[0], e.target.value === "mine"); }}>
          <option value="">Assigned to anyone</option><option value="mine" disabled={!me}>{me ? `Mine (${me.analyst})` : "Mine (needs an analyst key)"}</option></select></label></div></div>
      <div className="tabs" role="tablist" aria-label="Investigation lists">{TABS.map(([k, label, f]) => (
        <a key={k} role="tab" href={href(k)} aria-selected={k === tab[0]} aria-current={k === tab[0] ? "page" : undefined}>{label}{all && <> <span className="cnt">{loaded.filter(f).length}</span></>}</a>))}</div>
      {err ? <ErrorState what="The investigations could not be loaded." text={err} onRetry={() => setAgain(again + 1)} /> : !all ? <Loading rows={6} /> :
      !rows.length ? <div className="quiet empty">{!q && <EmptyArt />}<p>{all.length || mine ? q ? "No loaded investigation matches this search in this list." : "No investigation in this list." : "No investigation yet: select alerts in Alert management and create one."}</p></div> :
      <div className="table-wrap m-rows iv-table"><table role="table"><caption className="sr">{tab[1]} investigations, {rows.length}</caption>
        <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Case</th><th role="columnheader" scope="col">Title</th><th role="columnheader" scope="col">Status</th><th role="columnheader" scope="col">Priority</th><th role="columnheader" scope="col">Assignee</th>
          <th role="columnheader" scope="col" className="r">Alerts</th><th role="columnheader" scope="col">SLA</th><th role="columnheader" scope="col">Progress</th><th role="columnheader" scope="col">Updated (UTC)</th></tr></thead>
        <tbody role="rowgroup">{rows.map((c) => (
          <tr role="row" key={c.case_id} data-case={c.case_id}><td role="cell" className="t-id"><a className="mono" href={`#/investigations/${enc(c.case_id)}`}>{c.case_id}</a></td>
            <td role="cell" className="wrap t-title">{c.title}</td><td role="cell" className="t-band"><StatusPill s={c.status} /></td><td role="cell" className="t-prio"><PrioPill p={c.priority} /></td><td role="cell" className="t-who">{c.assignee || <span className="muted">unassigned</span>}</td>
            <td role="cell" className="r num t-more">{(c.alert_ids || []).length}</td><td role="cell" className="t-sla"><SlaPill c={c} /></td><td role="cell" className="t-more"><Progress c={c} /></td><td role="cell" className="mono small t-more">{shortTime(c.updated_at)}</td></tr>))}</tbody></table></div>}
      {all && all.length > 0 && <p className="small muted" id="iv-scope">{mine && me ? `Showing investigations assigned to ${me.analyst}. ` : mine ? "Mine needs an analyst key, so everyone's are shown. " : ""}The search and the tabs cover the {num(all.length)} loaded
        of {num(total)} investigations{all.length < total ? " (the newest); older ones are not searched" : ""}.</p>}
      <How label="About the due times"><p>SLA: overdue past <span className="mono">sla_due</span>, at risk in the last quarter of the time between opening and <span className="mono">sla_due</span>. The due times are this desk's
        defaults (critical 4 h, high 24 h, medium 72 h, low 168 h) unless set, not regulatory deadlines. Progress is the case's stage: open, in progress, pending, pending closure, closed.</p></How>
      <p className="src cap">Source: GET /api/v2/investigations</p>
      </section>
      {creating && <CreateDialog onClose={() => setCreating(false)} />}
    </>
  );
}

export default function Investigations() {
  const route = useRoute();
  return route.params[0] ? <Case key={route.params[0]} id={route.params[0]} /> : <List />;
}
