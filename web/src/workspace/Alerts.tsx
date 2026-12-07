// Section F, Alert management. Live: GET /api/v2/alerts (searched, filtered, sorted and paged by the server, "Load more" takes
// the next page through the client's pages()), GET /api/v2/investigations, the drawer's review, triage, evidence and timeline.
// Keeps the DOM ids the old module used (#al-table, #al-q, #al-drawer, ...) so the smoke tests and deep links read the same.
import {useCallback, useEffect, useRef, useState, type FormEvent} from "react";
import {api, ApiError, getKey, pages} from "../lib/api";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {parseHash, useRoute} from "../lib/router";
import {toast} from "../lib/toast";
import {BANDS, COLS, PRIOS, STATES, STATUSES, appendRows, caseMap, fetchAlert, listPath, money, nextSort, replayMule, toRow, words, type Alert, type Filters, type Me, type Row, type Sort} from "../lib/alerts";
import {AlertDrawer, Band, NetLink, PrioPill, StatusCell} from "./AlertDrawer";

const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const NO_FILTERS: Filters = {q: "", band: "", status: "", state: "", prio: "", assignee: ""};
const enc = encodeURIComponent;
const fmt = (n: number) => n.toLocaleString("en-US");

function Pick({id, label, any, value, vals, show = (v) => v, onChange}: {id: string; label: string; any: string; value: string; vals: string[]; show?: (v: string) => string; onChange: (v: string) => void}) {
  return <label className="field">{label}<select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
    <option value="">{any}</option>{vals.map((v) => <option key={v} value={v}>{show(v)}</option>)}</select></label>;
}

function CaseDialog({ids, onClose, onDone}: {ids: string[]; onClose: () => void; onDone: () => void}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [msg, setMsg] = useState("");
  useEffect(() => { dlg.current?.showModal(); }, []);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body: Record<string, unknown> = {title: String(f.get("title") || "").trim(), alert_ids: ids, priority: f.get("priority")};
    const summary = String(f.get("summary") || "").trim();
    if (summary) body.summary = summary;
    if (!body.title) { setMsg("A title is needed."); return; }
    try {
      const inv = await api("/v2/investigations", {method: "POST", body});
      onDone();
      toast(`Investigation ${inv.case_id} opened with ${inv.alert_ids.length} alert(s)`);
      location.hash = "#/investigations/" + enc(inv.case_id);
    } catch (err) { setMsg(fail(err)); }
  };
  return (
    <dialog ref={dlg} aria-labelledby="al-ch" onClose={onClose}>
      <form id="al-cform" onSubmit={submit}>
        <h2 id="al-ch">Create investigation</h2>
        <p className="small muted">Alerts: <span className="mono">{ids.join(", ")}</span>. Each alert can be in one open investigation at a time.</p>
        <label className="field">Title<input name="title" type="text" required maxLength={200} defaultValue={`Review of ${ids.length} alert${ids.length > 1 ? "s" : ""}`} /></label>
        <label className="field">Priority<select name="priority" defaultValue="medium">{PRIOS.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label className="field">Summary (optional)<textarea name="summary" maxLength={2000} rows={3} /></label>
        <div id="al-cmsg" role="status" aria-live="polite">{msg && <p className="msg err" role="alert">{msg}</p>}</div>
        <div className="row"><button className="btn" type="button" id="al-ccancel" onClick={() => dlg.current?.close()}>Cancel</button><button className="btn primary" type="submit">Create</button></div>
      </form>
    </dialog>
  );
}

export default function Alerts() {
  const route = useRoute();
  const s = useStore(session);
  const [f, setF] = useState<Filters>(NO_FILTERS);
  const [sort, setSort] = useState<Sort>({key: "time", dir: -1});
  const [rows, setRows] = useState<Row[]>([]);
  const [meta, setMeta] = useState({total: 0, all: 0, demoN: 0, assignees: [] as string[]});
  const [more, setMore] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | {error: string}>("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  // the drawer opens and closes with history.replaceState, which the route store does not see: read the live hash
  const hashId = () => (parseHash(location.hash) ?? route).params[0] ?? null;
  const [openId, setOpenId] = useState<string | null>(hashId);
  const [opened, setOpened] = useState<Alert | null>(null);
  const [dialog, setDialog] = useState<string[] | null>(null);
  const [me, setMe] = useState<Me>(null);
  const [seeding, setSeeding] = useState("");
  const it = useRef<AsyncGenerator<Alert[]> | null>(null);
  const cases = useRef<Record<string, string>>({});
  const seq = useRef(0);
  const opener = useRef<HTMLElement | null>(null);
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = rows;

  // first page of the current search; later pages come from the same generator
  const load = useCallback(async (f: Filters, sort: Sort) => {
    const mine = ++seq.current;
    const gen = pages<Alert>(listPath(f, sort), (p) => {
      if (mine !== seq.current) return;
      setMeta({total: p.total, all: p.all, demoN: p.demo, assignees: p.assignees ?? []});
      setMore(p.next != null);
    });
    try {
      const [first, invs] = await Promise.all([gen.next(), api("/v2/investigations").catch(() => [])]);
      if (mine !== seq.current) return;
      cases.current = caseMap(invs);
      it.current = gen;
      setRows(((first.value || []) as Alert[]).map((a) => toRow(a, cases.current)));
      setState("ready");
    } catch (e) { if (mine === seq.current) setState({error: fail(e)}); }
  }, []);
  useEffect(() => { const t = setTimeout(() => load(f, sort), f.q !== "" ? 250 : 0); return () => clearTimeout(t); }, [f, sort, load]);
  useEffect(() => { if (getKey()) api("/v2/whoami").then(setMe, () => setMe(null)); }, []); // a new key remounts the section
  useEffect(() => { setOpenId(hashId()); }, [route]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    const gen = it.current, mine = seq.current;
    if (!gen) return;
    setLoadingMore(true);
    try {
      const next = await gen.next();
      if (mine !== seq.current) return;
      setRows((r) => appendRows(r, ((next.value || []) as Alert[]).map((a) => toRow(a, cases.current))));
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
    history.replaceState(null, "", "#/alerts/" + enc(id));
    setOpenId(id);
  };
  const close = useCallback(() => {
    if (location.hash.startsWith("#/alerts/")) history.replaceState(null, "", "#/alerts");
    setOpenId(null);
  }, []);
  const changed = (a: Alert) => { setOpened(a); setRows((r) => r.map((x) => (x.id === a.alert_id ? toRow(a, cases.current) : x))); };
  const set = (k: keyof Filters) => (v: string) => setF((x) => ({...x, [k]: v}));
  const inCase = (id: string) => cases.current[id] ?? "";

  const seed = async () => {
    try { await replayMule((i, n) => setSeeding(`Replaying ${i} of ${n}…`)); setSeeding(""); await load(f, sort); } catch (e) { toast(fail(e)); setSeeding(""); }
  };
  const shown = rows.length;
  const allSel = shown > 0 && rows.every((r) => sel.has(r.id));
  const ids = [...sel];

  return (
    <section className="card" aria-labelledby="al-h">
      <div className="card-h"><h2 id="al-h">Alerts</h2>
        <button className="btn" type="button" id="al-refresh" onClick={() => load(f, sort)}>Refresh</button>
        <button className="btn primary" type="button" id="al-case" disabled={!sel.size} onClick={() => setDialog(ids)}>{sel.size ? `Create investigation (${sel.size})` : "Create investigation"}</button></div>
      {meta.demoN > 0 && <div className="banner demo" role="note" id="al-demo"><b>Demonstration data</b><span><span id="al-demo-n">{meta.demoN === meta.total ? `All ${fmt(meta.total)} matching alerts are` : `${fmt(meta.demoN)} of ${fmt(meta.total)} matching alerts are`}</span> marked Demo: opened by
        demo replays and fictional fixtures through /api/v2/assess on this demo-mode instance, not from a bank's payments. Alerts from the signed webhook are never marked.</span></div>}
      <div className="toolbar" role="search">
        <label className="field grow">Search<input id="al-q" type="search" placeholder="Alert, account, transaction, typology, assignee" value={f.q} onChange={(e) => set("q")(e.target.value)} /></label>
        <Pick id="al-band" label="Risk band" any="Any band" value={f.band} vals={BANDS} onChange={set("band")} />
        <Pick id="al-status" label="Decision status" any="Any status" value={f.status} vals={STATUSES} show={words} onChange={set("status")} />
        <Pick id="al-state" label="Work state" any="Any state" value={f.state} vals={STATES} show={words} onChange={set("state")} />
        <Pick id="al-prio" label="Priority" any="Any priority" value={f.prio} vals={[...PRIOS, "none"]} onChange={set("prio")} />
        <label className="field">Assignee<select id="al-assignee" value={f.assignee} onChange={(e) => set("assignee")(e.target.value)}>
          <option value="">Any assignee</option><option value="unassigned">Unassigned</option>{meta.assignees.map((x) => <option key={x} value={x}>{x}</option>)}</select></label>
      </div>
      {s.isDemo && state === "ready" && meta.all === 0 && <div id="al-seedbox" className="banner"><span>No alert yet. Replay the fictional mule fixture (12 victims pay one mule, who forwards to a collector)
        through <span className="mono">/api/v2/assess</span> to open demonstration alerts.</span><button className="btn primary" type="button" id="al-seed" disabled={!!seeding} onClick={seed}>{seeding || "Load demonstration alerts"}</button></div>}
      <div className="table-wrap al-table" id="al-table">
        {typeof state === "object" ? <div className="banner err" role="alert">{state.error}</div> : state === "loading" ? <p className="muted" role="status">Loading…</p> : (
          <table>
            <caption className="sr">Alerts, {meta.total} matching</caption>
            <thead><tr><th scope="col"><input type="checkbox" id="al-all" aria-label="Select all loaded alerts" checked={allSel}
              onChange={(e) => setSel((x) => { const n = new Set(x); rows.forEach((r) => (e.target.checked ? n.add(r.id) : n.delete(r.id))); return n; })} /></th>
              {COLS.map(([k, label]) => <th key={k} scope="col" className={k === "score" ? "r" : undefined} aria-sort={sort.key === k ? (sort.dir > 0 ? "ascending" : "descending") : "none"}>
                <button type="button" data-sort={k} onClick={() => setSort((c) => nextSort(c, k))}>{label}</button></th>)}</tr></thead>
            <tbody>{shown ? rows.map((r) => (
              <tr key={r.id} className={sel.has(r.id) ? "sel" : undefined} data-id={r.id}>
                <td data-label="Select"><input type="checkbox" data-pick={r.id} aria-label={`Select ${r.id}`} checked={sel.has(r.id)}
                  onChange={(e) => setSel((x) => { const n = new Set(x); if (e.target.checked) n.add(r.id); else n.delete(r.id); return n; })} /></td>
                <td data-label="Alert"><button className="link-btn" type="button" data-open={r.id} onClick={(e) => open(r.id, e.currentTarget)}>{r.id}</button>
                  {r.a.demo && <> <span className="pill p-demo plain" title="Demonstration data">Demo</span></>}
                  {inCase(r.id) && <> <span className="pill plain small" title="In investigation">{inCase(r.id)}</span></>}</td>
                <td className="r" data-label="Risk"><span className="num">{r.score ?? "n/a"}</span> <Band band={r.band} /></td>
                <td data-label="Source">{r.source}</td>
                <td data-label="Typology">{r.typology || <span className="muted">none</span>}</td>
                <td className="mono" data-label="Entity">{r.entity} <NetLink bank={r.a.payment?.to_bank} account={r.a.payment?.to_account} short /></td>
                <td data-label="Transaction"><a className="mono" href={`#/transactions/${enc(r.txn)}`}>{r.txn}</a></td>
                <td className="mono" data-label="Time (UTC)">{r.time}</td>
                <td data-label="Assignee">{r.assignee || <span className="muted">unassigned</span>}</td>
                <td data-label="Status"><StatusCell status={r.status} state={r.state} /></td>
                <td data-label="Priority"><PrioPill p={r.prio} /></td></tr>))
              : <tr><td colSpan={COLS.length + 1} className="empty">{meta.all ? "No alert matches these filters." : "The review desk holds no alert yet."}</td></tr>}</tbody>
          </table>)}
      </div>
      <div className="pager" id="al-pager">
        <span>{meta.total ? `${shown} of ${fmt(meta.total)} loaded` : "0 alerts"} {meta.total !== meta.all ? `(filtered from ${fmt(meta.all)})` : ""}</span>
        <span className="sp">{sel.size} selected</span>
        {more && <button className="btn" type="button" id="al-more" disabled={loadingMore} onClick={loadMore}>{loadingMore ? "Loading…" : "Load more"}</button>}
      </div>
      <p className="src">Source: GET /api/v2/alerts (the review desk; with Redis also live:alerts; searched, sorted and paged by the server) and GET /api/v2/investigations.
        Risk is the display score derived from the decision, not a probability. Triage changes the workflow fields only; an alert's decision status changes only
        through review (POST /api/v2/alerts/{"{id}"}/review).</p>
      {openId && opened && opened.alert_id === openId && (
        <AlertDrawer key={openId} alert={opened} me={me} people={s.demoAnalysts.filter((x) => x.role === "analyst" || x.role === "supervisor")} caseId={inCase(openId)} returnTo={opener}
          onChange={changed} onClose={close} onInvestigate={() => { const id = openId; close(); setSel(new Set([id])); setDialog([id]); }} />)}
      {dialog && <CaseDialog ids={dialog} onClose={() => setDialog(null)} onDone={() => { setSel(new Set()); load(f, sort); }} />}
    </section>
  );
}
