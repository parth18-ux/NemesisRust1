// Small pieces shared by the investigation list and the case workspace.
import {ApiError} from "../lib/api";
import {COMMENT_MAX, PRIOS, SLA_CLS, SLA_MAX, STAGES, STATUS_CLS, slaOf, stageOf, words, type Inv} from "../lib/cases";
import {session, useMe} from "../lib/session";
import {useStore} from "../lib/store";

export const fail = (e: unknown) => (e instanceof ApiError ? e.explain : String((e as Error)?.message ?? e));
export const StatusPill = ({s}: {s: string}) => <span className={`pill ${STATUS_CLS[s] ?? ""}`}>{words(s)}</span>;
const PRIO: Record<string, string> = {critical: "p-bad", high: "p-warn", medium: "p-info", low: ""};
export const PrioPill = ({p}: {p?: string}) => (p ? <span className={`pill ${PRIO[p] ?? ""}`}>{p}</span> : <span className="muted">none</span>);
export function SlaPill({c}: {c: Inv}) {
  const s = slaOf(c);
  return <span className={`pill ${SLA_CLS[s.state]}`} title={`SLA due ${c.sla_due ?? "not set"}`}>{s.label}</span>;
}
export function Progress({c}: {c: Inv}) {
  const i = stageOf(c.status);
  return <span className="prog" title={`Stage ${i} of ${STAGES.length}: ${words(c.status)}`}>
    <progress className="shap stage" max={STAGES.length} value={i} aria-label={`Stage ${i} of ${STAGES.length}: ${words(c.status)}`} /><span className="small muted">{i}/{STAGES.length}</span></span>;
}

/** The fields both create-investigation dialogs send (read by `createBody`), within the server's limits. */
export function CaseFields({title}: {title?: string}) {
  const s = useStore(session), me = useMe();
  // the server lets an analyst take work only themselves; a supervisor gives it to any analyst or supervisor
  const people = s.demoAnalysts.filter((k) => (me?.role === "analyst" ? k.analyst === me.analyst : k.role === "analyst" || k.role === "supervisor"));
  return <>
    <label className="field">Title<input name="title" type="text" required maxLength={200} defaultValue={title} /></label>
    <label className="field">Priority<select name="priority" defaultValue="medium">{PRIOS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
    <label className="field">Assignee (optional; giving it to someone else needs a supervisor)
      {people.length ? <select name="assignee" defaultValue=""><option value="">unassigned</option>{people.map((p) => <option key={p.analyst} value={p.analyst}>{p.analyst} ({p.role})</option>)}</select>
        : <input name="assignee" type="text" maxLength={128} placeholder="analyst id" />}</label>
    <label className="field">SLA hours from now (optional, at most {SLA_MAX}; empty uses the default for the priority)<input name="sla_hours" type="text" inputMode="decimal" placeholder="desk default" /></label>
    <label className="field">Summary (optional, at most {COMMENT_MAX} characters)<textarea name="summary" maxLength={COMMENT_MAX} rows={3} /></label>
  </>;
}
