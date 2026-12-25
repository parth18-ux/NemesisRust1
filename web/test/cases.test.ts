import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, reset} from "./setup";
import {setKey} from "../src/lib/api";
import {TABS, acceptText, actionBody, actorOf, aiStatus, caseLedger, closureGate, createBody, entryText, fetchAudit, postAction, slaOf, sourceLink, tabOf, timeline, voidLabel, voidedSeqs, COMMENT_MAX} from "../src/lib/cases";

beforeEach(reset);
const NOW = Date.parse("2026-01-02T00:00:00Z");
const inv = (o: any = {}) => ({case_id: "INV-1", status: "open", priority: "high", created_at: "2026-01-01T00:00:00Z", sla_due: "2026-01-03T00:00:00Z", ...o});

describe("SLA and tabs", () => {
  it("is due, at risk in the last quarter, overdue past sla_due or when breached, and closed", () => {
    expect(slaOf(inv(), NOW)).toEqual({state: "due", label: "due in 1d 0h"});
    expect(slaOf(inv({sla_due: "2026-01-02T05:00:00Z"}), NOW).state).toBe("at_risk");
    expect(slaOf(inv({sla_due: "2026-01-01T22:00:00Z"}), NOW)).toEqual({state: "overdue", label: "overdue by 2h 0m"});
    expect(slaOf(inv({sla_breached: true}), NOW).state).toBe("overdue");
    expect(slaOf(inv({status: "closed"}), NOW).state).toBe("closed");
    expect(slaOf(inv({sla_due: null}), NOW).state).toBe("none");
  });
  it("sorts cases into tabs; an unknown tab is Open", () => {
    const f = (k: string, c: any) => TABS.find((t) => t[0] === k)![2](c);
    expect([f("open", inv()), f("open", inv({status: "pending_closure"})), f("pending", inv({status: "pending_closure"})), f("closed", inv({status: "closed"}))]).toEqual([true, false, true, true]);
    expect(f("critical", inv({priority: "critical"}))).toBe(true);
    expect(tabOf("zzz")[0]).toBe("open");
  });
});

describe("create", () => {
  it("needs a title and an alert; trims; leaves out an empty summary", () => {
    expect(createBody({title: " ", priority: "low", summary: "", alertIds: ["A1"]}).error).toBeTruthy();
    expect(createBody({title: "T", priority: "low", summary: "", alertIds: []}).error).toBeTruthy();
    expect(createBody({title: " T ", priority: "low", summary: " s ", alertIds: ["A1"]}).body).toEqual({title: "T", alert_ids: ["A1"], priority: "low", summary: "s"});
    expect(createBody({title: "T", priority: "low", summary: " ", alertIds: ["A1"]}).body).not.toHaveProperty("summary");
  });
  it("action bodies keep filled fields only, SLA as a number", () => {
    expect(actionBody("sla", {sla_hours: " 24 ", x: ""})).toEqual({action: "sla", sla_hours: 24});
  });
});

describe("maker-checker close with two analysts", () => {
  const A = {analyst: "ana", role: "analyst"}, B = {analyst: "bo", role: "analyst"}, S = {analyst: "sue", role: "supervisor"};
  it("the requester cannot decide; a different analyst can; only a supervisor reopens", () => {
    const pending = inv({status: "pending_closure", closure: {requested_by: "ana"}});
    expect(closureGate(pending, A)).toMatchObject({pending: true, isRequester: true});
    expect(closureGate(pending, B)).toMatchObject({pending: true, isRequester: false});
    const closed = inv({status: "closed", closure: {requested_by: "ana", approved_by: "bo"}});
    expect([closureGate(closed, B).canReopen, closureGate(closed, S).canReopen]).toEqual([false, true]);
  });
  it("sends request_close under A's key and approve_close under B's, each with a fresh nonce; the server's 400 reaches the caller", async () => {
    setKey("key-a");
    reply(200, {status: "pending_closure"});
    await postAction("INV-1", actionBody("request_close", {text: "Reviewed"}));
    setKey("key-b");
    reply(200, {status: "closed"});
    await postAction("INV-1", {action: "approve_close"});
    setKey("key-a");
    reply(400, {detail: "four-eyes: the requester cannot approve"});
    await expect(postAction("INV-1", {action: "approve_close"})).rejects.toMatchObject({status: 400});
    expect(calls.map(([u, i]) => [u, i.headers["X-Analyst-Key"], JSON.parse(String(i.body)).action])).toEqual([
      ["/api/v2/investigations/INV-1/actions", "key-a", "request_close"], ["/api/v2/investigations/INV-1/actions", "key-b", "approve_close"], ["/api/v2/investigations/INV-1/actions", "key-a", "approve_close"]]);
    expect(new Set(calls.map(([, i]) => i.headers["X-Nonce"])).size).toBe(3);
  });
});

describe("ledger and timeline", () => {
  const entries = [{seq: 1, case_id: "INV-1"}, {seq: 2, alert_id: "A1"}, {seq: 3, alert_id: "A9"},
    {seq: 4, type: "alert_action_void", alert_id: "A1", voided_seqs: [2], reason: "stale_alert_version"}];
  it("keeps the case's and its alerts' entries and labels voided ones", () => {
    expect(caseLedger(entries, "INV-1", ["A1"]).map((e) => e.seq)).toEqual([1, 2, 4]);
    const v = voidedSeqs(entries);
    expect([voidLabel(v, 2), voidLabel(v, 1)]).toEqual(["voided (stale_alert_version)", null]);
  });
  it("adds the deletes of files uploaded to the case, and names who did what", () => {
    const up = (seq: number, sha256: string, case_id: string) => ({seq, type: "evidence_upload", sha256, case_id, uploader: "asha"});
    const del = (seq: number, sha256: string) => ({seq, type: "evidence_delete", sha256, by: "ravi"});
    const got = caseLedger([del(1, "x"), up(2, "x", "INV-1"), up(3, "y", "INV-2"), del(4, "y"), del(5, "x")], "INV-1", []);
    expect(got.map((e) => [e.seq, actorOf(e)])).toEqual([[2, "asha"], [5, "ravi"]]);
    expect([entryText({type: "ai_report", action: "request_approval"}), entryText({type: "case", action: "approve_close"}), entryText({type: "ai_output"})]).toEqual(["AI report: request approval", "approve close", "ai output"]);
    expect([actorOf({analyst: "a", by: "b"}), actorOf({type: "x", by: "b"})]).toEqual(["a", undefined]);
  });
  it("walks the audit by the before cursor, oldest first, and reports the chain check", async () => {
    reply(200, {entries: [{seq: 3}, {seq: 4}], next: 3, total: 4, chain_valid: true});
    reply(200, {entries: [{seq: 1}, {seq: 2}], next: null, total: 4, chain_valid: true});
    const a = await fetchAudit();
    expect(a.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect([a.chainValid, a.total, calls[1][0]]).toEqual([true, 4, "/api/v2/audit?before=3"]);
    reply(200, {entries: [], next: null, total: 0, chain_valid: false});
    expect((await fetchAudit()).chainValid).toBe(false);
  });
  it("merges payments, ledger entries (with void labels), case actions and comments, newest first", () => {
    const alerts = [{alert_id: "A1", payment: {timestamp: "2026-01-01 10:00", amount_paid: 5, payment_currency: "INR", from_bank: "1", from_account: "X", to_bank: "2", to_account: "Y"}}];
    const txns = new Map([["A1", {timeline: [{seq: 2, at: "2026-01-01T11:00:00Z", type: "alert_action", action: "hold", alert_id: "A1", analyst: "ana"}, {...entries[3], at: "2026-01-01T11:30:00Z"}]}]]);
    const ev = timeline({history: [{at: "2026-01-01T12:00:00Z", action: "opened", analyst: "ana", detail: {title: "T"}}], comments: [{at: "2026-01-01T13:00:00Z", analyst: "ana", text: "<b>x</b>"}]}, alerts, txns, (v, c) => `${v} ${c}`);
    expect(ev.map((e) => e.kind)).toEqual(["comment", "case: opened", "alert action void", "alert action", "payment"]);
    expect(ev[0]).toMatchObject({kind: "comment", text: "<b>x</b>"});
    expect(ev.find((e) => e.kind === "alert action")?.voided).toBe("voided (stale_alert_version)");
    expect(ev.at(-1)).toMatchObject({kind: "payment", text: "5 INR from 1:X to 2:Y"});
  });
});

describe("template narrative", () => {
  it("links each source kind to its page or its in-page row", () => {
    expect(sourceLink("INV-1", {kind: "ledger", seq: 7})).toEqual({href: "#/investigations/INV-1?focus=ledger-7", label: "ledger #7", focus: "ledger-7"});
    expect(sourceLink("INV-1", {kind: "alert", id: "A 1"}).href).toBe("#/alerts/A%201");
    expect(sourceLink("INV-1", {kind: "comment", index: 0}).label).toBe("comment 1");
    expect(sourceLink("INV-1", {kind: "transaction", id: "T1"}).focus).toBe("");
    expect(sourceLink("INV-1", {kind: "other"}).href).toBe("");
  });
  it("prefills the accept text from summary and interpretations, cut to the comment limit", () => {
    const n = {generated_by: "template v1", digest: "abcdef0123456789", statements: [
      {section: "summary", type: "observed_fact", text: "S"}, {section: "x", type: "interpretation", text: "I"}, {section: "x", type: "model_output", text: "M"}]};
    expect(acceptText(n)).toBe("Narrative draft accepted after review (template v1, digest abcdef012345): [Fact] S [Interpretation] I");
    expect(acceptText({...n, statements: [{section: "summary", type: "observed_fact", text: "z".repeat(2000)}]}).length).toBe(COMMENT_MAX);
  });
  it("copilot status is null (entry point hidden) when the spec lacks the route, else the server's answer", async () => {
    reply(200, {paths: {"/api/v2/audit": {}}});
    expect(await aiStatus()).toBeNull();
    expect(calls.map(([u]) => u)).toEqual(["/openapi.json"]);
    reply(200, {paths: {"/api/v2/ai/status": {}}});
    reply(200, {configured: false});
    expect(await aiStatus()).toEqual({configured: false});
    reply(200, {paths: {"/api/v2/ai/status": {}}});
    reply(500, {detail: "x"});
    expect(await aiStatus()).toBeNull();
  });
});
