// Copilot client: POST /api/v2/ai/copilot streamed through fetch() and a ReadableStream reader, the turn model the panel renders, the
// citation links and the page context. Model text is data: it is only ever shown as React text, never as HTML.
import {getKey, nonce} from "./api";
import {createStore} from "./store";
import {decode, sseParser} from "./sse";
import type {Route} from "./router";

export type Statement = {id: string; type: string; text: string; sources: string[]};
export type ToolStep = {id: string; name: string; args: unknown; ok?: boolean; summary?: string};
export type Status = "streaming" | "done" | "cancelled" | "failed" | "not_configured" | "limited";
export type Turn = {
  id: number; question: string; status: Status;
  meta?: {provider: string; model: string}; text: string; tools: ToolStep[]; statements: Statement[];
  usage?: {input_tokens: number; output_tokens: number; tool_calls: number}; dropped?: number; error?: string;
};
export type Context = {page: string; selection?: {kind: string; id: string}};

export const NOT_CONFIGURED = "AI is not configured. An administrator must add provider keys.";
const MESSAGES: Record<string, string> = {
  not_configured: NOT_CONFIGURED,
  ai_budget_exhausted: "The daily AI token budget is used up. Try again tomorrow or ask an administrator to raise it.",
  ai_rate_limited: "The AI provider is rate limiting requests. Wait a minute and ask again.",
  ai_unavailable: "No AI provider answered. Try again shortly.",
  ai_refused: "The model declined to answer this question.",
  ai_timeout: "The AI provider took too long to answer.",
  max_tokens: "The answer was cut off at the model's output limit. Ask a narrower question.",
  turn_budget: "This question used up its token allowance before an answer was ready. Ask a narrower question.",
  round_limit: "The copilot reached its step limit without an answer. Ask a narrower question.",
};
/** Plain-language text for an error kind; an unknown kind shows the server's own message. */
export const explain = (kind: string, message?: string) => MESSAGES[kind] ?? (message || "The copilot failed.");

/** Applies one decoded SSE event to a turn (pure; the panel renders the result). */
export function applyEvent(t: Turn, name: string, d: Record<string, any>): Turn {
  switch (name) {
    case "meta": return {...t, meta: {provider: String(d.provider ?? ""), model: String(d.model ?? "")}};
    case "delta": return {...t, text: t.text + String(d.text ?? "")};
    case "tool_call": return {...t, tools: [...t.tools, {id: String(d.id), name: String(d.name ?? ""), args: d.args}]};
    case "tool_result": return {...t, tools: t.tools.map((s) => (s.id === String(d.id) ? {...s, ok: d.ok === true, summary: String(d.summary ?? "")} : s))};
    case "statement": return {...t, statements: [...t.statements, {id: String(d.id), type: String(d.type), text: String(d.text ?? ""), sources: Array.isArray(d.sources) ? d.sources.map(String) : []}]};
    case "usage": return {...t, usage: {input_tokens: Number(d.input_tokens) || 0, output_tokens: Number(d.output_tokens) || 0, tool_calls: Number(d.tool_calls) || 0}};
    case "done": return {...t, status: "done", dropped: Number(d.statements_dropped) || 0};
    case "error": return {...t, status: d.kind === "not_configured" ? "not_configured" : /budget|rate_limited/.test(String(d.kind)) ? "limited" : "failed", error: explain(String(d.kind), String(d.message ?? ""))};
    default: return t;
  }
}

export const TYPES: Record<string, string> = {observed_fact: "Fact", model_output: "Model output", interpretation: "Interpretation", recommendation: "Recommendation", rule_finding: "Rule finding"};

/** Citations of a turn: each distinct source once, numbered in order of first use. */
export function numbered(statements: Statement[]): {list: string[]; of: (s: Statement) => number[]} {
  const list: string[] = [];
  for (const s of statements) for (const x of s.sources) if (!list.includes(x)) list.push(x);
  return {list, of: (s) => s.sources.map((x) => list.indexOf(x) + 1)};
}

const enc = encodeURIComponent;
/**
 * What a cited source is and where it lives. A source is an id the model's own reads returned (an alert, case or payment id) or
 * `GET <path>` for a whole read; ledger entries are "ledger #N". Unknown shapes get a plain label and no link.
 */
export function citation(src: string, caseId = ""): {label: string; href: string | null} {
  const get = /^GET (\/v2\/[^?]*)/.exec(src);
  if (get) {
    const seg = get[1].split("/").filter(Boolean); // v2, kind, id, ...
    if (seg[1] === "alerts" && seg[2]) return {label: `alert ${seg[2]}`, href: `#/alerts/${enc(seg[2])}`};
    if (seg[1] === "transactions" && seg[2]) return {label: `payment ${seg[2]}`, href: `#/transactions/${enc(seg[2])}`};
    if (seg[1] === "investigations" && seg[2]) return {label: `case ${seg[2]}`, href: `#/investigations/${enc(seg[2])}`};
    if (seg[1] === "evidence" && seg[3]) return {label: `file ${seg[3].slice(0, 12)}…`, href: caseId ? `#/investigations/${enc(caseId)}` : null};
    if (seg[1] === "audit") return {label: "audit ledger", href: caseId ? `#/investigations/${enc(caseId)}` : "#/investigations"};
    return {label: src, href: null};
  }
  const led = /^ledger(?:\s*(?:#|seq)\s*|[-:\s]+)(\d+)$/i.exec(src);
  if (led) return {label: `ledger #${led[1]}`, href: `#/investigations${caseId ? "/" + enc(caseId) : ""}?focus=${enc("ledger-" + led[1])}`};
  if (/^(INV|CASE)-/.test(src)) return {label: `case ${src}`, href: `#/investigations/${enc(src)}`};
  if (/^A\d+$/.test(src)) return {label: `alert ${src}`, href: `#/alerts/${enc(src)}`};
  // payment ids as /v2/transactions/{id} returns them: a live event "ev-<n>" or a demo-stream "D-<16 hex>"; any other token is a plain label
  if (/^(ev-[\w.:-]{1,125}|D-[0-9a-f]{16})$/.test(src)) return {label: `payment ${src}`, href: `#/transactions/${enc(src)}`};
  return {label: src.slice(0, 60), href: null};
}

const SELECTION: Record<string, string> = {alerts: "alert", transactions: "transaction", investigations: "case", assistant: "case", reports: "case"};
/** The page and selection the question is about, from the route (`#/alerts/A00001` -> page alerts, selection alert A00001). */
export function contextOf(r: Pick<Route, "id" | "params" | "query">): Context {
  const page = (r.id || "dashboard").slice(0, 64);
  const id = r.params[0] || r.query.get("case") || "";
  const kind = SELECTION[r.id];
  return kind && id && id.length <= 128 ? {page, selection: {kind, id}} : {page};
}

export type Chat = {open: boolean; conversationId: string | null; turns: Turn[]};
export const chat = createStore<Chat>({open: false, conversationId: null, turns: []});
const patch = (p: Partial<Chat>) => chat.set({...chat.get(), ...p});
const update = (id: number, f: (t: Turn) => Turn) => patch({turns: chat.get().turns.map((t) => (t.id === id ? f(t) : t))});

export const setOpen = (open: boolean) => patch({open});
let controller: AbortController | null = null;
export const busy = () => controller !== null;
/** Stops the running answer (aborts the fetch); what has streamed so far stays on screen. */
export const cancel = () => controller?.abort();
/** A new conversation: the next question starts without the earlier ones. */
export function reset() { cancel(); patch({conversationId: null, turns: []}); }

type Failure = {status: Status; error: string};
async function refusal(r: Response): Promise<Failure> {
  let body: any = null;
  try { body = JSON.parse(await r.text()); } catch { /* not JSON */ }
  const code = body?.code ?? (body?.ai === "not_configured" ? "not_configured" : "");
  if (r.status === 503 && code === "not_configured") return {status: "not_configured", error: NOT_CONFIGURED};
  if (r.status === 429) return {status: "limited", error: code ? explain(code) : "Too many requests: wait a few seconds and ask again."};
  if (r.status === 401) return {status: "failed", error: "Sign-in needed: choose an analyst key."};
  if (r.status === 404) { patch({conversationId: null}); return {status: "failed", error: "That conversation has expired or is not yours. Ask again to start a new one."}; }
  const d = body?.detail;
  return {status: "failed", error: code ? explain(code, typeof d === "string" ? d : "") : `Request failed with ${r.status}${typeof d === "string" ? ": " + d : ""}.`};
}

/** Streams one answer and calls `on` with each decoded event. Resolves false when the server refused before streaming. */
export async function stream(body: unknown, signal: AbortSignal, on: (name: string, d: Record<string, any>) => void): Promise<Failure | null> {
  const headers: Record<string, string> = {accept: "text/event-stream", "content-type": "application/json", "X-Nonce": nonce()};
  const key = getKey();
  if (key) headers["X-Analyst-Key"] = key;
  const r = await fetch("/api/v2/ai/copilot", {method: "POST", headers, body: JSON.stringify(body), signal, credentials: "same-origin"});
  if (!r.ok || !r.body) return r.ok ? {status: "failed", error: "The server sent no stream."} : refusal(r);
  const parser = sseParser((e) => { const d = decode(e); if (d) on(d.name, d.data); });
  const reader = r.body.getReader(), dec = new TextDecoder();
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    parser.push(dec.decode(value, {stream: true}));
  }
  parser.push(dec.decode());
  parser.end();
  return null;
}

/** Asks one question: adds the turn, streams into it, keeps the conversation id for follow-ups. */
export async function ask(message: string, context: Context): Promise<void> {
  const q = message.trim();
  if (!q || controller) return;
  const c = new AbortController();
  controller = c;
  const id = Date.now() + Math.random();
  patch({turns: [...chat.get().turns, {id, question: q, status: "streaming", text: "", tools: [], statements: []}]});
  const cid = chat.get().conversationId;
  try {
    const fail = await stream({message: q, context, ...(cid ? {conversation_id: cid} : {})}, c.signal, (name, d) => {
      if ((name === "meta" || name === "done") && typeof d.conversation_id === "string") patch({conversationId: d.conversation_id});
      update(id, (t) => applyEvent(t, name, d));
    });
    if (fail) update(id, (t) => ({...t, ...fail}));
    else update(id, (t) => (t.status === "streaming" ? {...t, status: "failed", error: "The answer ended before it was complete."} : t));
  } catch (e) {
    update(id, c.signal.aborted ? (t) => ({...t, status: "cancelled"}) : (t) => ({...t, status: "failed", error: `The server could not be reached (${(e as Error)?.message ?? e}).`}));
  } finally { controller = null; patch({}); }
}
