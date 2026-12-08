import {describe, it, expect, beforeEach} from "vitest";
import {renderToStaticMarkup} from "react-dom/server";
import {createElement} from "react";
import "./setup";
import {reply, reset, calls} from "./setup";
import {ApiError, api} from "../src/lib/api";
import {
  MAX_BUSY, announce, backoffMs, callLabel, canAdvance, createRun, decide, markPerformed, modelRows, performPath, perform, runError, shouldAdvance, stopReason, timeline, type Run,
} from "../src/lib/runs";
import {Statements} from "../src/workspace/Copilot";

const run = (o: Partial<Run> = {}): Run => ({
  run_id: "r1", objective: "o", case_id: null, status: "running", created_by: "a", created_at: "", updated_at: "",
  plan: [{intent: "Load", tool: "api_get"}, {intent: "Graph", tool: "api_get"}, {intent: "Propose", tool: "propose_action"}, {intent: "Finish", tool: "finish"}],
  steps: [], checkpoints: [], summary: {statements: []},
  limits: {max_steps: 20, max_tool_calls: 40, run_tokens: 200000, steps_per_advance: 5, advance_seconds: 60},
  usage: {input_tokens: 0, output_tokens: 0, model_calls: 0, tool_calls: 0}, provenance: {}, error: null, ...o,
});
const err = (status: number, detail: string, code: string | null = null) => new ApiError(status, detail, {code});

describe("timeline", () => {
  it("maps done, failed, running and pending in plan order", () => {
    const t = timeline(run({steps: [
      {n: 1, tool: "api_get", args: {path: "/v2/graph"}, ok: true, refs: ["A00001"]},
      {n: 2, tool: "api_get", args: {path: "/v2/nope"}, ok: false, error: "refused", refs: []},
    ]}));
    expect(t.map((x) => x.state)).toEqual(["done", "failed", "running", "pending"]);
    expect(t[0].call).toBe("GET /api/v2/graph");
    expect(t[2].call).toBe("propose an action");
  });
  it("shows nothing running when the run is not", () => {
    for (const status of ["paused", "awaiting_approval", "completed", "cancelled", "failed"]) {
      expect(timeline(run({status})).some((x) => x.state === "running")).toBe(false);
    }
    expect(timeline(run({status: "planned"}), true)[0].state).toBe("running");
    expect(timeline(run({status: "planned"}))[0].state).toBe("pending");
  });
  it("keeps steps the plan did not name", () => {
    const steps = [0, 1, 2].map((n) => ({n, tool: "api_get", args: {path: "/v2/x"}, ok: true, refs: []}));
    expect(timeline(run({plan: [{intent: "a", tool: "api_get"}], steps, status: "completed"}))).toHaveLength(3);
  });
  it("labels calls and announces progress", () => {
    expect(callLabel("propose_action", {action: "open_case"})).toBe("propose open_case");
    expect(callLabel("finish", null)).toBe("finish");
    const r = run({steps: [{n: 1, tool: "api_get", args: null, ok: true, refs: []}], checkpoints: [{id: "c1", kind: "comment", detail: "", status: "pending", request: {method: "POST", path: "/api/v2/x", body: {}}, decided_by: null}]});
    expect(announce(r)).toBe("Running. 1 of 4 steps done. 1 awaiting approval.");
  });
});

describe("auto-advance stop conditions", () => {
  it("advances only a planned or running run", () => {
    expect(["planned", "running"].every((s) => shouldAdvance(s))).toBe(true);
    for (const s of ["paused", "awaiting_approval", "completed", "cancelled", "failed"]) { expect(shouldAdvance(s)).toBe(false); expect(canAdvance(s)).toBe(false); }
  });
  it("stops with a reason on pause and approval, quietly on a terminal state", () => {
    expect(stopReason("paused")).toMatch(/Resume/);
    expect(stopReason("awaiting_approval")).toMatch(/checkpoint/);
    expect(stopReason("completed")).toBeNull();
    expect(stopReason("running")).toBeNull();
  });
  it("gives up after MAX_BUSY busy answers and backs off up to 15 s", () => {
    expect(shouldAdvance("running", MAX_BUSY - 1)).toBe(true);
    expect(shouldAdvance("running", MAX_BUSY)).toBe(false);
    expect([1, 2, 3, 4, 5, 6].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  });
});

describe("error mapping", () => {
  it("names each failure the run routes answer", () => {
    expect(runError(err(503, "Service Unavailable", "not_configured")).kind).toBe("not_configured");
    expect(runError(err(409, "maker-checker", "same_analyst")).text).toMatch(/different analyst must approve/);
    expect(runError(err(409, "another call is working on this run; try again when it has finished")).kind).toBe("busy");
    expect(runError(err(409, "the run is paused: only a planned or running run advances")).kind).toBe("other");
    expect(runError(err(429, "x", "ai_budget_exhausted")).kind).toBe("budget");
    expect(runError(err(429, "x", "ai_rate_limited")).kind).toBe("rate");
    expect(runError(err(504, "x", "ai_timeout")).kind).toBe("timeout");
    expect(runError(err(500, "boom")).text).toMatch(/500/);
    expect(runError(new Error("net")).text).toBe("net");
  });
});

describe("calls", () => {
  beforeEach(() => reset());
  it("reads the top-level code and ai fields of the AI routes", async () => {
    reply(503, {ai: "not_configured"}); reply(429, {code: "ai_budget_exhausted", detail: "the daily AI token budget is used up"});
    expect(runError(await api("/v2/ai/runs").catch((e) => e)).kind).toBe("not_configured");
    expect(runError(await api("/v2/ai/runs").catch((e) => e)).kind).toBe("budget");
  });
  it("posts the objective and case id, and decisions, each with a fresh nonce", async () => {
    reply(200, run()); reply(200, {}); reply(200, {});
    await createRun("find it", "INV-1"); await decide("r1", "c1", "approve"); await decide("r1", "c 2", "reject");
    expect(calls.map((c) => [c[0], c[1].method])).toEqual([["/api/v2/ai/runs", "POST"], ["/api/v2/ai/runs/r1/checkpoints/c1/approve", "POST"], ["/api/v2/ai/runs/r1/checkpoints/c%202/reject", "POST"]]);
    expect(JSON.parse(calls[0][1].body as string)).toEqual({objective: "find it", case_id: "INV-1"});
    expect(new Set(calls.map((c) => c[1].headers["X-Nonce"])).size).toBe(3);
  });
  it("sends only the shapes the server proposes, with a plain-object body", () => {
    const ok = (path: string, body: unknown = {}) => performPath({method: "POST", path, body});
    expect(ok("/api/v2/investigations/INV-00001/actions", {action: "comment", text: "t"})).toBe("/v2/investigations/INV-00001/actions");
    expect(ok("/api/v2/alerts/A00001/triage", {priority: "high"})).toBe("/v2/alerts/A00001/triage");
    for (const [path, body] of [
      ["/api/v2/investigations/INV-1/actions", {action: "approve_close"}], ["/api/v2/investigations/INV-1/actions", {action: "request_close"}],
      ["/api/v2/alerts/A1/review", {action: "approve_block"}], ["/api/v2/alerts/A1/release", {}], ["/api/v2/transactions/T1/decision", {}],
      ["/api/v2/investigations/INV-1/x/actions", {action: "comment"}], ["/api/v2/alerts/A1/triage/more", {}], ["/api/v2/alerts/%2e%2e/triage", {}],
      ["/api/v2/ai/config", {}], ["/api/v2/investigations/../alerts/A1/triage", {}], ["/api/v2/investigations/./actions", {action: "comment"}],
    ] as [string, unknown][]) expect(ok(path, body), path).toBeNull();
    for (const body of [null, [], "x", 1]) expect(ok("/api/v2/investigations", body)).toBeNull();
  });
  it("records a performed request on its route", async () => {
    reply(200, {});
    await markPerformed("r 1", "c1");
    expect(calls[0][0]).toBe("/api/v2/ai/runs/r%201/checkpoints/c1/performed");
    expect(calls[0][1].headers["X-Nonce"]).toBeTruthy();
  });
  it("shows the model per call from the response, and nothing without provenance", () => {
    const m = {provider: "anthropic", model: "claude-opus-5-5", model_version: "claude-opus-5-5-20260101"};
    const step = (n: number, o = {}) => ({n, tool: "api_get", args: null, ok: true, refs: [], ...o});
    expect(modelRows(run())).toEqual([]);
    expect(modelRows(run({provenance: {plan: {ledger_seq: 1, output_sha256: "x", ...m}, summary: {ledger_seq: 2, output_sha256: "y", provider: "openai", model: "gpt"}},
      steps: [step(1, m), step(1, m), step(2, {provider: "openai", model: "gpt"})]}))).toEqual([
      {label: "Plan", text: "anthropic claude-opus-5-5 (claude-opus-5-5-20260101)"}, {label: "Step 1", text: "anthropic claude-opus-5-5 (claude-opus-5-5-20260101)"},
      {label: "Step 2", text: "openai gpt"}, {label: "Summary", text: "openai gpt"}]);
  });
  it("performs only a POST to a v2 route, through the normal client", async () => {
    expect(performPath({method: "POST", path: "/api/v2/investigations", body: {}})).toBe("/v2/investigations");
    for (const path of ["https://evil.example/api/v2/x", "/api/v1/x", "/api/v2/../admin", "//api/v2/x"]) expect(performPath({method: "POST", path, body: {}})).toBeNull();
    expect(performPath({method: "DELETE", path: "/api/v2/investigations", body: {}})).toBeNull();
    expect(() => perform({method: "GET", path: "/api/v2/investigations", body: null})).toThrow();
    reply(200, {case_id: "INV-9"});
    await perform({method: "POST", path: "/api/v2/investigations", body: {title: "t", alert_ids: ["A1"]}});
    expect(calls[0][0]).toBe("/api/v2/investigations");
    expect(calls[0][1].headers["X-Nonce"]).toBeTruthy();
  });
});

describe("summary statements", () => {
  it("shows typed statements with numbered citations as text, never as HTML", () => {
    const html = renderToStaticMarkup(createElement(Statements, {idPrefix: "ar", caseId: "", statements: [
      {id: "s1", type: "observed_fact", text: "Held <img src=x onerror=alert(1)>", sources: ["A00001", "GET /v2/graph"]},
      {id: "s2", type: "recommendation", text: "Open a case", sources: ["A00001"]},
    ]}));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain(">Fact<");
    expect(html).toContain(">Recommendation<");
    expect(html).toContain('id="ar-cite-2"');
    expect(html).toContain('href="#/alerts/A00001"');
  });
});
