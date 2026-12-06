// Right pane: the numbered sources every figure on the page cites, with the keys read from each file.
import * as facts from "../lib/facts";
import type {Fact} from "../lib/facts";

function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (Array.isArray(x)) for (const y of x) yield* walk(y);
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}
const keys = new Map<string, Set<string>>();
for (const f of walk(Object.values(facts).filter((v) => typeof v !== "function"))) {
  if (!keys.has(f.source)) keys.set(f.source, new Set());
  keys.get(f.source)!.add(f.key);
}
export const MODEL_CARD_CITE = facts.SOURCES.length + 1;

export function Sources() {
  return (
    <aside className="sources" aria-labelledby="sources-h">
      <h2 id="sources-h">Evidence and sources</h2>
      <p className="lead">Every figure on this page is read from these committed files when the page is built, or from this server's API.</p>
      <ol>
        {facts.SOURCES.map((file, i) => (
          <li key={file} id={`src-${i + 1}`}>
            <span className="n">{i + 1}</span><code>{file}</code>
            <div className="keys">{[...(keys.get(file) ?? [])].join(" · ")}</div>
          </li>
        ))}
        <li id={`src-${MODEL_CARD_CITE}`}><span className="n">{MODEL_CARD_CITE}</span><code>GET /api/v2/model-card</code>
          <div className="keys">read live from this server</div></li>
      </ol>
    </aside>
  );
}
