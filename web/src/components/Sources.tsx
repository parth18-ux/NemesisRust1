// Right pane: the numbered sources every figure on the page cites, with the keys read from each file.
import * as landing from "../lib/facts";
import type {Fact} from "../lib/facts";

function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (Array.isArray(x)) for (const y of x) yield* walk(y);
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}
const keysOf = (mod: object) => {
  const keys = new Map<string, Set<string>>();
  for (const f of walk(Object.values(mod).filter((v) => typeof v !== "function"))) {
    if (!keys.has(f.source)) keys.set(f.source, new Set());
    keys.get(f.source)!.add(f.key);
  }
  return keys;
};
const LANDING = keysOf(landing);
export const MODEL_CARD_CITE = landing.SOURCES.length + 1;

/** The landing page's sources by default (with the live model card); a page with its own facts module passes it and its list. */
export function Sources({mod, list = landing.SOURCES}: {mod?: object; list?: string[]} = {}) {
  const keys = mod ? keysOf(mod) : LANDING;
  return (
    <aside className="sources" aria-labelledby="sources-h">
      <h2 id="sources-h">Evidence and sources</h2>
      <p className="lead">Every figure on this page is read from these committed files when the page is built, or from this server's API.</p>
      <ol>
        {list.map((file, i) => (
          <li key={file} id={`src-${i + 1}`}>
            <span className="n">{i + 1}</span><code>{file}</code>
            <div className="keys">{[...(keys.get(file) ?? [])].join(" · ")}</div>
          </li>
        ))}
        {!mod && <li id={`src-${MODEL_CARD_CITE}`}><span className="n">{MODEL_CARD_CITE}</span><code>GET /api/v2/model-card</code>
          <div className="keys">read live from this server</div></li>}
      </ol>
    </aside>
  );
}
