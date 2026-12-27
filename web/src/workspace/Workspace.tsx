// The /app workspace shell: the top bar (brand, account search, Ask Copilot, the DEMO DATA pill on a demo server, the analyst key,
// theme), the menu every page shares (components/Shell.tsx), the page header (title, instance status, sources toggle), the section
// itself in <main id="main"> and the sources panel. It keeps the DOM ids the sections use (#main, #scrim, #toast, #nav) and the
// `/app#/section` hash deep links. Styled by assets/tokens.css (with shared.css) and assets/app.css.
import {useCallback, useEffect, useRef, useState} from "react";
import {useRoute} from "../lib/router";
import {flushSync} from "react-dom";
import {session, loadSession} from "../lib/session";
import {useStore} from "../lib/store";
import {toast, toastText} from "../lib/toast";
import {getKey, setKey} from "../lib/api";
import {Chips} from "../components/Chips";
import {ErrorBoundary, Reload} from "../components/States";
import {Brand, MenuButton, Side, SkipLink, TabBar, ThemeButton, useMenu} from "../components/Shell";
import {SourcesPanel, SourcesToggle, useSources} from "../components/SourcesPanel";
import {sectionOf} from "./sections";
import {AskCopilotButton, CopilotHost} from "./Copilot";

/** Where a top-bar search goes: the payments list filtered by the account text. */
export const searchHash = (q: string) => `#/transactions?${new URLSearchParams({account: q.trim()})}`;

function Who({onChange}: {onChange: () => void}) {
  const s = useStore(session);
  const [key, setK] = useState(getKey());
  const input = useRef<HTMLInputElement>(null);
  const apply = async (k: string) => { setKey(k); setK(k); if (input.current) input.current.value = ''; await loadSession(); flushSync(onChange); }; // at once: never the new name on the old section, where a click would be lost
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
  const main = useRef<HTMLElement>(null);
  const menu = useMenu(route, main);
  const [rev, setRev] = useState(0); // a new key or a Retry remounts the section, so it loads again
  const [query, setQuery] = useState("");
  const src = useSources(sec, `${sec.id}:${rev}`);
  const reload = useCallback(() => { setRev((r) => r + 1); setTimeout(() => main.current?.focus(), 0); }, []);
  useEffect(() => { loadSession(); }, []);
  useEffect(() => { document.title = `${sec.name} · RuseTect`; }, [sec]);
  // mirror React-side toasts into the #toast line
  useEffect(() => {
    const show = () => { const t = document.getElementById("toast"); if (t) t.textContent = toastText.get(); };
    return toastText.subscribe(show);
  }, []);

  return (
    <>
      <SkipLink main={main} />
      <header className="top">
        <MenuButton menu={menu} /><Brand />
        <form className="top-search" role="search" onSubmit={(e) => { e.preventDefault(); if (query.trim()) location.hash = searchHash(query); }}>
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search payments by account" aria-label="Search payments by account" />
        </form>
        <div className="top-end">
          {s.isDemo && <span className="pill p-demo plain" data-pill="demo" title="Demonstration data: this server runs in demo mode">Demo data</span>}
          <Who onChange={() => setRev((r) => r + 1)} />
          <AskCopilotButton />
          <ThemeButton />
        </div>
      </header>
      <div className={`shell ${src.open ? "with-sources" : ""}`}>
        <Side menu={menu} current={sec.id} />
        <div className="main" inert={menu.open}>
          <div className="page-h">
            <h1 id="title">{sec.title}</h1>
            <div className="chips" id="chips" role="group" aria-label="Instance status"><Chips /></div>
            <div className="page-act"><div id="page-act" /><SourcesToggle src={src} /></div>
          </div>
          <main id="main" tabIndex={-1} ref={main} key={`${sec.id}:${rev}`}>
            <Reload.Provider value={reload}><ErrorBoundary at={route}><sec.page /></ErrorBoundary></Reload.Provider>
          </main>
        </div>
        <SourcesPanel src={src} files={sec.sources} facts={sec.facts} live={sec.live} />
      </div>
      <TabBar current={sec.id} />
      <CopilotHost />
      <div id="scrim" hidden />
      <div id="toast" role="status" aria-live="polite" />
    </>
  );
}
