import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, reset} from "./setup";
import {setKey} from "../src/lib/api";
import {TABS, acceptText, actionBody, actorOf, aiStatus, chainState, closureGate, createBody, entryText, fetchAudit, focusSelector, ledgerKey, postAction, roleBlock, searchCases, slaOf, sourceLink, tabOf, timeline, voidLabel, voidReasons, COMMENT_MAX, SLA_MAX} from "../src/lib/cases";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

beforeEach(reset);
const form = (o: Record<string, string>) => { const d = new FormData(); for (const [k, v] of Object.entries(o)) d.set(k, v); return d; };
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
    expect(createBody(form({title: " ", priority: "low"}), ["A1"]).error).toBeTruthy();
    expect(createBody(form({title: "T", priority: "low"}), []).error).toBeTruthy();
    expect(createBody(form({title: " T ", priority: "low", summary: " s "}), ["A1"]).body).toEqual({title: "T", alert_ids: ["A1"], priority: "low", summary: "s"});
    expect(createBody(form({title: "T", priority: "low", summary: " "}), ["A1"]).body).not.toHaveProperty("summary");
  });
  it("sends an assignee and SLA hours when given, within the server's limits (TEXT_MAX, SLA_MAX_HOURS)", () => {
    const f = {title: "T", priority: "low"};
    expect(createBody(form({...f, assignee: "ana", sla_hours: "24"}), ["A1"]).body).toEqual({title: "T", alert_ids: ["A1"], priority: "low", assignee: "ana", sla_hours: 24});
    for (const sla_hours of ["0", "-1", "2161", "abc"]) expect(createBody(form({...f, sla_hours}), ["A1"]).error).toMatch(/at most 2160/);
    expect(createBody(form({...f, summary: "x".repeat(1000)}), ["A1"]).body).toBeTruthy();
    expect(createBody(form({...f, summary: "x".repeat(1001)}), ["A1"]).error).toMatch(/at most 1000 characters/);
    const rs = readFileSync(fileURLToPath(new URL("../../crates/rusetect-server/src/workflow.rs", import.meta.url)), "utf8");
    expect([rs.includes(`TEXT_MAX: usize = ${COMMENT_MAX};`), rs.includes(`SLA_MAX_HOURS: f64 = ${SLA_MAX}.0;`)]).toEqual([true, true]);
  });
  it("searches the loaded cases by id and title; a known role without case work is told why", () => {
    const rows = [inv({title: "Mule ring"}), inv({case_id: "INV-2", title: "Card test"})];
    expect([searchCases(rows, " mule ").length, searchCases(rows, "inv-2")[0].title, searchCases(rows, "").length, searchCases(rows, "zz").length]).toEqual([1, "Card test", 2, 0]);
    expect([roleBlock(null, "x"), roleBlock({analyst: "a", role: "supervisor"}, "x")]).toEqual(["", ""]);
    expect(roleBlock({analyst: "v", role: "viewer"}, "open investigations")).toBe("Your role (viewer) cannot open investigations; an analyst or supervisor key can.");
  });
  it("a ledger citation by seq alone finds that seq's row and not one that starts with the same digits", () => {
    expect(focusSelector("ledger-1")).toBe('[data-focus^="ledger-1-"]');
    expect(ledgerKey(12, "abcdef0123").startsWith("ledger-1-")).toBe(false);
    expect(ledgerKey(1, "abcdef0123").startsWith("ledger-1-")).toBe(true);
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
  const act = {seq: 2, hash: "a2", at: "2026-01-01T11:00:00Z", type: "alert_action", action: "hold", alert_id: "A1", analyst: "ana"};
  const lost = {seq: 4, hash: "a4", at: "2026-01-01T11:30:00Z", type: "alert_action_void", alert_id: "A1", voids: ["a2"], reason: "stale_alert_version"};
  it("labels the entries a void entry names", () => {
    const v = voidReasons([act, lost]);
    expect([voidLabel(v, act), voidLabel(v, {...act, hash: "of another process"})]).toEqual(["voided (stale_alert_version)", null]);
  });
  it("names who did what", () => {
    expect([entryText({type: "ai_report", action: "request_approval"}), entryText({type: "case", action: "approve_close"}), entryText({type: "ai_output"})]).toEqual(["AI report: request approval", "approve close", "ai output"]);
    expect([actorOf({type: "evidence_upload", uploader: "asha"}), actorOf({type: "evidence_delete", by: "ravi"}), actorOf({analyst: "a", by: "b"}), actorOf({type: "x", by: "b"})]).toEqual(["asha", "ravi", "a", undefined]);
  });
  it("reads the server's chain check in one call: good, bad or not finished", async () => {
    for (const [valid, text] of [[true, "chain valid"], [false, "chain NOT valid"], [null, "chain check not finished"]] as const) {
      reply(200, {entries: [{seq: 4}], next: 4, total: 4, chain_valid: valid, chain_checked: 3, chain_signed: true});
      const a = await fetchAudit();
      expect(a).toEqual({chainValid: valid, checked: 3, signed: true, total: 4});
      expect(chainState(a.chainValid)).toBe(text);
    }
    expect(calls.length).toBe(3);
  });
  it("merges payments, ledger entries (with void labels), case actions and comments, newest first", () => {
    const alerts = [{alert_id: "A1", payment: {timestamp: "2026-01-01 10:00", amount_paid: 5, payment_currency: "INR", from_bank: "1", from_account: "X", to_bank: "2", to_account: "Y"}}];
    const txns = new Map([["A1", {timeline: [act, lost]}]]);
    const ev = timeline({history: [{at: "2026-01-01T12:00:00Z", action: "opened", analyst: "ana", detail: {title: "T"}}], comments: [{at: "2026-01-01T13:00:00Z", analyst: "ana", text: "<b>x</b>"}]}, alerts, txns, (v, c) => `${v} ${c}`);
    expect(ev.map((e) => e.kind)).toEqual(["comment", "case: opened", "alert action void", "alert action", "payment"]);
    expect(ev[0]).toMatchObject({kind: "comment", text: "<b>x</b>"});
    expect(ev.find((e) => e.kind === "alert action")?.voided).toBe("voided (stale_alert_version)");
    expect(ev.at(-1)).toMatchObject({kind: "payment", text: "5 INR from 1:X to 2:Y"});
  });
});

describe("template narrative", () => {
  it("links each source kind to its page or its in-page row", () => {
    expect(sourceLink("INV-1", {kind: "ledger", seq: 7, hash: "0123456789ab"})).toEqual({href: "#/investigations/INV-1?focus=ledger-7-01234567", label: "ledger #7", focus: "ledger-7-01234567"});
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
