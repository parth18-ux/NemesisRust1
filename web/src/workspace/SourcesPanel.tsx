// Right pane. A React section lists the result files it cites (numbered, with the keys read from each); a legacy section lists
// the source captions it drew into #main, since its modules cite their endpoint under each figure.
import {useEffect, useMemo, useState} from "react";
import type {Fact} from "../lib/facts";
import * as o from "../lib/opsFacts";

function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (Array.isArray(x)) for (const y of x) yield* walk(y);
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}
const SLOT = "rt-sources", COLUMN = "(min-width:1600px)"; // the width where app.css gives the panel its own column
const OPS_FACTS = [o.restored, o.rolledBack, o.rehearsal, o.loadTest, o.livePath, o.exceptions];
const OPS_LIVE = "GET /api/health, /api/v2/drift, /api/v2/live, /api/v2/dashboard?bucket=day";
/** Result file -> the keys read from it (array positions shown as #). */
function keysOf(facts: unknown) {
  const keys = new Map<string, Set<string>>();
  for (const f of walk(facts)) {
    if (!keys.has(f.source)) keys.set(f.source, new Set());
    keys.get(f.source)!.add(f.key.replace(/\.\d+\./g, ".#.").replace(/\.\d+$/, ".#"));
  }
  return keys;
}

/** The text of each distinct `.src` caption in #main, as the legacy modules draw them. */
function captions(): string[] {
  const t = [...document.querySelectorAll("#main .src")].map((e) => (e.textContent ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
  return [...new Set(t)].map((s) => (s.length > 200 ? s.slice(0, 197) + "…" : s));
}

/** Whether the panel shows, and what it lists for a section without result files. Open by default only where it has its own column. */
export function useSources({sources: files}: {sources?: string[]}, watch: string) {
  const [caps, setCaps] = useState<string[]>([]);
  const [open, setOpen] = useState(() => { try { const s = localStorage.getItem(SLOT); if (s) return s === "open"; } catch { /* storage blocked */ } return matchMedia(COLUMN).matches; });
  useEffect(() => {
    if (files) return;
    const main = document.getElementById("main");
    if (!main) return;
    const read = () => setCaps((old) => { const now = captions(); return now.join("\n") === old.join("\n") ? old : now; }); // the shell re-renders only on a change
    read();
    const mo = new MutationObserver(read);
    mo.observe(main, {childList: true, subtree: true});
    return () => mo.disconnect();
  }, [files, watch]);
  // a followed citation opens the panel (without changing the saved choice) and shows its entry; the address keeps the page's route
  useEffect(() => {
    const cite = (e: MouseEvent) => {
      const href = (e.target as Element).closest?.('a[href^="#src-"]')?.getAttribute("href");
      if (href) { e.preventDefault(); setOpen(true); setTimeout(() => {
        const li = document.querySelector<HTMLElement>(href);
        if (li) { li.tabIndex = -1; li.focus({preventScroll: true}); li.scrollIntoView({block: "center"}); }
      }, 0); }
    };
    document.addEventListener("click", cite);
    return () => document.removeEventListener("click", cite);
  }, []);
  const toggle = () => {
    try { localStorage.setItem(SLOT, open ? "closed" : "open"); } catch { /* storage blocked */ }
    setOpen(!open);
    // below the content the panel opens out of view
    if (!open && !matchMedia(COLUMN).matches) setTimeout(() => document.getElementById("sources")?.scrollIntoView({block: "nearest"}), 0);
  };
  return {open, toggle, caps, count: files ? files.length + 1 : caps.length};
}
type Src = ReturnType<typeof useSources>;

export const SourcesToggle = ({src}: {src: Src}) => (
  <button type="button" className="btn" id="sources-toggle" aria-expanded={src.open} aria-controls="sources" onClick={src.toggle}>Sources <span className="cnt">{src.count}</span></button>);

export function SourcesPanel({src, files, facts = OPS_FACTS, live = OPS_LIVE}: {src: Src; files?: string[]; facts?: unknown; live?: string}) {
  const keys = useMemo(() => keysOf(facts), [facts]);
  const {caps} = src;
  return (
    <aside className="sources-panel" id="sources" aria-labelledby="sources-h" hidden={!src.open}>
      <h2 id="sources-h">Evidence and sources</h2>
      {files ? <>
        <p className="lead">Figures on this page are read from these committed files when the page is built, or from this server's API.</p>
        <ol>
          {files.map((file, i) => (
            <li key={file} id={`src-${i + 1}`}><span className="n">{i + 1}</span><code>{file}</code>
              <div className="keys">{[...(keys.get(file) ?? [])].join(" · ")}</div></li>
          ))}
          <li><span className="n">{files.length + 1}</span><code>{live}</code><div className="keys">read live from this server</div></li>
        </ol>
      </> : <>
        <p className="lead">Where the figures on this page come from.</p>
        {caps.length ? <ol>{caps.map((c, i) => <li key={c}><span className="n">{i + 1}</span><span className="cap">{c}</span></li>)}</ol> : <p className="lead">No source caption on the page yet.</p>}
      </>}
    </aside>
  );
}
