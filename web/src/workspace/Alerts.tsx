// Section F, Alert management: a triage desk. The list is on the left; the chosen alert, its reason in plain words and the decision are on
// the right. Where there is no room for both, the alert opens over the list. Live: GET /api/v2/alerts (searched, filtered, sorted and paged by the server, "Load more" takes
// the next page by offset), the drawer's review, triage, evidence and timeline. The filters, the sort and the
// number of loaded pages live in the address, so a filtered queue can be shared and Back returns to it.
// Keeps the DOM ids the old module used (#al-table, #al-q, #al-drawer, ...) so the smoke tests and deep links read the same.
import {useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {api, ApiError} from "../lib/api";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {parseHash, useRoute} from "../lib/router";
import {toast} from "../lib/toast";
import {BANDS, COLS, NO_FILTERS, PRIOS, STATES, STATUSES, appendRows, fetchAlert, listPath, nextSort, money, queueQuery, readQueue, replayMule, toRow, urgentFirst, words, type Alert, type Filters, type Queue, type Row, type Sort} from "../lib/alerts";
import {createBody, roleBlock, shortTime} from "../lib/cases";
import {AlertDrawer, Band, NetLink, PrioPill, StatusCell} from "./AlertDrawer";
import {CaseFields} from "./CasePills";
import {ErrorState, Loading} from "../components/States";
import {How} from "../components/Answer";
import {FilterBar} from "../components/FilterBar";
import {EmptyArt} from "../components/Ring";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const enc = encodeURIComponent;
const fmt = (n: number) => n.toLocaleString("en-US");

function Pick({id, label, any, value, vals, show = (v) => v, onChange}: {id: string; label: string; any: string; value: string; vals: string[]; show?: (v: string) => string; onChange: (v: string) => void}) {
  return <label className="field">{label}<select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
    <option value="">{any}</option>{value && !vals.includes(value) && <option value={value}>{value} (unknown)</option>}{vals.map((v) => <option key={v} value={v}>{show(v)}</option>)}</select></label>;
}

const FILTER_NAMES: Partial<Record<keyof Filters, string>> = {band: "Band", status: "Status", state: "Work", prio: "Priority", assignee: "Assignee", demo: "Data"};

function CaseDialog({ids, taken, onClose, onDone}: {ids: string[]; taken: Row[]; onClose: () => void; onDone: () => void}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { dlg.current?.showModal(); }, []);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const {body, error} = createBody(new FormData(e.currentTarget), ids);
    if (!body) { setMsg(error!); return; }
    setBusy(true);
    try {
      const inv = await api("/v2/investigations", {method: "POST", body});
      onDone();
      toast(`Investigation ${inv.case_id} opened with ${inv.alert_ids.length} alert(s)`);
      location.hash = "#/investigations/" + enc(inv.case_id);
    } catch (err) { setMsg(fail(err)); setBusy(false); }
  };
  return (
    <dialog ref={dlg} aria-labelledby="al-ch" onClose={onClose}>
      <form id="al-cform" onSubmit={submit}>
        <h2 id="al-ch">Create investigation</h2>
        <p className="small muted">Alerts: <span className="mono">{ids.join(", ") || "none"}</span>. An alert belongs to one investigation, and closing that investigation does not free it.</p>
        {taken.length > 0 && <p className="small" id="al-ctaken">Left out, already in an investigation: {taken.map((r, i) => <span key={r.id}>{i ? ", " : ""}<span className="mono">{r.id}</span> in <a className="mono" href={`#/investigations/${enc(r.case)}`}>{r.case}</a></span>)}.</p>}
        <CaseFields title={`Review of ${ids.length} alert${ids.length === 1 ? "" : "s"}`} />
        <div id="al-cmsg" role="status" aria-live="polite">{msg && <p className="msg err" role="alert">{msg}</p>}</div>
        <div className="row"><button className="btn" type="button" id="al-ccancel" onClick={() => dlg.current?.close()}>Cancel</button><button className="btn primary" type="submit" disabled={busy}>Create</button></div>
      </form>
    </dialog>
  );
}

const fetchPage = async (f: Filters, sort: Sort, offset: number) => {
  const p = await api(listPath(f, sort) + (offset ? `&offset=${offset}` : ""));
  return {...p, next: p.next ?? null, rows: (p.alerts as Alert[]).map((a) => toRow(a)) as Row[]};
};

export default function Alerts() {
  const route = useRoute();
  const s = useStore(session);
  // the drawer and the filters write the address with history.replaceState, which the route store does not see: read the live hash
  const liveHash = () => parseHash(location.hash) ?? route;
  const [{f, sort, page}, setQueue] = useState<Queue>(() => readQueue(liveHash().query));
  const query = queueQuery({f, sort, page});
  const [rows, setRows] = useState<Row[]>([]);
  const [meta, setMeta] = useState({total: 0, all: 0, demoN: 0, assignees: [] as string[]});
  const [next, setNext] = useState<number | null>(null); // the offset of the page after the loaded ones, as the server gave it
  const [state, setState] = useState<"loading" | "ready" | {error: string}>("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const hashId = () => liveHash().params[0] ?? null;
  const [openId, setOpenId] = useState<string | null>(hashId);
  const [opened, setOpened] = useState<Alert | null>(null);
  const [dialog, setDialog] = useState<string[] | null>(null);
  const [seeding, setSeeding] = useState("");
  const seq = useRef(0);
  const opener = useRef<HTMLElement | null>(null);
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = rows;
  const queryRef = useRef(query);
  queryRef.current = query;
  const setPage = (page: number) => setQueue((x) => ({...x, page}));

  const took = (p: any) => { setMeta({total: p.total, all: p.all, demoN: p.demo, assignees: p.assignees ?? []}); setNext(p.next ?? null); };
  // the first `n` pages of the current search; "Load more" goes on from `next`
  const load = useCallback(async (f: Filters, sort: Sort, n = 1) => {
    const mine = ++seq.current;
    try {
      let got: Row[] = [], read = 0, at: number | null = 0, p: any;
      while (read < n && at !== null) {
        p = await fetchPage(f, sort, at);
        if (mine !== seq.current) return;
        got = appendRows(got, p.rows);
        at = p.next;
        read++;
      }
      took(p);
      setRows(got);
      setPage(read);
      setState("ready");
    } catch (e) { if (mine === seq.current) setState({error: fail(e)}); }
  }, []);
  const pageRef = useRef(page);
  pageRef.current = page;
  const reload = () => load(f, sort, page);
  useEffect(() => { const t = setTimeout(() => load(f, sort, pageRef.current), f.q !== "" ? 250 : 0); return () => clearTimeout(t); }, [f, sort, load]);
  useEffect(() => { // a new address: a link, Back, or the section's own menu entry
    setOpenId(hashId());
    const q = liveHash().query;
    if (queueQuery(readQueue(q)) !== queryRef.current) setQueue(readQueue(q));
  }, [route]); // eslint-disable-line react-hooks/exhaustive-deps
  const write = (id: string | null, q: string) => history.replaceState(null, "", "#/alerts" + (id ? "/" + enc(id) : "") + q);
  useEffect(() => { if (liveHash().id === "alerts") write(hashId(), query); }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    const mine = seq.current;
    if (next === null) return;
    setLoadingMore(true);
    try {
      const p = await fetchPage(f, sort, next); // when it fails, the button asks for the same page again
      if (mine !== seq.current) return;
      took(p);
      setRows((r) => appendRows(r, p.rows));
      setPage(pageRef.current + 1);
    } catch (e) { toast(fail(e)); } finally { setLoadingMore(false); }
  };

  // the drawer's alert: a listed row, else looked up on the server (a deep link to an alert not on a loaded page)
  useEffect(() => {
    if (!openId) { setOpened(null); return; }
    const listed = rowsRef.current.find((r) => r.id === openId);
    if (listed) { setOpened(listed.a); return; }
    let live = true;
    fetchAlert(openId).then((a) => { if (!live) return; if (a) setOpened(a); else { toast(`Alert ${openId} was not found`); setOpenId(null); } });
    return () => { live = false; };
  }, [openId]);

  const open = (id: string, from?: HTMLElement | null) => {
    opener.current = from ?? (document.activeElement as HTMLElement);
    write(id, queryRef.current);
    setOpenId(id);
  };
  const close = useCallback(() => {
    if (location.hash.startsWith("#/alerts/")) write(null, queryRef.current);
    setOpenId(null);
  }, []);
  const changed = (a: Alert) => { setOpened(a); setRows((r) => r.map((x) => (x.id === a.alert_id ? toRow(a) : x))); };
  const set = (k: keyof Filters) => (v: string) => setQueue((x) => ({...x, f: {...x.f, [k]: v}, page: 1}));
  const noCases = roleBlock(s.whoami, "open investigations");

  const seed = async () => {
    try { await replayMule((i, n) => setSeeding(`Replaying ${i} of ${n}…`)); setSeeding(""); await reload(); } catch (e) { toast(fail(e)); setSeeding(""); }
  };
  const shown = rows.length;
  const deskEmpty = !f.status && meta.all === 0; // the server counts `all` after its status filter
  const allSel = shown > 0 && rows.every((r) => sel.has(r.id));
  const first = urgentFirst(rows.map((r) => r.a))[0];
  // room for the list and the alert side by side: measured, since the menu, the sources and the Copilot all take width
  const desk = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(false);
  useLayoutEffect(() => {
    const e = desk.current!, fit = () => setSplit(e.clientWidth >= 820);
    fit();
    const o = new ResizeObserver(fit);
    o.observe(e);
    return () => o.disconnect();
  }, []);
  const taken = (ids: string[]) => rows.filter((r) => r.case && ids.includes(r.id));

  return (
    <section className="desk-page" aria-labelledby="al-h">
      <h2 id="al-h" className="sr">Alerts</h2>
      <div role="search"><FilterBar search={<label className="field grow"><span className="sr">Search</span><input id="al-q" type="search" placeholder="Search alert, account, transaction, typology, assignee" value={f.q} onChange={(e) => set("q")(e.target.value)} /></label>}
        active={(Object.keys(FILTER_NAMES) as Array<keyof Filters>).filter((k) => f[k]).map((k) => ({key: k, label: FILTER_NAMES[k]!, value: k === "demo" ? (f.demo === "true" ? "demo only" : "live only") : words(f[k]), clear: () => set(k)("")}))}
        clear={query && <button className="btn quiet" type="button" id="al-clear" onClick={() => setQueue({f: NO_FILTERS, sort: {key: "time", dir: -1}, page: 1})}>Clear all</button>}
        actions={<><button className="btn" type="button" id="al-refresh" onClick={reload}>Refresh</button>
          <button className="btn primary" type="button" id="al-case" disabled={!sel.size || !!noCases} aria-describedby={noCases ? "al-casewhy" : undefined} onClick={() => setDialog([...sel])}>{sel.size ? `Create investigation (${sel.size})` : "Create investigation"}</button></>}>
        <Pick id="al-band" label="Risk band" any="Any band" value={f.band} vals={BANDS} onChange={set("band")} />
        <Pick id="al-status" label="Decision status" any="Any status" value={f.status} vals={STATUSES} show={words} onChange={set("status")} />
        <Pick id="al-state" label="Work state" any="Any state" value={f.state} vals={STATES} show={words} onChange={set("state")} />
        <Pick id="al-prio" label="Priority" any="Any priority" value={f.prio} vals={[...PRIOS, "none"]} onChange={set("prio")} />
        <label className="field">Assignee<select id="al-assignee" value={f.assignee} onChange={(e) => set("assignee")(e.target.value)}>
          <option value="">Any assignee</option><option value="unassigned">Unassigned</option>{[...new Set([...meta.assignees, ...(f.assignee && f.assignee !== "unassigned" ? [f.assignee] : [])])].map((x) => <option key={x} value={x}>{x}</option>)}</select></label>
        <Pick id="al-demo-f" label="Data" any="Demo and live" value={f.demo} vals={["true", "false"]} show={(v) => (v === "true" ? "Demo only" : "Live only")} onChange={set("demo")} />
      </FilterBar></div>
      {noCases && <p className="small muted" id="al-casewhy">{noCases}</p>}
      {state === "ready" && meta.demoN > 0 && <div className="banner demo" role="note" id="al-demo"><b>Demonstration data</b><span><span id="al-demo-n">{meta.demoN === meta.total ? `All ${fmt(meta.total)} matching alerts are` : `${fmt(meta.demoN)} of ${fmt(meta.total)} matching alerts are`}</span> marked Demo: opened by
        demo replays and fictional fixtures, not from a bank's payments.</span></div>}
      {s.isDemo && state === "ready" && deskEmpty && <div id="al-seedbox" className="banner"><span>No alert yet. Replay the fictional mule fixture to open demonstration alerts: 12 victims pay one mule, who forwards the money to a collector.</span>
        <button className="btn primary" type="button" id="al-seed" disabled={!!seeding} onClick={seed}>{seeding || "Load demonstration alerts"}</button></div>}
      <div className={`desk ${split ? "split" : ""}`} ref={desk}>
      <div className="desk-list">
      <div className="al-table" id="al-table">
        {typeof state === "object" ? <ErrorState what="The alerts could not be loaded." text={state.error} onRetry={reload} /> : state === "loading" ? <Loading rows={8} /> : (
          <table role="table">
            <caption className="sr">Alerts, {meta.total} matching</caption>
            <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col"><input type="checkbox" id="al-all" aria-label="Select all loaded alerts" checked={allSel}
              onChange={(e) => setSel((x) => { const n = new Set(x); rows.forEach((r) => (e.target.checked ? n.add(r.id) : n.delete(r.id))); return n; })} /></th>
              {COLS.map(([k, label]) => <th key={k} role="columnheader" scope="col" aria-sort={sort.key === k ? (sort.dir > 0 ? "ascending" : "descending") : "none"}>
                <button type="button" data-sort={k} title={`Sort by ${label.toLowerCase()}`} onClick={() => setQueue((x) => ({...x, sort: nextSort(x.sort, k), page: 1}))}>{label}</button></th>)}<th role="columnheader" scope="col" className="sr">SLA due (UTC)</th></tr></thead>
            <tbody role="rowgroup">{shown ? rows.map((r) => (
              <tr key={r.id} role="row" className={`${sel.has(r.id) ? "sel" : ""} ${openId === r.id ? "on" : ""}`} data-id={r.id} onClick={(e) => { if (!(e.target as HTMLElement).closest("a,button,input")) open(r.id, e.currentTarget.querySelector<HTMLElement>("[data-open]")); }}>
                <td role="cell" className="c-pick"><input type="checkbox" data-pick={r.id} aria-label={`Select ${r.id}`} checked={sel.has(r.id)}
                  onChange={(e) => setSel((x) => { const n = new Set(x); if (e.target.checked) n.add(r.id); else n.delete(r.id); return n; })} /></td>
                <td role="cell" className="c-id"><button className="link-btn" type="button" data-open={r.id} aria-current={openId === r.id || undefined} onClick={(e) => open(r.id, e.currentTarget)}>{r.id}</button>
                  {r.a.demo && <> <span className="pill p-demo plain" title="Demonstration data">Demo</span></>}
                  {r.case && <> <a className="pill plain small" title="In investigation" href={`#/investigations/${enc(r.case)}`}>{r.case}</a></>}</td>
                <td role="cell" className="c-risk"><span className="num" title="Risk, a display score derived from the decision, not a probability">{r.score ?? "n/a"}</span> <Band band={r.band} /></td>
                <td role="cell" className="sr">{r.source}</td>
                <td role="cell" className="c-type"><span className="sr">Typology </span>{r.typology || "no typology"}</td>
                <td role="cell" className="c-ent"><b className="num">{money(r.a.payment?.amount_paid, r.a.payment?.payment_currency)}</b> <span className="mono">{r.payer} to {r.entity}</span> <NetLink bank={r.a.payment?.to_bank} account={r.a.payment?.to_account} short /></td>
                <td role="cell" className="c-txn"><a className="small" href={`#/transactions/${enc(r.txn)}`} title={`Payment ${r.txn}`}>payment<span className="sr"> {r.txn}</span></a></td>
                <td role="cell" className="c-time mono">{r.time}</td>
                <td role="cell" className={r.assignee ? "c-who" : "sr"}>{r.assignee || "unassigned"}</td>
                <td role="cell" className="c-stat"><StatusCell status={r.status} state={r.state} /></td>
                <td role="cell" className={r.prio ? "c-prio" : "sr"}>{r.prio ? <PrioPill p={r.prio} /> : "no priority"}</td>
                <td role="cell" className={r.slaDue ? "c-due" : "sr"}>{r.slaDue ? <>due <span className="mono">{shortTime(r.slaDue)}</span>{r.overdue && <> <span className="pill p-bad">overdue</span></>}</> : "not set"}</td></tr>))
              : <tr role="row"><td role="cell" colSpan={COLS.length + 2} className="empty">{deskEmpty ? "The review desk holds no alert yet." : f.status && !STATUSES.includes(f.status) ? `"${f.status}" is not a decision status, so no alert matches. Choose one from the list.` : "No alert matches these filters."}</td></tr>}</tbody>
          </table>)}
      </div>
      <div className="pager" id="al-pager" hidden={state !== "ready"}>
        <span>{meta.total ? `${shown} of ${fmt(meta.total)} loaded` : "0 alerts"} {meta.total !== meta.all ? `(filtered from ${fmt(meta.all)})` : ""}</span>
        <span className="sp">{sel.size} selected</span>
        {next !== null && <button className="btn" type="button" id="al-more" disabled={loadingMore} onClick={loadMore}>{loadingMore ? "Loading…" : "Load more"}</button>}
      </div>
      <How label="About this list"><p>Risk is the display score derived from the decision, not a probability. Triage changes the workflow fields only; an alert's decision status changes only through review.</p></How>
      <p className="src cap">Source: GET /api/v2/alerts (the review desk; with Redis also live:alerts; searched, sorted and paged by the server); decisions through POST /api/v2/alerts/{"{id}"}/review</p>
      </div>
      {openId && opened && opened.alert_id === openId ? (
        <AlertDrawer key={openId} alert={opened} me={s.whoami} people={s.demoAnalysts.filter((x) => x.role === "analyst" || x.role === "supervisor")} returnTo={opener} beside={split}
          onChange={changed} onClose={close} onInvestigate={() => { const id = openId; close(); setSel(new Set([id])); setDialog([id]); }} />)
        : split && state === "ready" && shown > 0 && <div className="desk-none"><EmptyArt />
          <p className="desk-h">Choose an alert to see why it was raised and decide.</p>
          {first && <button className="btn" type="button" id="al-first" onClick={(e) => open(first.id, e.currentTarget)}>Start with {first.id}, the most urgent of those loaded</button>}</div>}
      </div>
      {dialog && <CaseDialog ids={dialog.filter((id) => !taken(dialog).some((r) => r.id === id))} taken={taken(dialog)} onClose={() => setDialog(null)} onDone={() => { setSel(new Set()); reload(); }} />}
    </section>
  );
}
