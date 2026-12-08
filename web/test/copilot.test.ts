import {describe, it, expect, beforeEach, vi} from "vitest";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import "./setup";
import {setKey} from "../src/lib/api";
import {ask, applyEvent, cancel, chat, citation, contextOf, numbered, reset, NOT_CONFIGURED, type Turn} from "../src/lib/copilot";
import {TurnView} from "../src/workspace/Copilot";

const sse = (events: Array<[string, unknown]>) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
const reply = (body: string | ReadableStream, status = 200, type = "text/event-stream") => new Response(body, {status, headers: {"content-type": type}});
const sent: Array<{url: string; headers: Record<string, string>; body: any}> = [];
const next: Array<(signal: AbortSignal) => Response | Promise<Response>> = [];
beforeEach(() => {
  reset(); sent.length = 0; next.length = 0; setKey("");
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    sent.push({url, headers: init.headers, body: JSON.parse(init.body)});
    return next.shift()!(init.signal);
  }) as any;
});

const ANSWER = sse([
  ["meta", {run_id: "r", conversation_id: "c1", provider: "anthropic", model: "claude-opus-5-5", model_version: "m", task: "copilot"}],
  ["tool_call", {id: "t1", name: "api_get", args: {path: "/v2/alerts/A00001/evidence"}}],
  ["tool_result", {id: "t1", ok: true, summary: "GET /v2/alerts/A00001/evidence: HTTP 200, 120 bytes", refs: ["A00001", "ev-9"]}],
  ["delta", {text: "The payment was held "}], ["delta", {text: "for three reasons."}],
  ["statement", {id: "s1", type: "observed_fact", text: "Sent to a new payee.", sources: ["ev-9"]}],
  ["statement", {id: "s2", type: "model_output", text: "Scored <b>0.91</b>.", sources: ["A00001", "ev-9"]}],
  ["statement", {id: "s3", type: "recommendation", text: "Call the customer.", sources: ["ledger #12"]}],
  ["usage", {input_tokens: 100, output_tokens: 20, tool_calls: 1}],
  ["done", {ledger_seq: 12, output_sha256: "x", conversation_id: "c1", statements: 3, statements_dropped: 1}],
]);

const ctx = {page: "alerts", selection: {kind: "alert", id: "A00001"}};
const html = (t: Turn) => renderToStaticMarkup(createElement(TurnView, {t, caseId: ""}));

describe("a streamed answer", () => {
  it("fills the turn event by event, even when the bytes arrive in small pieces", async () => {
    const enc = new TextEncoder();
    next.push(() => reply(new ReadableStream({start(c) { for (let i = 0; i < ANSWER.length; i += 7) c.enqueue(enc.encode(ANSWER.slice(i, i + 7))); c.close(); }})));
    await ask("Why was it flagged?", ctx);
    const t = chat.get().turns[0];
    expect(t).toMatchObject({status: "done", text: "The payment was held for three reasons.", meta: {provider: "anthropic", model: "claude-opus-5-5"}, dropped: 1,
      usage: {input_tokens: 100, output_tokens: 20, tool_calls: 1}});
    expect(t.statements.map((s) => s.type)).toEqual(["observed_fact", "model_output", "recommendation"]);
    expect(t.tools[0]).toMatchObject({ok: true, summary: expect.stringContaining("HTTP 200")});
    expect(sent[0].url).toBe("/api/v2/ai/copilot");
    expect(sent[0].body).toEqual({message: "Why was it flagged?", context: ctx});
    expect(sent[0].headers["X-Nonce"]).toBeTruthy();
  });

  it("keeps the conversation id for the follow-up and sends the analyst key", async () => {
    setKey("k-1");
    next.push(() => reply(ANSWER), () => reply(ANSWER));
    await ask("one", ctx);
    expect(chat.get().conversationId).toBe("c1");
    await ask("two", ctx);
    expect(sent[1].body.conversation_id).toBe("c1");
    expect(sent[1].headers["X-Analyst-Key"]).toBe("k-1");
    expect(sent[1].headers["X-Nonce"]).not.toBe(sent[0].headers["X-Nonce"]);
    reset();
    expect(chat.get().conversationId).toBeNull();
  });

  it("shows each statement with its type, numbered citations that link to the alert, payment and ledger entry, and never as HTML", async () => {
    next.push(() => reply(ANSWER));
    await ask("q", ctx);
    const t = chat.get().turns[0];
    expect(numbered(t.statements).list).toEqual(["ev-9", "A00001", "ledger #12"]);
    const h = html(t);
    for (const label of [">Fact<", ">Model output<", ">Recommendation<", "What I looked at (1)"]) expect(h).toContain(label);
    expect(h).toContain('href="#/transactions/ev-9"');
    expect(h).toContain('href="#/alerts/A00001"');
    expect(h).toContain('href="#/investigations?focus=ledger-12"');
    expect(h).toContain('aria-label="citation 2"');
    expect(h).toContain("&lt;b&gt;0.91&lt;/b&gt;"); // model text is escaped
    expect(h).not.toContain("<b>0.91");
    expect(h).toContain("1 statement left out");
  });

  it("maps sources to places: alert, case, payment, read path, ledger with a case, and text-only for the unknown", () => {
    expect(citation("A00007").href).toBe("#/alerts/A00007");
    expect(citation("INV-00001").href).toBe("#/investigations/INV-00001");
    expect(citation("GET /v2/alerts/A1/evidence").href).toBe("#/alerts/A1");
    expect(citation("GET /v2/transactions/e1").href).toBe("#/transactions/e1");
    expect(citation("ledger seq 5", "INV-1").href).toBe("#/investigations/INV-1?focus=ledger-5");
    expect(citation("GET /v2/dashboard")).toEqual({label: "GET /v2/dashboard", href: null});
    expect(citation("two words <x>").href).toBeNull();
    expect(citation("D-0123456789abcdef").href).toBe("#/transactions/D-0123456789abcdef");
    expect(citation("GET /v2/transactions/ev-3").label).toBe("payment ev-3");
    expect(citation("risk-score")).toEqual({label: "risk-score", href: null}); // a bare token is not called a payment
  });

  it("builds the context from the route", () => {
    const r = (id: string, params: string[] = [], q = "") => ({id, params, query: new URLSearchParams(q)});
    expect(contextOf(r("alerts", ["A1"]))).toEqual({page: "alerts", selection: {kind: "alert", id: "A1"}});
    expect(contextOf(r("transactions", ["e 1"]))).toEqual({page: "transactions", selection: {kind: "transaction", id: "e 1"}});
    expect(contextOf(r("assistant", [], "case=INV-2"))).toEqual({page: "assistant", selection: {kind: "case", id: "INV-2"}});
    expect(contextOf(r("network"))).toEqual({page: "network"});
    expect(contextOf(r(""))).toEqual({page: "dashboard"});
  });
});

describe("refusals and errors", () => {
  it("503 not_configured says an administrator must add provider keys", async () => {
    next.push(() => reply('{"ai":"not_configured"}', 503, "application/json"));
    await ask("hi", ctx);
    const t = chat.get().turns[0];
    expect(t).toMatchObject({status: "not_configured", error: NOT_CONFIGURED});
    expect(NOT_CONFIGURED).toBe("AI is not configured. An administrator must add provider keys.");
    expect(html(t)).toContain("An administrator must add provider keys");
  });

  it("429 reads as a limit: the budget when the server says so, else the rate limit", async () => {
    next.push(() => reply('{"code":"ai_budget_exhausted","detail":"x"}', 429, "application/json"), () => reply('{"detail":"rate limit: too many requests"}', 429, "application/json"));
    await ask("a", ctx); await ask("b", ctx);
    const [a, b] = chat.get().turns;
    expect([a.status, b.status]).toEqual(["limited", "limited"]);
    expect(a.error).toMatch(/budget is used up/);
    expect(b.error).toMatch(/Too many requests/);
  });

  it("an error event ends the turn with a readable message; a stream that just stops is an error too", async () => {
    next.push(() => reply(sse([["meta", {provider: "p", model: "m", conversation_id: "c"}], ["error", {kind: "ai_unavailable", message: "x"}]])),
      () => reply(sse([["delta", {text: "partial"}]])));
    await ask("a", ctx); await ask("b", ctx);
    const [a, b] = chat.get().turns;
    expect(a).toMatchObject({status: "failed", error: expect.stringContaining("No AI provider answered")});
    expect(b).toMatchObject({status: "failed", text: "partial", error: expect.stringContaining("ended before")});
  });

  it("an expired conversation (404) starts fresh next time; a network failure is reported", async () => {
    next.push(() => reply(ANSWER), () => reply('{"detail":"unknown conversation"}', 404, "application/json"), () => { throw new TypeError("offline"); });
    await ask("a", ctx);
    await ask("b", ctx);
    expect(chat.get().conversationId).toBeNull();
    await ask("c", ctx);
    expect(chat.get().turns[2]).toMatchObject({status: "failed", error: expect.stringContaining("offline")});
    expect(sent[2].body.conversation_id).toBeUndefined();
  });

  it("malformed events are ignored, the rest of the answer still arrives", async () => {
    next.push(() => reply('event: delta\ndata: {oops\n\nevent: nope\ndata: {}\n\n' + sse([["delta", {text: "ok"}], ["done", {conversation_id: "c", statements_dropped: 0}]])));
    await ask("a", ctx);
    expect(chat.get().turns[0]).toMatchObject({status: "done", text: "ok"});
  });
});

describe("cancel", () => {
  it("aborts the request, keeps what streamed and marks the turn stopped", async () => {
    let aborted = false;
    next.push((signal) => reply(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(sse([["delta", {text: "half an answ"}]])));
        signal.addEventListener("abort", () => { aborted = true; c.error(new DOMException("aborted", "AbortError")); });
      }})));
    const p = ask("long", ctx);
    await vi.waitFor(() => expect(chat.get().turns[0]?.text).toBe("half an answ"));
    cancel();
    await p;
    expect(aborted).toBe(true);
    expect(chat.get().turns[0]).toMatchObject({status: "cancelled", text: "half an answ"});
    expect(html(chat.get().turns[0])).toContain("Stopped.");
    next.push(() => reply(ANSWER));
    await ask("again", ctx); // the panel is free to ask again
    expect(chat.get().turns[1].status).toBe("done");
  });
});

describe("applyEvent", () => {
  it("ignores an unknown event and marks a tool result failed when ok is not true", () => {
    const t: Turn = {id: 1, question: "q", status: "streaming", text: "", tools: [{id: "a", name: "api_get", args: {}}], statements: []};
    expect(applyEvent(t, "mystery", {})).toBe(t);
    expect(applyEvent(t, "tool_result", {id: "a", ok: false, summary: "refused"}).tools[0]).toMatchObject({ok: false, summary: "refused"});
  });
});
