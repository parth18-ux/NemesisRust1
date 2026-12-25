import {describe, it, expect} from "vitest";
import cascade from "../../service/models/cascade_config.json";
import {BATCH_MAX, L1_THRESHOLD, PAGE, SESSION_FLAGS, SESSION_NUMBERS, assessSignals, batchPayments, cascadeStages, csvRows, featureRows, filtersOf, listPath, liveFacts, nextSort, nowStamp, pager, readQuery, reasonRows, scoreBody,
  searchHash, sortRows, split, timelineRows, txnHref} from "../src/lib/transactions";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

const form = (o: Record<string, string>) => { const d = new FormData(); for (const [k, v] of Object.entries(o)) d.set(k, v); return d; };

describe("search", () => {
  it("round-trips the filters and offset through the hash", () => {
    const f = {account: "COLL01", band: "hold", from: "2022-09-01 10:00"};
    expect(searchHash(f, 50)).toBe("#/transactions?account=COLL01&band=hold&from=2022-09-01+10%3A00&offset=50");
    const {f: back, offset} = readQuery(new URLSearchParams(searchHash(f, 50).split("?")[1]));
    expect([back, offset]).toEqual([f, 50]);
    expect(searchHash({})).toBe("#/transactions");
  });
  it("asks the server for the filters, one page at a time; ignores unknown query keys and a negative offset", () => {
    expect(listPath({account: "A1", min_amount: "15000"}, 100)).toBe(`/v2/transactions?account=A1&min_amount=15000&limit=${PAGE}&offset=100`);
    expect(readQuery(new URLSearchParams("evil=1&offset=-5"))).toEqual({f: {}, offset: 0});
  });
  it("reads the form: trims, drops empties, turns the date inputs' T into a space", () => {
    expect(filtersOf(form({account: " X ", bank: "", from: "2022-09-01T10:00", to: ""}))).toEqual({account: "X", from: "2022-09-01 10:00"});
  });
  it("sorts the loaded page: time, amount, risk and band descending first, id ascending; a second click flips", () => {
    expect(nextSort({key: "time", dir: -1}, "risk")).toEqual({key: "risk", dir: -1});
    expect(nextSort({key: "risk", dir: -1}, "id")).toEqual({key: "id", dir: 1});
    expect(nextSort({key: "id", dir: 1}, "id")).toEqual({key: "id", dir: -1});
    const rows = [{id: "b", band: "hold", risk: 0.5, amount: 1}, {id: "a", band: "block", risk: 0.9, amount: 3}, {id: "c", band: "allow", risk: 0.1, amount: 2}];
    expect(sortRows(rows, {key: "band", dir: -1}).map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(sortRows(rows, {key: "amount", dir: 1}).map((r) => r.id)).toEqual(["b", "c", "a"]);
    expect(rows[0].id).toBe("b");
  });
  it("pages", () => {
    expect(pager(0, 50, 120)).toEqual({first: 1, last: 50, page: 1, pages: 3, hasNext: true});
    expect(pager(100, 20, 120)).toMatchObject({first: 101, last: 120, page: 3, hasNext: false});
    expect(pager(0, 0, 0)).toMatchObject({first: 0, pages: 1, hasNext: false});
  });
  it("splits bank:account at the first colon", () => {
    expect(split("0300:COLL:01")).toEqual(["0300", "COLL:01"]);
    expect(split("x")).toEqual(["", "x"]);
  });
});

describe("detail", () => {
  it("scales SHAP bars to the largest contribution and marks raising and lowering", () => {
    const r = reasonRows([{feature: "a", impact: 0.2, display: "x"}, {feature: "b", impact: -0.1, value: 4}, {feature: "c"}]);
    expect(r.map((x) => [x.raises, x.share, x.max, x.shown])).toEqual([[true, 0.2, 0.2, "x"], [false, 0.1, 0.2, "4"], [true, 0, 0.2, ""]]);
    expect(reasonRows(undefined)).toEqual([]);
  });
  it("labels the ledger entries an alert_action_void entry voided", () => {
    const rows = timelineRows([{hash: "a", type: "alert_action"}, {hash: "b", type: "alert_action"}, {hash: "c", type: "alert_action_void", voids: ["b"], reason: "wrong alert"}]);
    expect(rows.map((r) => r.voided)).toEqual([null, "voided (wrong alert)", null]);
  });
});

describe("scoring", () => {
  it("lists the stages in engine order; an L1 exit marks L2 as not run", () => {
    const s = cascadeStages({l1_score: 0.0017, layer_exit: "L1", risk: 0.00029, band: "safe", decision: "Approve", latency_ms: 0.25, cascade_risk: 0.0017, format_free_risk: 0.00029});
    expect(s.map((x) => x.k)).toEqual(["l1", "xgb", "lgbm", "cascade", "free", "served"]);
    expect([s[1].value, s[2].value]).toEqual(["not run", "not run"]);
    expect(s[0].note).toContain(`below ${L1_THRESHOLD.toFixed(3)}`);
    expect(s.at(-1)!.note).toBe("safe band: Approve · 0.25 ms");
  });
  it("shows both L2 scores and the pair risk when the payment reached L2", () => {
    const s = cascadeStages({l1_score: 0.5, layer_exit: "L2", l2_xgb: 0.9, l2_lgbm: 0.8, pair_risk: 0.7, risk: 0.9, band: "high", decision: "Block + STR draft"});
    expect(s.map((x) => [x.k, x.value])).toEqual([["l1", "0.5000"], ["xgb", "0.9000"], ["lgbm", "0.8000"], ["pair", "0.7000"], ["served", "0.9000"]]);
    expect(s[0].note).toContain("escalated to L2");
  });
  it("orders features as the model does, spells out format and currency codes, and shows a missing value as none", () => {
    const rows = featureRows({cur_code: cascade.cur_codes["Rupee"], zzz: 1.23456789, log_usd: 7.8319848883, fmt_code: cascade.fmt_codes["Wire"], s_gap_out: null});
    expect(rows).toEqual([["log_usd", "7.832"], ["fmt_code", "Wire"], ["cur_code", "Rupee"], ["s_gap_out", "none"], ["zzz", "1.2346"]]);
    expect(featureRows(undefined)).toEqual([]);
  });
  it("builds the request or says what is missing", () => {
    const ok = {timestamp: "2026-12-07T10:00", from_bank: "011", from_account: " A1 ", to_bank: "0300", to_account: "C1", amount_paid: "185000", payment_currency: "Rupee", payment_format: "Wire"};
    expect(scoreBody(form(ok)).body).toEqual({timestamp: "2026-12-07 10:00", from_bank: "011", from_account: "A1", to_bank: "0300", to_account: "C1", amount_paid: 185000, payment_currency: "Rupee", payment_format: "Wire"});
    expect(scoreBody(form({...ok, to_account: " "})).error).toBe("Payee account is needed.");
    expect(scoreBody(form({...ok, amount_paid: "0"})).error).toMatch(/above 0/);
    expect(scoreBody(form({...ok, amount_paid: "abc"})).error).toMatch(/above 0/);
  });
  it("stamps now in UTC to the minute", () => {
    expect(nowStamp(new Date("2026-12-07T10:05:59Z"))).toBe("2026-12-07 10:05");
  });
});

describe("batch upload", () => {
  const head = "timestamp,from_bank,from_account,to_bank,to_account,amount_paid,payment_currency,payment_format";
  it("parses quoted fields, doubled quotes, CRLF and skips blank lines", () => {
    expect(csvRows('a,"b,c","d ""e"""\r\n\r\nx,y,z\n')).toEqual([["a", "b,c", 'd "e"'], ["x", "y", "z"]]);
  });
  it("turns rows into payments with a numeric amount; columns may be in any order and receiving_currency is optional", () => {
    const r = batchPayments(`﻿${head},receiving_currency\n2022-09-01 10:00,011,A1,0300,"C,1",100.5,Euro,Wire,Rupee\n`);
    expect(r.payments).toEqual([{timestamp: "2022-09-01 10:00", from_bank: "011", from_account: "A1", to_bank: "0300", to_account: "C,1", amount_paid: 100.5, payment_currency: "Euro", payment_format: "Wire", receiving_currency: "Rupee"}]);
  });
  it("keeps only known columns, so unknown headers and __proto__ are ignored", () => {
    const r = batchPayments(`${head},extra,__proto__\n2022-09-01 10:00,011,A1,0300,B1,5,Euro,Wire,x,{"polluted":1}\n`);
    expect(r.payments).toEqual([{timestamp: "2022-09-01 10:00", from_bank: "011", from_account: "A1", to_bank: "0300", to_account: "B1", amount_paid: 5, payment_currency: "Euro", payment_format: "Wire"}]);
    expect(Object.getPrototypeOf(r.payments![0])).toBe(Object.prototype);
    expect(({} as any).polluted).toBeUndefined();
  });
  it("refuses a header row with a repeated column", () => {
    expect(batchPayments(`${head},amount_paid\n1,2,3,4,5,6,7,8,9`).error).toBe('The header row repeats the column "amount_paid".');
  });
  it("refuses what the server would: empty, missing columns, no rows, a bad amount, too many rows", () => {
    expect(batchPayments("").error).toMatch(/empty/);
    expect(batchPayments("timestamp,amount_paid\n1,2").error).toMatch(/missing: from_bank/);
    expect(batchPayments(head).error).toMatch(/no payment/);
    expect(batchPayments(`${head}\n2022-09-01,0,A,0,B,-5,Euro,Wire`).error).toBe("Row 2: amount_paid must be a number above 0.");
    expect(batchPayments(head + "\nt,a,b,c,d,1,Euro,Wire".repeat(BATCH_MAX + 1)).error).toMatch(/At most 20,000/);
  });
});

describe("alert link", () => {
  it("an /assess alert is stored under its alert_id (event_id null), so /v2/transactions/{id} takes the alert id", () => {
    expect(txnHref("A-000123")).toBe("#/transactions/A-000123");
    expect(txnHref("a/b c")).toBe("#/transactions/a%2Fb%20c");
  });
});

describe("assess signals and live facts", () => {
  it("sends only what was given, in the server's field names", () => {
    expect(assessSignals(form({message: " ", call_minutes: ""})).body).toEqual({});
    expect(assessSignals(form({message: "pay now", consent: "on", remote_access_app: "on", sim_swap_hours: "0", call_minutes: "12.5"})).body)
      .toEqual({message: "pay now", consent: true, session: {remote_access_app: true, sim_swap_hours: 0, call_minutes: 12.5}});
    const rs = readFileSync(fileURLToPath(new URL("../../crates/rusetect-server/src/inputs.rs", import.meta.url)), "utf8");
    for (const [k] of [...SESSION_FLAGS, ...SESSION_NUMBERS]) expect(rs).toContain(`pub ${k}:`);
  });
  it("refuses a message without consent, an oversized one and a bad number", () => {
    expect(assessSignals(form({message: "pay now"})).error).toMatch(/consent/);
    expect(assessSignals(form({message: "x".repeat(5001), consent: "on"})).error).toMatch(/at most 5,000/);
    for (const v of ["-1", "abc"]) expect(assessSignals(form({hesitation_s: v})).error).toMatch(/0 or more/);
  });
  it("a live event's extra facts are shown when stored, else null", () => {
    expect(liveFacts({}).map(([, v]) => v)).toEqual([null, null, null, null]);
    expect(liveFacts({received_at: "2026-01-01T00:00:00Z", payment_decision: "Approve", context_band: "high", pramaan: {decision: "deny_otp_reverify", risk_score: 0.8123, raised: true}}).map(([, v]) => v))
      .toEqual(["2026-01-01T00:00:00Z", "Approve", "high", "deny otp reverify · risk 0.812 · raised the final decision"]);
  });
});
