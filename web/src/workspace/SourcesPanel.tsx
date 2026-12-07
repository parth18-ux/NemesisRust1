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

export function SourcesPanel({files, watch, facts = OPS_FACTS, live = OPS_LIVE}: {files?: string[]; watch: unknown; facts?: unknown; live?: string}) {
  const keys = useMemo(() => keysOf(facts), [facts]);
  const [caps, setCaps] = useState<string[]>([]);
  useEffect(() => {
    if (files) return;
    const main = document.getElementById("main");
    if (!main) return;
    const read = () => setCaps(captions());
    read();
    const mo = new MutationObserver(read);
    mo.observe(main, {childList: true, subtree: true});
    return () => mo.disconnect();
  }, [files, watch]);
  return (
    <aside className="sources-panel" aria-labelledby="sources-h">
      <h2 id="sources-h">Evidence and sources</h2>
      {files ? <>
        <p className="lead">Each figure on this page is read from these committed files when the page is built, or from this server's API; the caption under it names the file.</p>
        <ol>
          {files.map((file, i) => (
            <li key={file} id={`src-${i + 1}`}><span className="n">{i + 1}</span><code>{file}</code>
              <div className="keys">{[...(keys.get(file) ?? [])].join(" · ")}</div></li>
          ))}
          <li><span className="n">{files.length + 1}</span><code>{live}</code><div className="keys">read live from this server</div></li>
        </ol>
      </> : <>
        <p className="lead">The figures in this section cite their source in the caption under them; the same captions are listed here.</p>
        {caps.length ? <ol>{caps.map((c, i) => <li key={c}><span className="n">{i + 1}</span><span className="cap">{c}</span></li>)}</ol> : <p className="lead">No source caption on the page yet.</p>}
      </>}
    </aside>
  );
}
