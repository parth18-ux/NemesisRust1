// Instance health chips from GET /api/health: ready, store, key, drift, version, commit, the served models' sha256 (short, with
// copy) and, only on a public demo server, the demo chip. Shared by the landing page and the /app workspace.
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {toast} from "../lib/toast";

const short = (h: string) => String(h).slice(0, 12);

/** `demo` false leaves the demo chip out, for a page that shows the DEMO DATA pill in its top bar. */
export function Chips({demo = true}: {demo?: boolean}) {
  const s = useStore(session);
  const h = s.health;
  if (!h) return s.healthError ? <span className="chip" data-chip="ready"><span className="dot bad" />health unavailable</span> : null;
  const copy = async (text: string, what: string) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast(`Could not copy ${what}`); }
  };
  return (
    <>
      <span className="chip" data-chip="ready"><span className={`dot ${h.ready ? "ok" : "bad"}`} />{h.ready ? "ready" : "not ready"}</span>
      <span className="chip" data-chip="store" title="Where decisions are stored">store: {h.store?.kind ?? "n/a"}</span>
      <span className="chip" data-chip="signing" title="Evidence signing key">key {h.signing?.key_id ?? "n/a"}{h.signing?.ephemeral ? " (ephemeral)" : ""}</span>
      <span className="chip" data-chip="drift">drift: {h.drift ?? "n/a"}</span>
      <span className="chip" data-chip="version">v{h.version ?? "?"}</span>
      <span className="chip" data-chip="commit">commit {h.commit ? short(h.commit) : "n/a"}</span>
      {h.models_sha256 && (
        <details className="chip models" data-chip="models">
          <summary>models sha256</summary>
          <ul>
            {Object.entries(h.models_sha256).map(([file, sha]) => {
              const name = file.split("/").pop()!;
              return (
                <li key={file}><span className="mono">{name}</span> <code title={sha}>{short(sha)}</code>
                  <button type="button" className="copy" onClick={() => copy(sha, `${name} hash`)} aria-label={`Copy the sha256 of ${file}`}>copy</button></li>
              );
            })}
          </ul>
        </details>
      )}
      {demo && s.isDemo && <span className="chip demo" data-chip="demo">public demo</span>}
    </>
  );
}
