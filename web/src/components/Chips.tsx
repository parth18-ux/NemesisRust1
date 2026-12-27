// Instance status from GET /api/health: three lights (ready, store, drift) and, one click away, the signing key, version, commit and
// the served models' sha256 (short, with copy). On a public demo server also the demo chip. Shared by the landing page and /app.
import {lights, type Light} from "../lib/lights";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {toast} from "../lib/toast";

const short = (h: string) => String(h).slice(0, 12);
const Status = ({id, l}: {id: string; l: Light}) => <span className="chip" data-chip={id} data-light={l.state} title={l.why}><span className={`dot ${l.state}`} />{l.text}</span>;

/** `demo` false leaves the demo chip out, for a page that shows the DEMO DATA pill in its top bar. */
export function Chips({demo = true}: {demo?: boolean}) {
  const s = useStore(session);
  const h = s.health;
  if (!h) return s.healthError ? <Status id="ready" l={{state: "bad", text: "health unavailable", why: s.healthError}} /> : null;
  const l = lights(h);
  const copy = async (text: string, what: string) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast(`Could not copy ${what}`); }
  };
  return (
    <>
      <Status id="ready" l={l.ready} />
      <Status id="store" l={l.store} />
      <Status id="drift" l={l.drift} />
      <details className="models" data-chip="models" onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.open = false; }}>
        <summary className="chip">Build and models</summary>
        <div>
          <p><Status id="signing" l={l.signing} /></p>
          <p className="chip"><span data-chip="version">v{h.version ?? "?"}</span> · <span data-chip="commit">commit {h.commit ? short(h.commit) : "n/a"}</span></p>
          <ul>
            {Object.entries(h.models_sha256 ?? {}).map(([file, sha]) => {
              const name = file.split("/").pop()!;
              return (
                <li key={file}><span className="mono">{name}</span> <code title={sha}>{short(sha)}</code>
                  <button type="button" className="copy" onClick={() => copy(sha, `${name} hash`)} aria-label={`Copy the sha256 of ${file}`}>copy</button></li>
              );
            })}
          </ul>
        </div>
      </details>
      {demo && s.isDemo && <span className="chip demo" data-chip="demo">public demo</span>}
    </>
  );
}
