// Evidence pack of one alert: view it, verify its Ed25519 signature with the server, download it or its STR draft. Every request
// goes through api(), so the analyst key is sent. "Verified" shows only when POST /v2/verify answers valid: true.
import {useState} from "react";
import {ApiError} from "../lib/api";
import {fetchDownload, fetchPack, refusedNote, saveJson, verifyPack} from "../lib/alerts";

type Out = {kind: "busy" | "ok" | "err" | "note" | "pack"; text?: string; pack?: any} | null;
const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
const short = (h: unknown) => String(h).slice(0, 16) + "…";

export function PackView({id, pack}: {id: string; pack: any}) {
  const refused = refusedNote(pack);
  return (<>
    {refused && <p className="msg err" role="alert">{refused}</p>}
    <details open><summary className="small">Evidence pack {id} (pack hash <span className="mono">{short(pack.pack_hash)}</span>)</summary>
      <pre className="json">{JSON.stringify(pack, null, 2)}</pre></details>
  </>);
}

export function Evidence({id}: {id: string}) {
  const [out, setOut] = useState<Out>(null);
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<Out>, prefix = "") => async () => {
    setBusy(true);
    try { setOut(await f()); } catch (e) { setOut({kind: "err", text: prefix + fail(e)}); } finally { setBusy(false); }
  };
  const verify = run(async () => {
    setOut({kind: "busy"});
    const {pack, valid} = await verifyPack(id);
    const s = pack.signature || {};
    return valid ? {kind: "ok", text: `POST /api/v2/verify accepted the ${s.alg} signature (key ${s.key_id}) over pack hash ${short(pack.pack_hash)}. ${refusedNote(pack) || ""}`}
      : {kind: "err", text: "POST /api/v2/verify answered valid: false for this pack."};
  }, "Not verified: ");
  const view = run(async () => ({kind: "pack", pack: await fetchPack(id)}));
  const dl = (kind: "evidence" | "str") => run(async () => {
    saveJson(`${kind === "str" ? "str-draft" : "evidence"}-${id}.json`, await fetchDownload(id, kind));
    return {kind: "note", text: `Downloaded ${kind === "str" ? "the STR draft" : "the evidence pack"} of ${id}.`};
  });
  return (
    <li className="ev-row" data-ev={id} data-focus={`pack-${id}`}>
      <span className="mono">{id}</span>
      <span className="ev-btns">
        <button className="btn" type="button" data-ev-view disabled={busy} onClick={view}>View pack</button>
        <button className="btn" type="button" data-ev-verify disabled={busy} onClick={verify}>Verify signature</button>
        <button className="btn" type="button" data-ev-dl="evidence" disabled={busy} onClick={dl("evidence")}>Download</button>
        <button className="btn" type="button" data-ev-dl="str" disabled={busy} onClick={dl("str")}>STR draft</button>
      </span>
      <div className="ev-out" role="status" aria-live="polite">
        {out?.kind === "busy" && <span className="muted">Checking…</span>}
        {out?.kind === "ok" && <p className="msg ok"><b>Verified</b>: {out.text}</p>}
        {out?.kind === "err" && <p className="msg err" role="alert">{out.text?.startsWith("POST") ? <><b>Not verified</b>: {out.text}</> : out.text}</p>}
        {out?.kind === "note" && <span className="small muted">{out.text}</span>}
        {out?.kind === "pack" && <PackView id={id} pack={out.pack} />}
      </div>
    </li>
  );
}
