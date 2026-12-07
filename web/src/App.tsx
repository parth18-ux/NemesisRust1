// Shell: skip link, the left nav, the workspace with the instance health chips, the sources panel, and the toast live region.
import {useEffect, useRef, type ComponentType} from "react";
import {useRoute} from "./lib/router";
import {loadSession} from "./lib/session";
import {useStore} from "./lib/store";
import {toastText} from "./lib/toast";
import {theme, applyTheme} from "./lib/theme";
import {Sources} from "./components/Sources";
import {Chips} from "./components/Chips";
import Landing from "./routes/Landing";
import Report from "./routes/Report";
import * as reportFacts from "./lib/reportFacts";

const ROUTES: Record<string, {name: string; Page: ComponentType}> = {"": {name: "Overview", Page: Landing}};
// Pages with their own path (the server serves this one app for each); the rest of the app routes by hash.
const PATHS: Record<string, {name: string; Page: ComponentType}> = {"/report": {name: "Benchmark report", Page: Report}};
export default function App() {
  const route = useRoute();
  const t = useStore(theme);
  const msg = useStore(toastText);
  const main = useRef<HTMLElement>(null);
  useEffect(() => { loadSession(); }, []);
  const onPath = PATHS[location.pathname];
  const r = onPath ?? ROUTES[route.id];
  useEffect(() => { document.title = r && (onPath || route.id) ? `${r.name} · RuseTect` : "RuseTect"; }, [r, route.id, onPath]);

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); main.current?.scrollIntoView(); }}>Skip to content</a>
      <header className="top">
        <a className="brand" href="/">RuseTect</a>
        <span className="crumbs">{r?.name ?? "Not found"}</span>
        <button type="button" className="btn" id="theme" onClick={() => applyTheme(t === "dark" ? "light" : "dark")}>
          {t === "dark" ? "Light theme" : "Dark theme"}</button>
      </header>
      <div className="shell">
        <aside className="side">
          <nav aria-label="Site">
            <span className="group">Overview</span>
            <a href="/#/" aria-current={!onPath && route.id === "" ? "page" : undefined}>Overview</a>
            <span className="group">Work</span>
            <a href="/app">Workspace</a>
            <a href="/investigate">Investigator</a>
            <a href="/console">Live console</a>
            <span className="group">Reference</span>
            <a href="/report" aria-current={onPath ? "page" : undefined}>Benchmark report</a>
            <a href="/docs">API docs</a>
          </nav>
          <p className="side-foot">Decision support for analysts. Nothing here blocks a payment on its own.</p>
        </aside>
        <div className="work">
          <main id="main" tabIndex={-1} ref={main}>
            <div className="chips" role="group" aria-label="Instance status"><Chips /></div>
            {r ? <r.Page /> : <section><h1>Page not found</h1><p><a href="#/">Back to the overview</a></p></section>}
          </main>
          <footer>
            <span>RuseTect · an open source project by Parth Sharma</span>
            <span>Data: IBM AMLworld (synthetic), Feedzai BAF (synthetic). Scam messages are curated synthetic templates. Real deployment needs retraining and validation on a bank's own data.</span>
          </footer>
        </div>
        {onPath ? <Sources mod={reportFacts} list={reportFacts.SOURCES} /> : <Sources />}
      </div>
      <div className="toast" role="status" aria-live="polite">{msg}</div>
    </>
  );
}
