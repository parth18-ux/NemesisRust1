import {beforeEach, describe, expect, it} from "vitest";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {calls, reply, reset} from "./setup";
import {ApiError, setKey} from "../src/lib/api";
import {shortTime} from "../src/lib/cases";
import {SourcesRead, Uploads} from "../src/workspace/AiReport";
import {TEXT_MAX, aiReportError, bytes, decide, draftReport, editsOf, exportReport, gate, listReports, reportHref, requestApproval, saveEdits, uploadGroups, type Report} from "../src/lib/aiReports";

beforeEach(reset);
const st = (id: string, text: string) => ({id, type: "fact", text, sources: [], edited_by_human: false, edits: []});
const report = {report_id: "r1", case_id: "INV-1", status: "draft", created_by: "asha", editors: ["ravi"], updated_at: "2026-12-25T10:00:05.123456Z",
  sections: [{title: "A", statements: [st("s1", "One."), st("s2", "Two.")]}]} as unknown as Report;
const as = (analyst: string, role = "analyst") => ({analyst, role});

describe("who may do what", () => {
  const can = (status: string, me: ReturnType<typeof as> | null) => { const g = gate({...report, status}, me); return [g.edit, g.request, g.decide]; };
  it("lets any analyst edit a draft and only the author ask for approval", () => {
    expect(can("draft", as("asha"))).toEqual([true, true, false]);
    expect(can("draft", as("meera", "supervisor"))).toEqual([true, false, false]);
    expect(gate(report, as("meera", "supervisor")).why).toMatch(/Only the author, asha/);
  });
  it("lets neither the author nor an editor decide, and says why", () => {
    expect(can("pending_approval", as("asha"))).toEqual([false, false, false]);
    expect(can("pending_approval", as("ravi"))).toEqual([false, false, false]);
    expect(can("pending_approval", as("meera", "supervisor"))).toEqual([false, false, true]);
    expect(gate({...report, status: "pending_approval"}, as("asha")).why).toMatch(/You drafted this report/);
    expect(gate({...report, status: "pending_approval"}, as("ravi")).why).toMatch(/You edited this report/);
    expect(gate({...report, status: "pending_approval"}, as("meera")).why).toBe("");
  });
  it("offers a viewer nothing, nobody anything once approved, and leaves an unknown identity to the server", () => {
    for (const s of ["draft", "pending_approval"]) expect(can(s, as("eve", "viewer"))).toEqual([false, false, false]);
    expect(can("approved", as("meera", "supervisor"))).toEqual([false, false, false]);
    expect([can("draft", null), can("pending_approval", null)]).toEqual([[true, true, false], [false, false, true]]);
  });
});

describe("edits", () => {
  it("sends only changed statements, trimmed", () => {
    expect(editsOf(report, {s1: " One. ", s2: " Two, corrected. "})).toEqual({edits: [{id: "s2", text: "Two, corrected."}], error: ""});
    expect(editsOf(report, {})).toEqual({edits: [], error: ""});
  });
  it("counts the server's limit in bytes, not characters", () => {
    expect([bytes("a"), bytes(" é "), bytes("₹"), bytes("अ")]).toEqual([1, 2, 3, 3]);
    expect(editsOf(report, {s1: "a".repeat(TEXT_MAX)}).error).toBe("");
    expect(editsOf(report, {s1: "₹".repeat(667)}).error).toMatch(/s1 is too long/);
    expect(editsOf(report, {s1: "  "}).error).toMatch(/s1 is empty/);
  });
  it("stops at the server's number of edits", () => {
    const many = Array.from({length: 51}, (_, i) => st(`s${i}`, "x"));
    expect(editsOf({sections: [{title: "", statements: many}]}, Object.fromEntries(many.map((s) => [s.id, "y"]))).error).toMatch(/At most 50/);
  });
});

describe("evidence files in the provenance", () => {
  const html = (p: object) => renderToStaticMarkup(createElement(Uploads, {p}));
  it("never shows a linked file as read", () => {
    expect(uploadGroups({uploads: ["a", "b"], uploads_read: ["b"]})).toEqual({read: [{sha: "b", other: false}], unread: ["a"]});
    expect(html({uploads: ["a", "b"], uploads_read: ["b"]})).toMatch(/Read by the AI \(its details and its saved extraction.*>b<.*not read by the AI.*>a</);
    const none = html({uploads: ["a"], uploads_read: []});
    expect(none).toMatch(/The AI read no evidence file.*Linked to the case, not read by the AI.*>a</);
    expect(none).not.toContain("Read by the AI");
  });
  it("shows a file of another case that the AI read, marked as such", () => {
    expect(uploadGroups({uploads: ["a"], uploads_read: ["z"]})).toEqual({read: [{sha: "z", other: true}], unread: ["a"]});
    const out = html({uploads: ["a"], uploads_read: ["z"]});
    expect(out).toMatch(/Read by the AI.*>z \(not linked to this case\)<.*not read by the AI.*>a</);
    expect(out).not.toContain("read no evidence file");
  });
  it("keeps the paths the AI opened apart from ids it only saw", () => {
    const out = renderToStaticMarkup(createElement(SourcesRead, {list: ["A1", "GET /v2/audit", "f00d"]}));
    expect(out).toMatch(/Records the AI opened.*>GET \/v2\/audit<.*Ids that appeared in them.*does not mean.*>A1<.*>f00d</);
  });
  it("says so when an older report did not record it", () => {
    expect(uploadGroups({uploads: ["a"]})).toEqual({read: null, unread: ["a"]});
    expect(html({uploads: ["a"]})).toMatch(/was not recorded.*Linked to the case</);
    expect(html({uploads: ["a"]})).not.toContain("not read by the AI");
  });
});

describe("calls", () => {
  it("names the version an edit or a decision was made on", async () => {
    setKey("k1");
    for (let i = 0; i < 6; i++) reply(200, {});
    await listReports("INV-1"); await draftReport("INV-1", "timeline"); await saveEdits(report, [{id: "s1", text: "x"}]); await requestApproval("r1"); await decide(report, "approve"); await exportReport("r1", "md");
    expect(calls.map(([u, i]) => [i.method, u, i.body, !!i.headers["X-Nonce"]])).toEqual([
      ["GET", "/api/v2/ai/reports?case_id=INV-1", undefined, false],
      ["POST", "/api/v2/ai/reports", '{"case_id":"INV-1","kind":"timeline"}', true],
      ["PUT", "/api/v2/ai/reports/r1", `{"edits":[{"id":"s1","text":"x"}],"expected_updated_at":"${report.updated_at}"}`, true],
      ["POST", "/api/v2/ai/reports/r1/request_approval", undefined, true],
      ["POST", "/api/v2/ai/reports/r1/approve", `{"expected_updated_at":"${report.updated_at}"}`, true],
      ["GET", "/api/v2/ai/reports/r1/export?format=md", undefined, false]]);
    expect(reportHref("INV-1", "r1")).toBe("#/reports/INV-1?ai=r1");
    expect(shortTime(report.updated_at)).toBe("2026-12-25 10:00 UTC");
  });
});

describe("aiReportError", () => {
  const said = async (status: number, body: unknown) => { reply(status, body); return listReports("INV-1").then(() => { throw new Error("no error"); }, aiReportError); };
  it.each([
    [503, {ai: "not_configured"}, "off", /administrator must add a provider/],
    [429, {detail: {code: "copilot_busy", detail: "x"}}, "error", /two AI tasks/],
    [429, {code: "ai_budget_exhausted", detail: "x"}, "error", /budget is used up/],
    [429, {code: "ai_rate_limited", detail: "x"}, "error", /limiting requests/],
    [429, {detail: "too many requests"}, "error", /Too many requests/],
    [504, {detail: {code: "ai_timeout", detail: "x"}}, "error", /too long/],
    [502, {detail: {code: "ai_refused", detail: "x"}}, "error", /declined/],
    [502, {detail: {code: "max_tokens", detail: "x"}}, "error", /cut off/],
    [502, {detail: {code: "report_budget", detail: "x"}}, "error", /used up the tokens/],
    [502, {detail: {code: "round_limit", detail: "x"}}, "error", /step limit/],
    [409, {detail: {code: "same_analyst", message: "x"}}, "error", /Another analyst or a supervisor/],
    [403, {detail: {code: "not_author", detail: "x"}}, "error", /Only the author/],
    [409, {detail: {code: "stale_report", message: "x"}}, "error", /changed after you opened it.*nothing was changed/],
    [409, {detail: "another call is working on this record; try again when it has finished"}, "error", /Someone else/],
    [404, {detail: "unknown report"}, "gone", /not found.*expired/],
    [404, {detail: "unknown investigation"}, "error", /no longer holds this case/],
    [403, {detail: "AI reports need an analyst or supervisor key"}, "error", /analyst or supervisor key/],
  ])("%i %j", async (status, body, kind, text) => {
    const r = await said(status, body);
    expect([r.kind, r.unsure]).toEqual([kind, false]);
    expect(r.text).toMatch(text);
  });
  it("admits that the work may be done when no answer came", async () => {
    expect((await said(504, "Gateway Timeout")).unsure).toBe(true);
    expect(aiReportError(new ApiError(0, "offline")).unsure).toBe(true);
  });
});
