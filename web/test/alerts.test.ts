import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, replyError, reset} from "./setup";
import {setKey} from "../src/lib/api";
import {COLS, NO_FILTERS, STATUSES, appendRows, changeText, decide, decisionMessage, fetchUrgent, listPath, nextSort, plainReasons, queueQuery, readQueue, reviewGate, timelineRows, toRow, triageBody, urgentFirst, versionOf, PAGE, type Alert} from "../src/lib/alerts";
import {PackView} from "../src/workspace/Evidence";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

beforeEach(reset);

it("the evidence view says when audit entries were left out of the pack", () => {
  const html = (o: any) => renderToStaticMarkup(createElement(PackView, {id: "L1", pack: {pack_hash: "ab", ...o}}));
  expect(html({refused_audit_entries: [4, 9]})).toContain("2 audit log entries about this alert were changed or removed in the store and are not in the evidence pack.");
  expect(html({})).not.toContain("changed or removed");
});

const alert = (o: any = {}) => ({alert_id: "A1", status: "open", actions: [], block_approvals: [], demo: true, workflow: {}, payment: {to_bank: "0300", to_account: "COLL01"}, ...o});

describe("row mapping", () => {
  it("maps the alert's fields, the typology motifs and the open case", () => {
    const r = toRow(alert({shown_decision: "hold", event_id: "E9", assessed: {risk_score: {score: 71, band: "hold"}, payment: {reasons: [{motifs: ["fan_in", "pass_through"]}, {motifs: ["fan_in"]}]}},
      workflow: {assignee: "ana", state: "in_progress", priority: "high"}, case_id: "INV-1"}));
    expect([r.score, r.band, r.source, r.typology, r.entity, r.txn, r.assignee, r.state, r.prio, r.case]).toEqual([71, "hold", "live", "fan in, pass through", "0300:COLL01", "E9", "ana", "in_progress", "high", "INV-1"]);
  });
  it("shows the band the server's filter uses, not the display score's name", () => {
    const band = (shown_decision: string) => toRow(alert({shown_decision, assessed: {risk_score: {score: 960, band: "analyst hold"}}})).band;
    expect([band("Hold for analyst"), band("Hold + recommend block")]).toEqual(["hold", "block"]);
  });
  it("falls back to the decision's band, assess source and new state", () => {
    const r = toRow(alert({shown_decision: "block payment"}));
    expect([r.score, r.band, r.source, r.txn, r.state]).toEqual([null, "block", "assess", "A1", "new"]);
  });
  it("an SLA is overdue past its due time, until the alert is final or its work is done", () => {
    const over = (o: any, sla_due?: string) => toRow(alert({workflow: {sla_due, ...o.workflow}, status: o.status ?? "open"}), "2026-01-02T00:00:00Z").overdue;
    expect([over({}, "2026-01-01T00:00:00Z"), over({}, "2026-01-03T00:00:00Z"), over({})]).toEqual([true, false, false]);
    expect([over({status: "released"}, "2026-01-01T00:00:00Z"), over({workflow: {state: "done"}}, "2026-01-01T00:00:00Z")]).toEqual([false, false]);
  });
});

describe("queue", () => {
  it("asks the server for search, filters, sort and order; priority sorts as `priority`", () => {
    const q = new URLSearchParams(listPath({...NO_FILTERS, q: " COLL01 ", band: "hold", status: "", state: "new", prio: "none", assignee: "unassigned"}, {key: "prio", dir: -1}).split("?")[1]);
    expect(Object.fromEntries(q)).toEqual({sort: "priority", order: "desc", limit: String(PAGE), q: "COLL01", band: "hold", state: "new", priority: "none", assigned_to: "unassigned"});
  });
  it("the address keeps filters, sort and pages, leaves out defaults, and ignores a bad sort or page", () => {
    const at = (s: string) => readQueue(new URLSearchParams(s));
    expect(queueQuery(at(""))).toBe("");
    const q = "?q=COLL01&band=hold&assigned_to=unassigned&demo=true&sort=prio&order=asc&page=3";
    expect(at(q)).toEqual({f: {...NO_FILTERS, q: "COLL01", band: "hold", assignee: "unassigned", demo: "true"}, sort: {key: "prio", dir: 1}, page: 3});
    expect(queueQuery(at(q))).toBe(q);
    expect(at("sort=nope&page=-4")).toMatchObject({sort: {key: "time", dir: -1}, page: 1});
    expect(at("page=9999").page).toBe(20);
    expect(COLS.findIndex(([k]) => k === "entity")).toBe(4);
  });
  it("offers every status the server can store", () => {
    const src = ["rusetect-server/src/lib.rs", "rusetect/src/review.rs"].map((p) => readFileSync(fileURLToPath(new URL(`../../crates/${p}`, import.meta.url)), "utf8")).join("");
    for (const s of STATUSES) expect(src).toContain(`"${s}"`);
  });
  it("first click sorts time, risk and priority descending, the rest ascending; a second click flips", () => {
    expect(nextSort({key: "id", dir: 1}, "score")).toEqual({key: "score", dir: -1});
    expect(nextSort({key: "score", dir: -1}, "score")).toEqual({key: "score", dir: 1});
    expect(nextSort({key: "score", dir: 1}, "entity")).toEqual({key: "entity", dir: 1});
  });
  it("Load more adds a page without repeating a row that arrived meanwhile", () => {
    const row = (id: string) => toRow(alert({alert_id: id}));
    expect(appendRows([row("A1"), row("A2")], [row("A2"), row("A3")]).map((r) => r.id)).toEqual(["A1", "A2", "A3"]);
  });
});

describe("review gate", () => {
  const me = {analyst: "ana", role: "analyst"};
  it("is open for an analyst or supervisor and for a key-less viewer of a read-only page", () => {
    expect(reviewGate(alert(), me).why).toBe("");
    expect(reviewGate(alert(), {analyst: "v", role: "supervisor"}).why).toBe("");
    expect(reviewGate(alert(), null).why).toBe("");
  });
  it("is closed with a reason for a viewer and for a final alert", () => {
    expect(reviewGate(alert(), {analyst: "v", role: "viewer"}).why).toMatch(/cannot decide alerts/);
    expect(reviewGate(alert({status: "blocked"}), me).why).toMatch(/final/);
  });
  it("a block needs a second analyst: the first approver cannot approve again", () => {
    const g = reviewGate(alert({status: "block_pending_second_approval", block_approvals: ["ana"]}), me);
    expect([g.mine, g.approvals]).toEqual([true, ["ana"]]);
    expect(reviewGate(alert({block_approvals: ["ana"]}), {analyst: "bob", role: "analyst"}).mine).toBe(false);
  });
});

describe("decide", () => {
  it("sends expected_version (the action count), the note and a nonce, and returns the new alert with its demo flag", async () => {
    setKey("k-123456789012345");
    reply(200, {alert_id: "A1", status: "held", actions: [{}, {}, {}]});
    const d = await decide(alert({actions: [{}, {}]}), "hold", "n");
    const [url, init] = calls[0];
    expect(url).toBe("/api/v2/alerts/A1/review");
    expect(JSON.parse(String(init.body))).toEqual({action: "hold", note: "n", expected_version: 2});
    expect(init.headers["X-Nonce"]).toBeTruthy();
    expect(d).toMatchObject({kind: "ok", warning: null, alert: {status: "held", demo: true}});
    expect(decisionMessage(d, "hold").text).toBe("Recorded: hold. Status is now held.");
  });
  it("shows the published_record_not_saved notice", async () => {
    reply(200, {alert_id: "A1", status: "blocked", actions: [], warning: "published_record_not_saved"});
    const d = await decide(alert(), "approve_block", "");
    expect(decisionMessage(d, "approve_block").warning).toMatch(/published record wasn't saved/);
  });
  it("a 409 stale_alert_version reloads the alert and names who decided it", async () => {
    reply(409, {detail: {code: "stale_alert_version", message: "stale", version: 1}});
    reply(200, {alerts: [alert({status: "block_pending_second_approval", actions: [{analyst: "bob", action: "approve_block"}]})]});
    const d = await decide(alert(), "hold", "");
    expect(calls[1][0]).toMatch(/^\/api\/v2\/alerts\?.*q=A1/);
    expect(d).toMatchObject({kind: "stale", by: "bob (approve block)", alert: {status: "block_pending_second_approval", demo: true}});
    const m = decisionMessage(d, "hold");
    expect(m.ok).toBe(false);
    expect(m.text).toMatch(/Another analyst decided this alert.*block pending second approval.*bob \(approve block\)/);
  });
  it("says what a reload changed", () => {
    expect(changeText(alert(), alert({status: "held", actions: [{analyst: "bob", action: "hold"}]}))).toBe("It is reloaded: status was open and is now held, version 0 is now 1. Last decision: bob (hold).");
    expect(changeText(alert(), alert({actions: [{analyst: "bob", action: "triage"}]}))).toMatch(/status is still open, version 0 is now 1/);
  });
  it("a 409 whose reload fails throws the original error", async () => {
    reply(409, {detail: {code: "stale_alert_version", message: "stale", version: 1}});
    replyError(new Error("offline"));
    await expect(decide(alert(), "hold", "")).rejects.toMatchObject({kind: "stale"});
  });
  it("another failure is thrown, not turned into a stale result", async () => {
    reply(403, {detail: "role"});
    await expect(decide(alert(), "release", "")).rejects.toMatchObject({status: 403});
    replyError(new Error("offline"));
    await expect(decide(alert(), "release", "")).rejects.toMatchObject({status: 0});
  });
  it("the version is the number of actions", () => {
    expect([versionOf(alert()), versionOf({actions: [1, 2, 3]}), versionOf({})]).toEqual([0, 3, 0]);
  });
});

describe("timeline and triage", () => {
  it("labels an entry an alert_action_void entry names, with its reason, and not another process's entry with the same seq", () => {
    const rows = timelineRows([{seq: 2, hash: "a", type: "analyst_action"}, {seq: 2, hash: "b", type: "analyst_action"}, {seq: 3, hash: "c", type: "alert_action_void", voids: ["b"], voided_seqs: [2], reason: "stale_alert_version"}]);
    expect(rows.map((r) => r.voided)).toEqual([null, "voided (stale_alert_version)", null]);
  });
  it("sends only what changed", () => {
    expect(triageBody({assignee: "a", state: "new", priority: "low"}, {assignee: "a", state: "in_progress", priority: "low", sla: "", comment: " hi "}).body).toEqual({state: "in_progress", comment: "hi"});
  });
  it("refuses SLA hours outside 0 to 2160 and an empty change", () => {
    for (const sla of ["abc", "-5", "0", "99999"]) expect(triageBody({}, {assignee: "", state: "new", priority: "", sla, comment: ""}).error).toMatch(/SLA hours must be/);
    expect(triageBody({}, {assignee: "", state: "new", priority: "", sla: "", comment: ""}).error).toMatch(/Nothing changed/);
    expect(triageBody({}, {assignee: "", state: "new", priority: "", sla: "2160", comment: ""}).body).toEqual({sla_hours: 2160});
  });
});

describe("what to take first, and why", () => {
  const NOW = "2026-01-02T00:00:00Z";
  const al = (id: string, x: Alert = {}): Alert => ({alert_id: id, status: "open", payment: {timestamp: "2026-01-01 10:00"}, assessed: {risk_score: {score: 300}}, ...x});
  it("ranks overdue, due soonest, priority, then risk, once each, leaves out what is decided and puts finished work last", () => {
    const got = urgentFirst([
      al("score", {assessed: {risk_score: {score: 900}}}), al("prio", {workflow: {priority: "high"}}), al("soon", {workflow: {sla_due: "2026-01-02T05:00:00Z"}}),
      al("late", {workflow: {sla_due: "2026-01-01T05:00:00Z"}}), al("late", {workflow: {sla_due: "2026-01-01T05:00:00Z"}}), al("plain"),
      al("gone", {status: "blocked"}), al("done", {workflow: {state: "done", sla_due: "2026-01-01T01:00:00Z"}}),
    ], NOW);
    expect(got.map((r) => r.id)).toEqual(["late", "soon", "prio", "score", "plain", "done"]);
    expect(got[0].overdue).toBe(true);
  });
  const why = (context: string[], reasons: any[] = []) => plainReasons({assessed: {context: {reasons: context}, payment: {reasons}}});
  it("says each rule once, the strongest first", () => {
    const w = why(["account graph: rapid_pass_through", "payment check: new_beneficiary", "account graph: sender_mule_signature"], [{motifs: ["pass_through"]}]);
    expect(w[0]).toMatch(/behaves like a mule/);
    expect(w).toHaveLength(2);
  });
  it("puts the customer's message first", () => expect(why(["payment check: new_beneficiary", "message cue: authority", "message cue: time_pressure"])[0]).toBe("The customer's message looks like a scam: it poses as an authority, time pressure"));
  it("falls back to the model's own reason, and to nothing when there is none", () => {
    const model = [{feature: "Temporal motif", display: "fan-in", motifs: ["x"]}, {feature: "Payment format", display: "ACH", impact: 1}];
    expect(why([], model)).toEqual(['The payment model\'s strongest reason is "Payment format": ACH']);
    // a rule that fired did not raise this alert: the model did, so its reason leads
    const both = {context: {reasons: ["payment check: new_beneficiary"]}, payment: {reasons: model}};
    expect(plainReasons({assessed: {...both, raised_by_context: false}})[0]).toMatch(/Payment format/);
    expect(plainReasons({assessed: {...both, raised_by_context: true}})).toHaveLength(1);
    expect(why([])).toEqual([]);
  });
  it("names the message model's own rating", () => expect(why(["message cue: intent model (high)"])[0]).toMatch(/the message model rates it high risk$/));
  it("reads on past decided alerts until it holds open ones", async () => {
    for (const p of [{alerts: [{alert_id: "D", status: "blocked"}], next: 50}, {alerts: [{alert_id: "D2", status: "released"}], next: 50}, {alerts: [{alert_id: "O", status: "open"}], next: null}, {alerts: [{alert_id: "O", status: "open"}], next: null}]) reply(200, p);
    expect(urgentFirst(await fetchUrgent()).map((r) => r.id)).toEqual(["O"]);
  });
});
