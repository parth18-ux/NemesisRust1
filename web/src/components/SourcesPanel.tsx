// The sources panel of every page. A page with result files lists them (numbered, with what each holds and the fields read from it);
// any other lists the source captions in its #main, each under the name of the panel it belongs to.
import {useEffect, useMemo, useState} from "react";
import type {Fact} from "../lib/facts";
import * as o from "../lib/opsFacts";
import {sourceName} from "../lib/sourceNames";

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

export type Caption = {where: string; text: string};
const clean = (e: Element | null | undefined) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();
/** Each distinct `.src` caption in #main with the heading of its panel. Pages hide these captions; the panel is where they are read. */
function captions(): Caption[] {
  const out = new Map<string, Caption>();
  for (const e of document.querySelectorAll("#main .src")) {
    const text = clean(e).replace(/^source: /i, "");
    const box = e.closest("article,section,dialog,.sect,.card");
    const where = clean(box?.querySelector("h2,h3") ?? document.getElementById("title"));
    if (text && !out.has(where + text)) out.set(where + text, {where, text});
  }
  return [...out.values()];
}

/** Whether the panel shows, and what it lists for a section without result files. Open by default only where it has its own column, and
    never on a page that is read, not worked in (`column` false). */
export function useSources({sources: files}: {sources?: string[]}, watch: string, column = true) {
  const [caps, setCaps] = useState<Caption[]>([]);
  const [open, setOpen] = useState(() => { if (!column) return false; try { const s = localStorage.getItem(SLOT); if (s) return s === "open"; } catch { /* storage blocked */ } return matchMedia(COLUMN).matches; });
  useEffect(() => {
    if (files) return;
    const main = document.getElementById("main");
    if (!main) return;
    const read = () => setCaps((old) => { const now = captions(); return JSON.stringify(now) === JSON.stringify(old) ? old : now; }); // the shell re-renders only on a change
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
    if (column) try { localStorage.setItem(SLOT, open ? "closed" : "open"); } catch { /* storage blocked */ }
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
    <aside className="sources-panel sources" id="sources" aria-labelledby="sources-h" hidden={!src.open}>
      <h2 id="sources-h">Evidence and sources</h2>
      {files ? <>
        <p className="lead">Figures on this page are read from these committed files when the page is built, or from this server's API.</p>
        <ol>
          {files.map((file, i) => (
            <li key={file} id={`src-${i + 1}`}><span className="n">{i + 1}</span>{sourceName(file) && <b>{sourceName(file)}</b>}<code>{file}</code>
              {keys.has(file) && <details><summary>Fields read</summary><div className="keys">{[...keys.get(file)!].join(" · ")}</div></details>}</li>
          ))}
          <li id={`src-${files.length + 1}`}><span className="n">{files.length + 1}</span><b>Read live from this server</b><code>{live}</code></li>
        </ol>
      </> : <>
        <p className="lead">Where the figures on this page come from.</p>
        {caps.length ? <ol>{caps.map((c, i) => <li key={c.where + c.text}><span className="n">{i + 1}</span><b>{c.where}</b><span className="cap">{c.text}</span></li>)}</ol> : <p className="lead">No source caption on the page yet.</p>}
      </>}
    </aside>
  );
}
