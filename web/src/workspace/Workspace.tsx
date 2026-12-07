// The /app workspace shell: top bar (search, DEMO DATA pill on a demo server), the section nav A to J, the health chips, the
// analyst key, the section itself in <main id="main"> and the sources panel. It keeps the DOM ids the legacy section modules
// use (#main, #scrim, #toast, #nav) and the `/app#/section` hash deep links. Styled by the original tokens and app.css.
import {useEffect, useRef, useState} from "react";
import {useRoute} from "../lib/router";
import {session, loadSession} from "../lib/session";
import {useStore} from "../lib/store";
import {toast, toastText} from "../lib/toast";
import {getKey, setKey} from "../lib/api";
import {Chips} from "../components/Chips";
import {SECTIONS, sectionOf} from "./sections";
import {LegacySection} from "./LegacySection";
import {SourcesPanel} from "./SourcesPanel";

/** Where a top-bar search goes: the payments list filtered by the account text. */
export const searchHash = (q: string) => `#/transactions?${new URLSearchParams({account: q.trim()})}`;

function Who({onChange}: {onChange: () => void}) {
  const s = useStore(session);
  const [key, setK] = useState(getKey());
  const input = useRef<HTMLInputElement>(null);
  const apply = async (k: string) => { setKey(k); setK(k); if (input.current) input.current.value = ''; await loadSession(); onChange(); };
  if (s.isDemo) {
    return (
      <div className="who" id="who"><label htmlFor="who-key">Acting as</label>
        <select id="who-key" value={key} onChange={(e) => { apply(e.target.value); toast(e.target.value ? "Demo analyst key selected" : "Read only"); }}>
          <option value="">no key (read only)</option>
          {s.demoAnalysts.map((a) => <option key={a.key} value={a.key}>{a.analyst} ({a.role})</option>)}
        </select></div>
    );
  }
  return (
    <div className="who" id="who"><label htmlFor="who-key">Analyst key</label>
      <input id="who-key" ref={input} type="password" autoComplete="off" placeholder={key ? "key set for this tab" : "paste key"} size={14} />
      <button className="btn" type="button" onClick={() => apply(input.current?.value.trim() ?? "")}>{key ? "Change" : "Use"}</button>
      {key && <button className="btn" type="button" onClick={() => apply("")}>Clear</button>}
      <span className="small" id="who-me" aria-live="polite">{key ? (s.whoami ? `${s.whoami.analyst} (${s.whoami.role})` : "key not recognised") : ""}</span></div>
  );
}

export default function Workspace() {
  const route = useRoute();
  const s = useStore(session);
  const sec = sectionOf(route.id);
  const main = useRef<HTMLElement>(null);
  const [rev, setRev] = useState(0); // a new key remounts the section, as the old shell re-routed
  const [query, setQuery] = useState("");
  useEffect(() => { loadSession(); }, []);
  useEffect(() => { document.title = `${sec.name} · RuseTect`; }, [sec]);
  // the toast line is #toast, which the legacy modules write to directly; mirror React-side toasts into it
  useEffect(() => {
    const show = () => { const t = document.getElementById("toast"); if (t) t.textContent = toastText.get(); };
    return toastText.subscribe(show);
  }, []);
  useEffect(() => { // narrow screens scroll the section nav sideways: show the current section without moving the page
    const cur = document.querySelector<HTMLElement>("#nav [aria-current]");
    if (cur?.parentElement) cur.parentElement.scrollLeft = cur.offsetLeft - 16;
  }, [sec]);
  const flip = () => { const t = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark"; document.documentElement.setAttribute("data-theme", t); try { localStorage.setItem("rt-theme", t); } catch { /* storage blocked */ } };

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); main.current?.scrollIntoView(); }}>Skip to content</a>
      <header className="top">
        <div className="top-in">
          <a className="brand" href="/">RuseTect</a>
          <nav className="links" aria-label="Site">
            <a href="/#layers">How it works</a><a href="/#session">Session and network</a><a href="/app" aria-current="page">Workspace</a>
            <a href="/investigate">Investigator</a><a href="/report">Benchmark report</a><a href="/docs">API docs</a>
          </nav>
          <div className="top-end">
            <form className="top-search" role="search" onSubmit={(e) => { e.preventDefault(); if (query.trim()) location.hash = searchHash(query); }}>
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search payments by account" aria-label="Search payments by account" />
            </form>
            {s.isDemo && <span className="pill p-demo plain" data-pill="demo" title="Demonstration data: this server runs in demo mode">Demo data</span>}
            <a className="cta-pill" href="/console">Open live console ↗</a>
          </div>
        </div>
      </header>
      <div className="shell ws3">
        <aside className="side" aria-label="Sections">
          <p className="eyebrow">Workspace</p>
          <nav className="nav" id="nav" aria-label="Workspace">
            {SECTIONS.map((x) => (
              <a key={x.id} href={`#/${x.id}`} data-id={x.id} aria-current={x.id === sec.id ? "page" : undefined}><span className="k" aria-hidden="true">{x.k}</span><span>{x.name}</span></a>
            ))}
          </nav>
          <p className="side-foot">Decision support for analysts, part of NEMESIS. Nothing here blocks a payment on its own.</p>
        </aside>
        <div className="main">
          <div className="page-h">
            <h1 id="title">{sec.title}</h1>
            <div className="page-meta">
              <div className="chips" id="chips" role="group" aria-label="Instance status"><Chips demo={false} /></div>
              <Who onChange={() => setRev((r) => r + 1)} />
              <button className="btn icon" id="theme" type="button" aria-label="Switch colour theme" onClick={flip}><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" /></svg></button>
            </div>
          </div>
          <main id="main" tabIndex={-1} ref={main} key={`${sec.id}:${rev}`}>
            {sec.page ? <sec.page /> : <LegacySection file={sec.legacy!} route={route} host={main} />}
          </main>
        </div>
        <SourcesPanel files={sec.sources} facts={sec.facts} live={sec.live} watch={`${sec.id}:${rev}`} />
      </div>
      <div id="scrim" hidden />
      <div id="toast" role="status" aria-live="polite" />
    </>
  );
}
