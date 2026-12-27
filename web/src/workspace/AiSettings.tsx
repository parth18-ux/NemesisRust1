// Section L, Admin · AI settings: which providers have a key (names only), breaker health, latency, tokens today, the capability
// matrix and routes dropped at start-up (GET /api/v2/ai/status), and the supervisor's route editor (GET/PUT /api/v2/ai/config).
// Keys are server environment variables: this page never shows or accepts one.
import {useCallback, useEffect, useState, type FormEvent} from "react";
import {ApiError, getKey} from "../lib/api";
import {CAPS, getConfig, getStatus, putConfig, saveError, type Config, type Status} from "../lib/aiAdmin";
import {How} from "../components/Answer";
import {ErrorState, Loading} from "../components/States";

const fail = (e: unknown) => (e instanceof ApiError ? (e.status === 503 ? "AI is not configured." : e.status === 403 ? "A supervisor key is needed for this (choose one under Acting as)." : e.explain) : String((e as Error)?.message ?? e));
const yes = (b: boolean) => (b ? <span aria-label="yes">✓</span> : <span aria-label="no" className="muted">no</span>);

/** What uses AI, with the task whose route the server asks for (copilot.rs, runs.rs, reports.rs, evidence_extract.rs). */
const USES = [["Copilot", "reasoning"], ["Agent investigation", "investigation"], ["AI report drafts", "reasoning"], ["Text extraction from evidence files, which also needs its own approval", "multimodal"]] as const;

function Routes({st}: {st: Status}) {
  const [cfg, setCfg] = useState<Config | null | {error: string}>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ok: boolean; text: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    // no key: the server would answer 401 (and the browser log it), so say what is needed instead of asking
    if (!getKey()) { setCfg({error: "Choose a supervisor key (Acting as, above) to read or change the route configuration."}); return; }
    try { const c = await getConfig(); setCfg(c); setDraft(Object.fromEntries(Object.keys(st.profiles).map((p) => [p, (c.routes[p] ?? []).join(", ")]))); }
    catch (e) { setCfg({error: fail(e)}); }
  }, [st.profiles]);
  useEffect(() => { load(); }, [load]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!cfg || "error" in cfg) return;
    setBusy(true); setMsg(null);
    try { const c = await putConfig(cfg.revision, draft); setCfg(c); setMsg({ok: true, text: `Saved as revision ${c.revision}. ${c.note ?? "Stored in Redis."}`}); }
    catch (err) { setMsg({ok: false, text: saveError(err)}); } finally { setBusy(false); }
  };
  return (
    <section className="part" aria-labelledby="ai-routes-h"><div className="card-h"><h2 id="ai-routes-h">Model per task and fallback order</h2></div>
      {cfg === null && <Loading />}
      {cfg && "error" in cfg && <p className="msg err" role="alert" id="ai-cfg-err">{cfg.error}</p>}
      {cfg && !("error" in cfg) && (
        <form onSubmit={save} id="ai-cfg">
          <p className="small muted">Revision <b className="mono" id="ai-rev">{cfg.revision}</b> · {cfg.store}{cfg.persisted ? ", saved" : ", not saved across restarts"}{cfg.note ? ` · ${cfg.note}` : ""}</p>
          <div className="table-wrap"><table><thead><tr><th>Task</th><th>Primary, then fallbacks (provider:model, comma separated)</th></tr></thead>
            <tbody>{Object.entries(st.profiles).map(([p, need]) => (
              <tr key={p}><td><label htmlFor={`ai-r-${p}`}>{p}</label><br /><span className="small muted">needs {need.join(", ") || "nothing"}</span></td>
                <td><input type="text" id={`ai-r-${p}`} className="mono" list="ai-targets" value={draft[p] ?? ""} onChange={(e) => setDraft({...draft, [p]: e.target.value})} placeholder="no route" /></td></tr>))}</tbody></table></div>
          <datalist id="ai-targets">{st.registry.filter((m) => st.providers.includes(m.provider)).map((m) => <option key={`${m.provider}:${m.model}`} value={`${m.provider}:${m.model}`} />)}</datalist>
          <div className="row-btns"><button className="btn primary" type="submit" disabled={busy}>Save routes</button>
            <button className="btn" type="button" onClick={() => { setMsg(null); load(); }}>Reload</button></div>
          {msg && <p className={`msg ${msg.ok ? "ok" : "err"}`} role={msg.ok ? "status" : "alert"} id="ai-save-msg">{msg.text}</p>}
        </form>)}
    </section>
  );
}

export default function AiSettings() {
  const [st, setSt] = useState<Status | null | {error: string}>(null);
  useEffect(() => { let live = true; getStatus().then((s) => live && setSt(s), (e) => live && setSt({error: fail(e)})); return () => { live = false; }; }, []);
  if (st === null) return <Loading rows={6} />;
  if ("error" in st) return <ErrorState what="The AI status could not be loaded." text={st.error} />;
  const names = [...new Set([...st.registry.map((m) => m.provider), ...st.providers])];
  return (
    <>
      <section className="answer" id="ai-state" aria-labelledby="ai-state-h">
        <div className="answer-main"><h2 className="answer-k" id="ai-state-h">AI on this server</h2>
          <p className="answer-v"><b className="words">{st.configured ? "Configured" : "Not configured"}</b></p>
          <p className="answer-n">{st.configured ? "AI is configured. Providers and the model for each task are below." : "AI is not configured. An administrator must add provider keys."} This page never shows or accepts a key; it only shows whether one is set.</p>
          <How label="Where the keys go"><p>Provider keys are server environment variables: <span className="mono">ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, RUSETECT_AI_SELFHOSTED_URL</span>.</p></How></div>
        <div className="answer-side ai-split">
          <div><h3>Works without AI</h3><ul><li>Payment, message and behaviour scoring</li><li>Alerts, cases, evidence packs and reports</li><li>The case narrative, written from fixed templates</li></ul></div>
          <div><h3>{st.configured ? "Uses AI" : "Needs AI, so off now"}</h3><ul>{USES.map(([name, task]) => <li key={name}>{name}{st.configured && !st.routes?.[task]?.length && <b> (off: no model is set for the task “{task}”)</b>}</li>)}</ul></div>
          <p className="small muted">AI can only propose. It never approves, blocks or releases a payment, and never closes a case.</p></div>
      </section>
      <div className="ai-grid">
        <div className="stack">
        <section className="part" aria-labelledby="ai-prov-h"><div className="card-h"><h2 id="ai-prov-h">Providers</h2></div>
          <div className="table-wrap"><table><thead><tr><th>Provider</th><th>Status</th><th>Models</th></tr></thead><tbody>
            {names.map((p) => { const on = st.providers.includes(p); return (
              <tr key={p} data-provider={p}><td>{p}</td><td><span className={`pill plain ${on ? "p-ok" : ""}`}>{on ? "configured" : "not configured"}</span></td>
                <td className="mono small wrap">{st.registry.filter((m) => m.provider === p).map((m) => m.model).join(" · ") || <span className="muted">none</span>}</td></tr>); })}</tbody></table></div>
          {st.errors.length > 0 && <div id="ai-errors"><h3>Routes dropped at start-up</h3><ul>{st.errors.map((e) => <li key={e} className="small mono">{e}</li>)}</ul></div>}
        </section>
        <section className="part" aria-labelledby="ai-use-h"><div className="card-h"><h2 id="ai-use-h">Health and usage today</h2></div>
          {st.tokens_today
            ? <>
              <dl className="kv"><dt>Tokens today</dt><dd className="mono" id="ai-tokens">{st.tokens_today.total} ({st.tokens_today.input} in, {st.tokens_today.output} out) · {st.tokens_today.source}</dd>
                <dt>Daily budget</dt><dd className="mono">{st.budget?.daily_tokens ?? "no cap"}{st.budget?.exhausted ? " · used up" : ""}</dd>
                <dt>Recent calls</dt><dd className="mono">{st.recent_calls ?? 0} · {st.recent_errors ?? 0} errors</dd></dl>
              <div className="table-wrap"><table><thead><tr><th>Route target</th><th>Breaker</th><th>Failures</th></tr></thead><tbody>
                {Object.entries(st.health ?? {}).map(([t, h]) => <tr key={t}><td className="mono small">{t}</td><td>{h.breaker}</td><td className="mono">{h.recent_failures}</td></tr>)}
                {!Object.keys(st.health ?? {}).length && <tr><td colSpan={3} className="muted">No routes in force.</td></tr>}</tbody></table></div>
              <div className="table-wrap"><table><thead><tr><th>Provider</th><th>p50 ms</th><th>p95 ms</th><th>Calls</th></tr></thead><tbody>
                {Object.entries(st.latency_ms ?? {}).map(([p, l]) => <tr key={p}><td>{p}</td><td className="mono">{l.p50}</td><td className="mono">{l.p95}</td><td className="mono">{l.calls}</td></tr>)}
                {!Object.keys(st.latency_ms ?? {}).length && <tr><td colSpan={4} className="muted">No successful calls yet.</td></tr>}</tbody></table></div>
            </>
            : <p className="muted" id="ai-nousage">Not configured: there is no router, so no health, latency or token counts yet.</p>}
        </section>
        </div>
        <div className="stack">
        <Routes st={st} />
        <section className="part" aria-labelledby="ai-cap-h"><div className="card-h"><h2 id="ai-cap-h">Capability matrix</h2></div>
          <div className="table-wrap"><table><thead><tr><th>Model</th>{CAPS.map((c) => <th key={c}>{c.replace(/_/g, " ")}</th>)}</tr></thead><tbody>
            {st.registry.map((m) => <tr key={`${m.provider}:${m.model}`}><td className="mono small">{m.provider}:{m.model}</td>{CAPS.map((c) => <td key={c}>{yes(m.caps?.[c] === true)}</td>)}</tr>)}</tbody></table></div>
          <p className="small muted">A task can only use a model that has the capabilities the task needs.</p>
        </section>
        </div>
      </div>
      <p className="src cap">Source: GET /api/v2/ai/status, GET and PUT /api/v2/ai/config</p>
    </>
  );
}
