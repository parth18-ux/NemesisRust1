// Agent investigation runs (AI-05): the run shape, the timeline and the error messages the view shows, the stop rule of the
// auto-advance loop, and the calls. Pure helpers first; model text is only ever shown as React text, never as HTML.
import {api, ApiError} from "./api";
import type {Statement} from "./copilot";

export type Plan = {intent: string; tool: string};
export type Step = {n: number; tool: string; args: Record<string, any> | null; ok: boolean; error?: string; refs: string[]; provider?: string; model?: string; model_version?: string};
export type Request = {method: string; path: string; body: unknown};
export type Checkpoint = {id: string; kind: string; detail: string; status: "pending" | "approved" | "rejected"; request: Request; decided_by: string | null; performed_at?: string | null; performed_by?: string | null};
export type Run = {
  run_id: string; objective: string; case_id: string | null; status: string; created_by: string; created_at: string; updated_at: string;
  plan: Plan[]; steps: Step[]; checkpoints: Checkpoint[]; summary: {statements: Statement[]};
  limits: {max_steps: number; max_tool_calls: number; run_tokens: number; steps_per_advance: number; advance_seconds: number};
  usage: {input_tokens: number; output_tokens: number; model_calls: number; tool_calls: number};
  provenance: Record<string, {ledger_seq: number; output_sha256: string; provider?: string; model?: string; model_version?: string}>; error: string | null;
};
export type Decision = {run_id: string; status: string; checkpoint: Checkpoint; executed: boolean; request: Request | null; note: string};

export const OBJECTIVE_MAX = 2000;
export const READ_ONLY_NOTE = "The agent can only read. It cannot approve, block or release payments, or close cases. Approving a proposal gives you the exact request to perform yourself.";
export const STATUS_LABEL: Record<string, string> = {planned: "Planned", running: "Running", paused: "Paused", awaiting_approval: "Awaiting approval", completed: "Completed", cancelled: "Cancelled", failed: "Failed"};

export const isTerminal = (status: string) => ["completed", "cancelled", "failed"].includes(status);
export const canAdvance = (status: string) => status === "planned" || status === "running";
export const canPause = (status: string) => canAdvance(status) || status === "awaiting_approval";

/** Consecutive "busy" answers after which the auto-advance loop gives up. */
export const MAX_BUSY = 6;
/** Wait before the next try after `n` consecutive 409 lease-busy answers: 1 s, 2 s, 4 s ... at most 15 s. */
export const backoffMs = (n: number) => Math.min(1000 * 2 ** Math.max(0, n - 1), 15000);

/** Why the auto-advance loop stops now, or null to advance again: paused, awaiting approval, a finished run, or too many busy answers. */
export function stopReason(status: string, busy = 0): string | null {
  if (status === "paused") return "Paused: choose Resume to continue.";
  if (status === "awaiting_approval") return "Waiting for a checkpoint decision.";
  if (isTerminal(status)) return null;
  return busy >= MAX_BUSY ? "Another call keeps working on this run; choose Advance to try again." : null;
}
/** Whether the loop should call advance next. */
export const shouldAdvance = (status: string, busy = 0) => canAdvance(status) && stopReason(status, busy) === null;

export type RunError = {kind: "not_configured" | "same_analyst" | "busy" | "budget" | "rate" | "timeout" | "other"; text: string};
/** A message an analyst can act on for each failure the run routes answer. */
export function runError(e: unknown): RunError {
  if (!(e instanceof ApiError)) return {kind: "other", text: String((e as Error)?.message ?? e)};
  if (e.status === 503 && e.code === "not_configured") return {kind: "not_configured", text: "AI is not configured on this server. An administrator must add provider keys."};
  if (e.status === 409 && e.code === "same_analyst") return {kind: "same_analyst", text: "A different analyst must approve: the analyst who created the run cannot approve its proposals. You may reject it."};
  if (e.status === 409) return {kind: e.detail.startsWith("another call is working") ? "busy" : "other", text: e.detail};
  if (e.status === 429 && e.code === "ai_budget_exhausted") return {kind: "budget", text: "The daily AI token budget is used up. Try again tomorrow or ask an administrator to raise it."};
  if (e.status === 429) return {kind: "rate", text: "The AI provider is rate limiting requests. Wait a minute and advance again."};
  if (e.status === 504) return {kind: "timeout", text: "The AI provider took too long to answer. The run is saved: advance it again."};
  return {kind: "other", text: e.explain};
}

export type StepState = "done" | "running" | "pending" | "failed";
export type Item = {key: string; state: StepState; intent: string; tool: string; call: string; step: Step | null};

/** `GET /api/v2/graph` for a read, "propose open_case" for a proposal; the planned tool before a step exists. */
export function callLabel(tool: string, args: Step["args"]): string {
  const path = typeof args?.path === "string" ? args.path : "";
  if (tool === "api_get") return path ? `GET /api${path.startsWith("/") ? "" : "/"}${path}` : "GET";
  if (tool === "propose_action") return `propose ${typeof args?.action === "string" ? args.action : "an action"}`;
  return tool;
}

/**
 * The plan joined with the steps done so far, in order: a plan line with a step is done or failed; the first line without one is
 * running while the run is (and `working` is set or the run is running), the rest pending. Steps beyond the plan follow.
 */
export function timeline(run: Pick<Run, "plan" | "steps" | "status">, working = false): Item[] {
  const live = run.status === "running" || (working && canAdvance(run.status));
  const rows = Math.max(run.plan.length, run.steps.length);
  let marked = false;
  return Array.from({length: rows}, (_, i): Item => {
    const p = run.plan[i], st = run.steps[i] ?? null;
    const tool = st?.tool ?? p?.tool ?? "";
    const state: StepState = st ? (st.ok ? "done" : "failed") : live && !marked ? (marked = true, "running") : "pending";
    return {key: `${i}`, state, intent: p?.intent ?? `Step ${i + 1}`, tool, call: callLabel(tool, st?.args ?? null), step: st};
  });
}

/** The sentence the live region reads out after an update. */
export function announce(run: Run): string {
  const done = run.steps.filter((s) => s.ok).length, failed = run.steps.length - done;
  return `${STATUS_LABEL[run.status] ?? run.status}. ${done} of ${Math.max(run.plan.length, run.steps.length)} steps done${failed ? `, ${failed} failed` : ""}. ${run.checkpoints.filter((c) => c.status === "pending").length} awaiting approval.`;
}

const SEG = "[A-Za-z0-9_.:-]{1,128}";
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** The proposals the server may make (runs.rs `proposal`): open_case, comment and triage. Anything else, payment decisions and approve_close included, is not sent. */
export function allowedProposal(path: string, body: unknown): boolean {
  if (!isPlain(body)) return false;
  const seg = (p: string) => path.match(new RegExp(`^/api/v2/${p}$`))?.[1];
  if (path === "/api/v2/investigations") return true;
  const c = seg(`investigations/(${SEG})/actions`);
  if (c !== undefined) return c !== "." && c !== ".." && body.action === "comment";
  const a = seg(`alerts/(${SEG})/triage`);
  return a !== undefined && a !== "." && a !== "..";
}

/** The path below /api of a proposed request, or null unless it is a POST of a shape the server proposes (the analyst performs only what the server proposes). */
export function performPath(r: Request): string | null {
  return r.method === "POST" && /^\/api\/v2\/[\w\-./:]+$/.test(r.path) && !r.path.includes("..") && !r.path.includes("%") && allowedProposal(r.path, r.body) ? r.path.slice(4) : null;
}

/** "anthropic claude-opus-5-5 (version)" for a provider, model and the version it reported; null when none is known. */
export function modelText(m: {provider?: string; model?: string; model_version?: string} | undefined): string | null {
  if (!m?.provider && !m?.model) return null;
  const v = m.model_version && m.model_version !== m.model ? ` (${m.model_version})` : "";
  return `${m.provider ?? "?"} ${m.model ?? "?"}${v}`;
}
/** What answered, from the response: the plan, each model call that made a step, the summary. Empty when the run has no provenance. */
export function modelRows(run: Pick<Run, "steps" | "provenance">): {label: string; text: string}[] {
  if (!Object.keys(run.provenance).length) return [];
  const rows: {label: string; text: string}[] = [], plan = modelText(run.provenance.plan), sum = modelText(run.provenance.summary);
  if (plan) rows.push({label: "Plan", text: plan});
  const seen = new Set<number>();
  for (const st of run.steps) {
    const t = modelText(st);
    if (t && !seen.has(st.n)) { seen.add(st.n); rows.push({label: `Step ${st.n}`, text: t}); }
  }
  if (sum) rows.push({label: "Summary", text: sum});
  return rows;
}

const enc = encodeURIComponent;
const base = (id: string) => `/v2/ai/runs/${enc(id)}`;
export const createRun = (objective: string, caseId?: string) => api<Run>("/v2/ai/runs", {method: "POST", body: caseId ? {objective, case_id: caseId} : {objective}});
export const getRun = (id: string) => api<Run>(base(id));
export const advanceRun = (id: string) => api<Run>(`${base(id)}/advance`, {method: "POST"});
export const controlRun = (id: string, action: "pause" | "resume" | "cancel") => api<Run>(`${base(id)}/${action}`, {method: "POST"});
export const markPerformed = (id: string, cid: string) => api<Decision>(`${base(id)}/checkpoints/${enc(cid)}/performed`, {method: "POST"});
export const decide = (id: string, cid: string, action: "approve" | "reject") => api<Decision>(`${base(id)}/checkpoints/${enc(cid)}/${action}`, {method: "POST"});
/** Sends an approved request through the normal client: a fresh nonce, the analyst's own key. */
export const perform = (r: Request) => {
  const path = performPath(r);
  if (!path) throw new Error("This request is not one the page will send. Copy it and check it first.");
  return api<any>(path, {method: "POST", body: r.body});
};
