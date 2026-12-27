// The landing page (/) and the benchmark report (/report): the site's menu, the page and the sources panel, shut until a citation or the
// Sources button opens it. The workspace (/app) has its own shell, with the same menu.
import {useEffect, useRef, type ComponentType} from "react";
import {useRoute} from "./lib/router";
import {loadSession, session} from "./lib/session";
import {useStore} from "./lib/store";
import {toastText} from "./lib/toast";
import {Brand, MenuButton, Side, SkipLink, TabBar, ThemeButton, useMenu} from "./components/Shell";
import {SourcesPanel, SourcesToggle, useSources} from "./components/SourcesPanel";
import {Chips} from "./components/Chips";
import Landing from "./routes/Landing";
import Report from "./routes/Report";
import * as landingFacts from "./lib/facts";
import * as reportFacts from "./lib/reportFacts";

type Page = {id: string; name: string; Page: ComponentType; sources: string[]; facts: unknown; live: string};
const data = (mod: object) => Object.values(mod).filter((v) => typeof v !== "function");
const OVERVIEW: Page = {id: "overview", name: "Overview", Page: Landing, sources: landingFacts.SOURCES, facts: data(landingFacts), live: "GET /api/v2/model-card, GET /api/health"};
// Pages with their own path (the server serves this one app for each); the rest of the app routes by hash.
const PATHS: Record<string, Page> = {"/report": {id: "report", name: "Benchmark report", Page: Report, sources: reportFacts.SOURCES, facts: data(reportFacts), live: "GET /api/health"}};
export default function App() {
  const route = useRoute();
  const msg = useStore(toastText), {isDemo} = useStore(session);
  const main = useRef<HTMLElement>(null);
  const menu = useMenu(route, main);
  const r = PATHS[location.pathname] ?? (route.id === "" ? OVERVIEW : null);
  const src = useSources({sources: r?.sources}, r?.id ?? "", false);
  useEffect(() => { loadSession(); }, []);
  useEffect(() => { document.title = r === OVERVIEW ? "RuseTect" : `${r?.name ?? "Page not found"} · RuseTect`; }, [r]);
  // a link to a part of the page (/#layers) is followed once the page is drawn
  useEffect(() => { if (/^#[\w-]+$/.test(location.hash)) document.getElementById(location.hash.slice(1))?.scrollIntoView(); }, []);

  return (
    <>
      <SkipLink main={main} />
      <header className="top">
        <MenuButton menu={menu} /><Brand />
        <div className="top-end">
          {isDemo && <span className="pill p-demo plain" data-chip="demo" title="Demonstration data: this server runs in demo mode">Demo data</span>}
          {r && <SourcesToggle src={src} />}
          <ThemeButton />
        </div>
      </header>
      <div className={`shell ${src.open ? "with-sources" : ""}`}>
        <Side menu={menu} current={r?.id ?? ""} app="/app" />
        <div className="work" inert={menu.open}>
          <main id="main" tabIndex={-1} ref={main}>
            {r ? <r.Page /> : <section><h1>Page not found</h1><p><a href="/">Back to the overview</a></p></section>}
          </main>
          <footer>
            <div className="chips" role="group" aria-label="Instance status"><Chips /></div>
            <span>RuseTect · a research project by Parth Sharma</span>
            <span>Data: IBM AMLworld (synthetic), Feedzai BAF (synthetic). Scam messages are curated synthetic templates. Real deployment needs retraining and validation on a bank's own data.</span>
          </footer>
        </div>
        {r && <SourcesPanel src={src} files={r.sources} facts={r.facts} live={r.live} />}
      </div>
      <TabBar current="" app="/app" />
      <div className="toast" role="status" aria-live="polite">{msg}</div>
    </>
  );
}
