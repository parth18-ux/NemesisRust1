// Small pieces shared by the investigation list and the case workspace.
import {ApiError} from "../lib/api";
import {SLA_CLS, STAGES, STATUS_CLS, slaOf, stageOf, words, type Inv} from "../lib/cases";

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
