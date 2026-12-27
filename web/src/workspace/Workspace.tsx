// The /app workspace shell: the top bar (brand, account search, Ask Copilot, the DEMO DATA pill on a demo server, the analyst key,
// theme), the section nav, the page header (title, instance status, sources toggle), the section itself in <main id="main"> and
// the sources panel. It keeps the DOM ids the sections use (#main, #scrim, #toast, #nav) and the `/app#/section` hash deep links.
// Up to 1100px the nav opens from #menu. Styled by tokens.css and app.css.
import {useCallback, useEffect, useRef, useState} from "react";
import {useRoute} from "../lib/router";
import {session, loadSession} from "../lib/session";
import {useStore} from "../lib/store";
import {toast, toastText} from "../lib/toast";
import {getKey, setKey} from "../lib/api";
import {flipTheme} from "../lib/theme";
import {Chips} from "../components/Chips";
import {ErrorBoundary, Reload} from "../components/States";
import {GROUPS, SECTIONS, sectionOf} from "./sections";
import {SourcesPanel, SourcesToggle, useSources} from "./SourcesPanel";
import {AskCopilotButton, CopilotHost} from "./Copilot";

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
  const me = key ? (s.whoami ? `${s.whoami.analyst} (${s.whoami.role})` : "key not recognised") : "";
  return (
    <div className="who" id="who"><label htmlFor="who-key">Analyst key</label>
      <input id="who-key" ref={input} type="password" autoComplete="off" placeholder={key ? "key set for this tab" : "paste key"} size={14} />
      <button className="btn" type="button" onClick={() => apply(input.current?.value.trim() ?? "")}>{key ? "Change" : "Use"}</button>
      {key && <button className="btn" type="button" onClick={() => apply("")}>Clear</button>}
      <span className="small" id="who-me" aria-live="polite" title={me}>{me}</span></div>
  );
}

export default function Workspace() {
  const route = useRoute();
  const s = useStore(session);
  const sec = sectionOf(route.id);
  const main = useRef<HTMLElement>(null), menuBtn = useRef<HTMLButtonElement>(null), nav = useRef<HTMLElement>(null);
  const [rev, setRev] = useState(0); // a new key or a Retry remounts the section, so it loads again
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState(false);
  const src = useSources(sec, `${sec.id}:${rev}`);
  const reload = useCallback(() => { setRev((r) => r + 1); setTimeout(() => main.current?.focus(), 0); }, []);
  useEffect(() => { loadSession(); }, []);
  useEffect(() => { document.title = `${sec.name} · RuseTect`; }, [sec]);
  // mirror React-side toasts into the #toast line
  useEffect(() => {
    const show = () => { const t = document.getElementById("toast"); if (t) t.textContent = toastText.get(); };
    return toastText.subscribe(show);
  }, []);
  const toMain = useRef(false);
  const choose = () => { toMain.current = true; setMenu(false); };
  useEffect(() => { if (menu) choose(); }, [route]); // eslint-disable-line react-hooks/exhaustive-deps -- any new route closes the menu, a link or the Back button
  useEffect(() => { // the open menu takes the focus and gives it back, or passes it to the chosen section; Escape and a wide window close it
    if (!menu) { if (toMain.current) { toMain.current = false; main.current?.focus(); } return; }
    nav.current?.querySelector<HTMLElement>("[aria-current]")?.focus();
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") { setMenu(false); menuBtn.current?.focus(); } };
    const wide = matchMedia("(min-width:1101px)"), close = () => setMenu(false); // the width where app.css shows the side again
    document.addEventListener("keydown", k); wide.addEventListener("change", close);
    return () => { document.removeEventListener("keydown", k); wide.removeEventListener("change", close); };
  }, [menu]);

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); main.current?.scrollIntoView(); }}>Skip to content</a>
      <header className="top">
        <button type="button" className="btn icon" id="menu" ref={menuBtn} aria-label="Sections" aria-expanded={menu} aria-controls="side" onClick={() => setMenu(!menu)}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" /></svg></button>
        <a className="brand" href="/">RuseTect</a>
        <form className="top-search" role="search" onSubmit={(e) => { e.preventDefault(); if (query.trim()) location.hash = searchHash(query); }}>
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search payments by account" aria-label="Search payments by account" />
        </form>
        <div className="top-end">
          {s.isDemo && <span className="pill p-demo plain" data-pill="demo" title="Demonstration data: this server runs in demo mode">Demo data</span>}
          <Who onChange={() => setRev((r) => r + 1)} />
          <AskCopilotButton />
          <button className="btn icon" id="theme" type="button" aria-label="Switch colour theme" onClick={flipTheme}><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" /></svg></button>
        </div>
      </header>
      <div className={`shell ${src.open ? "with-sources" : ""}`}>
        <aside className={`side ${menu ? "open" : ""}`} id="side" aria-label="Sections" ref={nav}>
          <nav className="nav" id="nav" aria-label="Workspace">
            {GROUPS.map((g) => <div key={g} role="group" aria-labelledby={`nav-${g}`}><p className="nav-g" id={`nav-${g}`}>{g}</p>
              {SECTIONS.filter((x) => x.group === g).map((x) => (
                <a key={x.id} href={`#/${x.id}`} data-id={x.id} aria-current={x.id === sec.id ? "page" : undefined} onClick={menu && x.id === sec.id ? choose : undefined}>{x.name}</a>))}</div>)}
          </nav>
          <div className="side-foot">
            <nav className="links" aria-label="Site">
              <a href="/#layers">How it works</a><a href="/#session">Session and network</a><a href="/report">Benchmark report</a><a href="/docs">API docs</a>
            </nav>
            <p>Decision support for analysts, part of NEMESIS. Nothing here blocks a payment on its own.</p>
          </div>
        </aside>
        {menu && <div className="nav-scrim" onClick={() => setMenu(false)} />}
        <div className="main" inert={menu}>
          <div className="page-h">
            <h1 id="title">{sec.title}</h1>
            <div className="chips" id="chips" role="group" aria-label="Instance status"><Chips demo={false} /></div>
            <div className="page-act"><div id="page-act" /><SourcesToggle src={src} /></div>
          </div>
          <main id="main" tabIndex={-1} ref={main} key={`${sec.id}:${rev}`}>
            <Reload.Provider value={reload}><ErrorBoundary at={route}><sec.page /></ErrorBoundary></Reload.Provider>
          </main>
        </div>
        <SourcesPanel src={src} files={sec.sources} facts={sec.facts} live={sec.live} />
      </div>
      <CopilotHost />
      <div id="scrim" hidden />
      <div id="toast" role="status" aria-live="polite" />
    </>
  );
}
