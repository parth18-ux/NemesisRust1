import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, reset} from "./setup";
import {allVerified, chainVerdict, gather, latest, notesOf, packVerdict, relationships, reportData, reportLedger, roleText, seedsOf, strRows, strSections, show, keyRows, verifyBody, stamp} from "../src/lib/reports";

beforeEach(reset);
const pack = {pack_hash: "h".repeat(64), signature: {alg: "Ed25519", key_id: "k1", signature: "sig"}, alert: {actions: [{analyst: "ana", action: "hold", note: "looks mule", at: "t"}]}};
const alert = {alert_id: "A1", event_id: "E1", status: "held", payment: {from_bank: "01", from_account: "V1", to_bank: "02", to_account: "M1", amount_paid: 100, payment_currency: "Rupee", timestamp: "2026-01-01 10:00"}};
const inv = {case_id: "INV-1", comments: [{at: "c", analyst: "bo", text: "hi"}], closure: {reason: "done", requested_at: "r", requested_by: "bo"}};

describe("verdicts", () => {
  it("a pack is verified only when the server answers valid: true", () => {
    expect(packVerdict({ok: pack}, {ok: {valid: true}})).toEqual({ok: true, text: "Verified: POST /api/v2/verify accepted the Ed25519 signature (key k1)."});
    expect(packVerdict({ok: pack}, {ok: {valid: false}}).text).toBe("Not verified: POST /api/v2/verify answered valid: false.");
    expect(packVerdict({ok: pack}, {err: "boom"})).toEqual({ok: false, text: "Not verified: boom"});
  });
  it("the chain wording names the entries appended since the last check", () => {
    const v = chainVerdict({ok: {entries: [], chainValid: true, total: 7}});
    expect(v.ok).toBe(true);
    expect(v.text).toContain("the entries appended since the last check verified");
    expect(chainVerdict({ok: {entries: [], chainValid: false, total: 7}}).ok).toBe(false);
    expect(chainVerdict({err: "audit store down"}).text).toBe("Not verified: audit store down");
  });
  it("the headline needs the chain and at least one pack, all verified", () => {
    const y = {ok: true, text: ""}, n = {ok: false, text: ""};
    expect([allVerified(y, [y]), allVerified(y, []), allVerified(y, [y, n]), allVerified(n, [y])]).toEqual([true, false, false, false]);
  });
});

describe("the verify flow", () => {
  it("signs {pack_hash, alert_id} and posts the pack's signature", () => {
    expect(verifyBody(pack, "A1")).toEqual({signed_fields: {pack_hash: pack.pack_hash, alert_id: "A1"}, signature: "sig"});
    expect(verifyBody({pack_hash: "x"}, "A1").signature).toBe("");
  });
  it("gather verifies each loaded pack with POST /v2/verify and keeps failures as reasons", async () => {
    reply(200, {investigation: inv, alerts: [alert, {alert_id: "gone", missing: true}], audit_entries: []});
    reply(200, {risk: {score: 0.5}});            // transaction
    reply(200, pack);                            // evidence
    reply(200, {generated_by: "template v1"});   // narrative
    reply(200, {entries: [{seq: 1}], chain_valid: true, total: 1, next: null}); // audit
    reply(200, {valid: true});                   // verify
    const R = await gather("INV-1");
    expect(R.alerts.map((a) => a.alert_id)).toEqual(["A1"]);
    const post = calls.at(-1)!;
    expect(post[0]).toBe("/api/v2/verify");
    expect(JSON.parse(post[1].body as string)).toEqual(verifyBody(pack, "A1"));
    expect(packVerdict(R.packs[0], R.verify[0]).ok).toBe(true);
    expect(chainVerdict(R.audit).ok).toBe(true);
  });
  it("an evidence pack that did not load is never verified, and the server is not asked", async () => {
    reply(200, {investigation: inv, alerts: [alert]});
    reply(200, {}); reply(503, {detail: "pack store down"}); reply(200, {}); reply(503, {detail: "audit store down"});
    const R = await gather("INV-1");
    expect(calls.some(([u]) => u === "/api/v2/verify")).toBe(false);
    expect(packVerdict(R.packs[0], R.verify[0]).text).toContain("evidence pack not loaded");
    expect(chainVerdict(R.audit).ok).toBe(false);
  });
  it("a failing verify call is Not verified with the reason", async () => {
    reply(200, {investigation: inv, alerts: [alert]});
    reply(200, {}); reply(200, pack); reply(200, {}); reply(200, {entries: [], chain_valid: true, total: 0, next: null}); reply(500, {detail: "verify down"});
    const R = await gather("INV-1");
    const v = packVerdict(R.packs[0], R.verify[0]);
    expect(v.ok).toBe(false);
    expect(v.text).toContain("verify down");
  });
});

describe("report mappings", () => {
  it("relationships: roles per account and accounts one payment away", () => {
    const {roles, near} = relationships([alert], [{ok: {related_accounts: [{account: "02:M1", relation: "x"}, {account: "03:Z", relation: "paid"}]}}, {err: "no"}]);
    expect([...roles.keys()]).toEqual(["01/V1", "02/M1"]);
    expect(roleText(roles.get("01/V1")!)).toBe("paid 1 (100)");
    expect(near.map((r) => r.account)).toEqual(["03:Z"]);
    expect(seedsOf(roles)).toEqual([{bank: "01", account: "V1"}, {bank: "02", account: "M1"}]);
  });
  it("notes: case comments, closure reason and alert action notes", () => {
    expect(notesOf(inv, [alert], [{ok: pack}]).map((n) => n.where)).toEqual(["case comment", "closure reason", "alert A1: hold"]);
  });
  it("ledger: this case and its alerts when the audit call worked, else the case's own entries", () => {
    const entries = [{seq: 1, case_id: "INV-1"}, {seq: 2, alert_id: "A1"}, {seq: 3, alert_id: "other"}];
    expect(reportLedger({ok: {entries, chainValid: true, total: 3}}, inv, [alert], []).map((e) => e.seq)).toEqual([1, 2]);
    expect(reportLedger({err: "x"}, inv, [alert], [{seq: 9}])).toEqual([{seq: 9}]);
  });
  it("the JSON holds the data shown, errors as {error}", () => {
    const R: any = {d: {investigation: inv}, alerts: [alert], txns: [{err: "t"}], packs: [{ok: pack}], narr: {err: "n"}, audit: {err: "a"}, verify: [], renderedAt: "now"};
    const v = {ok: true, text: "ok"}, c = {ok: false, text: "no"};
    const j = reportData(R, [], c, [v]);
    expect(j.transactions).toEqual([{error: "t"}]);
    expect(j.narrative).toEqual({error: "n"});
    expect(j.verification.packs).toEqual([{alert_id: "A1", pack_hash: pack.pack_hash, ok: true, text: "ok"}]);
    expect(j.verification.ledger_chain).toBe(c);
  });
  it("STR rows, key rows and STR sections come from the server's fields", () => {
    expect(strRows([alert])).toEqual([{id: "A1", time: "2026-01-01 10:00", to: "02/M1", amount: "100 Rupee", status: "held"}]);
    expect(keyRows({alg: "Ed25519", key_id: "k", public_key_b64: "pk", ephemeral: true}).map((r) => r[0])).toEqual(["Algorithm", "Key id", "Public key (base64)", "Ephemeral"]);
    const s = strSections({sections: {A_reporting_entity: "E", B_transactions: [{amount: 1}], D_grounds_of_suspicion: ["g"]}});
    expect([s.entity, s.transactions.length, s.grounds, s.actions, s.linked]).toEqual(["E", 1, ["g"], [], {}]);
    expect([show(null), show([]), show(["a", "b"]), show({a: 1}), show(3)]).toEqual(["none", "none", "a, b", '{"a":1}', "3"]);
  });
  it("small helpers", () => {
    expect(latest([1, 2, 3, 4], 2)).toEqual([4, 3]);
    expect(stamp("2026-01-02T03:04:05Z")).toBe("2026-01-02 03:04:05 UTC");
    expect(stamp(null)).toBe("");
  });
});
