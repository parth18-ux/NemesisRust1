// AI report drafts (docs/AI.md section 8): the shapes, who may do what, the uploads the AI read, the messages for each refusal, and the
// calls. Pure helpers first; model text is only ever shown as React text, never as HTML.
import {api, ApiError} from "./api";
import {enc, type Me} from "./cases";

export type Statement = {id: string; type: string; text: string; sources: string[]; edited_by_human: boolean; edits: {by: string; at: string}[]};
export type Provenance = {
  provider?: string; model?: string; model_version?: string; config_rev?: number; fallback_from?: string | null; generated_at?: string; ruleset?: string;
  evidence_packs?: {alert_id: string; pack_hash: string | null}[]; case_ledger_seqs?: number[]; models_sha256?: Record<string, string>; sources_read?: string[];
  uploads?: string[]; uploads_read?: string[]; usage?: {input_tokens: number; output_tokens: number; reads: number}; ai_output?: {ledger_seq: number; output_sha256: string};
};
export type Report = {
  report_id: string; case_id: string; kind: string; status: string; banner: string | null; created_by: string; created_at: string; updated_at: string; editors: string[];
  sections: {title: string; statements: Statement[]}[]; contradictions: {id: string; text: string; sources: string[]}[];
  missing_information: {id: string; text: string; model_stated?: boolean}[]; statements_dropped: number; provenance: Provenance;
  review: {action: string; by: string; at: string}[]; approved_by: string | null; approved_at: string | null; ledger: {seq: number; action: string; by: string; at: string}[];
};
export type Summary = Pick<Report, "report_id" | "kind" | "status" | "created_by" | "created_at" | "updated_at" | "approved_by">;
/** GET /v2/ai/reports?case_id=: newest first; `more` when the server cut the list, `ai_uploads` when uploads may be sent to an AI provider. */
export type ReportList = {reports: Summary[]; more: boolean; ai_uploads: boolean};

export const KINDS: [string, string][] = [["case_summary", "Case summary"], ["str_draft", "STR draft (suspicious transaction report)"], ["executive_summary", "Executive summary"], ["timeline", "Timeline"]];
export const kindOf = (k: string) => KINDS.find((x) => x[0] === k)?.[1] ?? k;
/** Label and pill class per status. */
export const STATUS: Record<string, [string, string]> = {draft: ["Draft", "p-info"], pending_approval: ["Waiting for approval", "p-warn"], approved: ["Approved", "p-ok"]};
export const REVIEWED: Record<string, string> = {request_approval: "asked for approval", approve: "approved", reject: "rejected, back to draft"};

export const canWrite = (role: string) => role === "analyst" || role === "supervisor";

/** What this person may do now, and why not. An unknown identity leaves the role and the maker-checker rule to the server. */
export function gate(r: Pick<Report, "status" | "created_by" | "editors">, me: Me) {
  const role = !me || canWrite(me.role), author = !me || r.created_by === me.analyst, edited = !!me && r.editors.includes(me.analyst);
  const draft = r.status === "draft", pending = r.status === "pending_approval";
  const why = pending && me && author ? "You drafted this report, so you cannot approve or reject it. Another analyst or a supervisor must do it."
    : pending && edited ? "You edited this report, so you cannot approve or reject it. Another analyst or a supervisor must do it."
      : draft && !author ? `Only the author, ${r.created_by}, can ask for approval.` : "";
  return {edit: role && draft, request: role && draft && author, decide: role && pending && !(me && author) && !edited, why};
}

/** The server's limits for one save: bytes per statement (after trimming) and statements. */
export const TEXT_MAX = 2000, EDITS_MAX = 50;
export const bytes = (s: string) => new TextEncoder().encode(s.trim()).length;
/** The changed statements to send, and what stops the save ("" when nothing does). */
export function editsOf(r: Pick<Report, "sections">, drafts: Record<string, string>): {edits: {id: string; text: string}[]; error: string} {
  const edits = r.sections.flatMap((s) => s.statements).filter((s) => s.id in drafts && drafts[s.id].trim() !== s.text).map((s) => ({id: s.id, text: drafts[s.id].trim()}));
  const bad = edits.find((e) => !e.text || bytes(e.text) > TEXT_MAX);
  return {edits, error: bad ? `Statement ${bad.id} is ${bad.text ? "too long" : "empty"}.` : edits.length > EDITS_MAX ? `At most ${EDITS_MAX} statements can be saved at once.` : ""};
}

/** The files in the provenance: those the AI read (`other`: not linked to this case) and the case's files that it did not. `read` null: an older report, for which that was not recorded. */
export function uploadGroups(p: Provenance): {read: {sha: string; other: boolean}[] | null; unread: string[]} {
  const mine = p.uploads ?? [], read = p.uploads_read;
  return {read: read?.map((sha) => ({sha, other: !mine.includes(sha)})) ?? null, unread: mine.filter((x) => !read?.includes(x))};
}

export const AI_OFF = "AI is not configured on this server, so no report can be drafted. An administrator must add a provider for the reasoning route.";
const MESSAGES: Record<string, string> = {
  not_configured: AI_OFF,
  copilot_busy: "You already have two AI tasks running. Wait until one of them has finished, then try again.",
  ai_budget_exhausted: "The daily AI token budget is used up. Try again tomorrow or ask an administrator to raise it.",
  ai_rate_limited: "The AI provider is limiting requests. Wait a minute and try again.",
  ai_unavailable: "No AI provider answered. Try again shortly.",
  ai_timeout: "The AI provider took too long to answer, so no report was drafted. Try again.",
  ai_refused: "The AI declined to draft this report. Try another kind of report, or write it yourself.",
  ai_provider_auth: "The AI provider refused this server's key. An administrator must check it.",
  max_tokens: "The draft was cut off at the AI's output limit, so it was not kept. Try a shorter kind of report, such as the executive summary.",
  report_budget: "Reading this case used up the tokens allowed for one report, so nothing was drafted. Try a shorter kind of report.",
  round_limit: "The AI reached its step limit without a draft. Try again, or try another kind of report.",
  same_analyst: "You drafted or edited this report, so you cannot approve or reject it. Another analyst or a supervisor must do it.",
  not_author: "Only the author of the report can ask for its approval.",
  stale_report: "This report was changed after you opened it, so nothing was changed. The current version is shown now: read it again before you go on.",
};
/** `kind`: "off" AI is not set up, "gone" no such report; `unsure`: the server may have finished the work although no answer came. */
export function aiReportError(e: unknown): {kind: "off" | "gone" | "error"; text: string; unsure: boolean} {
  const say = (text: string, kind: "off" | "gone" | "error" = "error", unsure = false) => ({kind, text, unsure});
  if (!(e instanceof ApiError)) return say(String((e as Error)?.message ?? e));
  if (e.code && MESSAGES[e.code]) return say(MESSAGES[e.code], e.code === "not_configured" ? "off" : "error");
  if (e.status === 0 || e.status === 504 || (e.status === 502 && !e.code)) return say("No answer came back in time. The server may still have finished the work.", "error", true);
  if (e.status === 404) return say(e.detail === "unknown investigation" ? "This server no longer holds this case." : e.detail.startsWith("unknown statement") ? "A statement you edited is not in this report." : "This report was not found. It may have expired, or the link is wrong.", e.detail === "unknown report" ? "gone" : "error");
  if (e.status === 403) return say("AI reports need an analyst or supervisor key.");
  if (e.status === 409 && /another call is working/.test(e.detail)) return say("Someone else is changing this report right now. Try again in a moment.");
  return say(e.explain);
}

const base = (id: string) => `/v2/ai/reports/${enc(id)}`;
const act = (id: string, action: string, body?: unknown) => api<Report>(`${base(id)}/${action}`, {method: "POST", body});
export const listReports = (caseId: string) => api<ReportList>(`/v2/ai/reports?case_id=${enc(caseId)}`);
export const draftReport = (caseId: string, kind: string) => api<Report>("/v2/ai/reports", {method: "POST", body: {case_id: caseId, kind}});
export const getReport = (id: string) => api<Report>(base(id));
export const requestApproval = (id: string) => act(id, "request_approval");
/** An edit or a decision names the version it was made on, so a report changed since is refused instead of overwritten or approved unseen. */
export const saveEdits = (r: Report, edits: {id: string; text: string}[]) => api<Report>(base(r.report_id), {method: "PUT", body: {edits, expected_updated_at: r.updated_at}});
export const decide = (r: Report, action: "approve" | "reject") => act(r.report_id, action, {expected_updated_at: r.updated_at});
export const exportReport = (id: string, format: "json" | "md") => api<Blob>(`${base(id)}/export?format=${format}`, {blob: true});
export const reportHref = (caseId: string, id: string) => `#/reports/${enc(caseId)}?ai=${enc(id)}`;
