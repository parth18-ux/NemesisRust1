// Instance status from GET /api/health: one light in view (ready) and, one click away, the store, drift and signing key with what each
// means, the version, commit and the served models' sha256 (short, with copy). The control names how many of them need a look. In the
// page header of /app and the foot of the other pages.
import {lights, type Light} from "../lib/lights";
import {session} from "../lib/session";
import {useStore} from "../lib/store";
import {toast} from "../lib/toast";

const short = (h: string) => String(h).slice(0, 12);
const Status = ({id, l}: {id: string; l: Light}) => <span className="chip" data-chip={id} data-light={l.state} title={l.why}><span className={`dot ${l.state}`} />{l.text}</span>;

export function Chips() {
  const s = useStore(session);
  const h = s.health;
  if (!h) return s.healthError ? <Status id="ready" l={{state: "bad", text: "health unavailable", why: s.healthError}} /> : null;
  const l = lights(h), more = [["store", l.store], ["drift", l.drift], ["signing", l.signing]] as const;
  const look = more.filter(([, x]) => x.state === "warn" || x.state === "bad"), worst = look.some(([, x]) => x.state === "bad") ? "bad" : "warn";
  const copy = async (text: string, what: string) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast(`Could not copy ${what}`); }
  };
  return (
    <>
      <Status id="ready" l={l.ready} />
      <details className="models" data-chip="models" onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.open = false; }}>
        <summary className="chip">{look.length ? <><span className={`dot ${worst}`} />{look.length} to check</> : "This server"}</summary>
        <div>
          <ul>{more.map(([id, x]) => <li key={id}><Status id={id} l={x} /><p>{x.why}</p></li>)}</ul>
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
    </>
  );
}
