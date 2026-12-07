// Scam intelligence: the mappings, and every model figure equal to its value in the file it names.
import {describe, it, expect} from "vitest";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {cardRows, highlight, historyPath, lureRows, messageBody, newest, payBody, payShown, LURE_FEATURES} from "../src/lib/scam";
import * as sf from "../src/lib/scamFacts";
import type {Fact} from "../src/lib/facts";
import {SECTIONS} from "../src/workspace/sections";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (src: string) => JSON.parse(readFileSync(ROOT + src, "utf8"));
// a check name may hold dots ("a_fresh_recall_ge_0.95"): take the longest name that exists
const at = (json: any, key: string) => {
  let o = json, parts = key.split(".");
  while (parts.length) {
    let i = parts.length;
    while (i > 0 && !(parts.slice(0, i).join(".") in Object(o))) i--;
    if (!i) return undefined;
    o = o[parts.slice(0, i).join(".")]; parts = parts.slice(i);
  }
  return o;
};
function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (Array.isArray(x)) for (const y of x) yield* walk(y);
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}

describe("scam facts", () => {
  const list = [...walk([sf.thresholds, sf.sanctionsV2, sf.payeeV2])];
  it("each figure is from a listed file and equals the value there", () => {
    expect(list.length).toBeGreaterThan(10);
    for (const f of list) {
      expect(sf.SCAM_SOURCES, f.source).toContain(f.source);
      expect(at(read(f.source), f.key), `${f.source} ${f.key}`).toEqual(f.v);
    }
    for (const s of sf.SCAM_SOURCES) expect(list.some((f) => f.source === s), s).toBe(true);
  });
  it("lists every check of the two evaluations", () => {
    expect(sf.sanctionsV2.checks.map((c) => c.name)).toEqual(Object.keys(read("research/out/sanctions_eval_v2.json").checks));
    expect(sf.payeeV2.checks.length).toBe(Object.keys(read("research/out/payee_check_eval_v2.json").checks).length);
  });
  it("section C is a React page that cites those files", () => {
    const c = SECTIONS.find((s) => s.id === "scam")!;
    expect(c.page).toBeTypeOf("function");
    expect(c.sources).toEqual(sf.SCAM_SOURCES);
  });
});

describe("message model card", () => {
  it("maps the served-decision rows from the results file", () => {
    const file = read("results/message_model_eval.json");
    const rows = cardRows(file);
    expect(rows.map((r) => r.set)).toEqual(["india", "uci"]);
    expect(rows[0]).toMatchObject({cautionPrecision: file.served_decision.india.caution_or_high.precision, highRecall: file.served_decision.india.high.recall});
    expect(cardRows({})).toEqual([]);
  });
});

describe("highlight", () => {
  it("marks whole-word phrases case-insensitively, and the first of overlapping phrases wins", () => {
    const h = highlight("Your KYC is blocked. Do not tell anyone", ["kyc is blocked", "is blocked", "tell"]);
    expect(h.segs.filter((s) => s.mark).map((s) => s.text)).toEqual(["KYC is blocked", "tell"]);
    expect(h.segs.map((s) => s.text).join("")).toBe("Your KYC is blocked. Do not tell anyone");
    expect([...h.found]).toContain("kyc is blocked");
  });
  it("leaves normalised phrases unmarked, escapes regex characters, and keeps markup as text", () => {
    const h = highlight("pay <b>now</b> (urgent)", ["₹ amount", "(urgent)", "now"]);
    expect(h.segs.filter((s) => s.mark).map((s) => s.text)).toEqual(["now", "(urgent)"]);
    expect(h.found.has("₹ amount")).toBe(false);
    expect(h.segs.map((s) => s.text).join("")).toBe("pay <b>now</b> (urgent)");
    expect(highlight("x", ["  "]).segs).toEqual([{text: "x", mark: false}]);
  });
});

describe("request building", () => {
  it("refuses empty text and an account without a bank, and sends the link only with both", () => {
    expect(messageBody({text: "  ", channel: "sms", bank: "", account: ""})).toHaveProperty("error");
    expect(messageBody({text: "hi", channel: "sms", bank: "", account: "A1"})).toHaveProperty("error");
    expect(messageBody({text: "hi", channel: "sms", bank: "", account: ""})).toEqual({body: {text: "hi", channel: "sms"}});
    expect(messageBody({text: "hi", channel: "call", bank: "0101", account: "A1"})).toEqual({body: {text: "hi", channel: "call", account: "A1", bank: "0101"}});
  });
  it("builds the history query with only the filters given", () => {
    expect(historyPath("", "")).toBe("/v2/messages?limit=50");
    expect(historyPath(" UPI ", "high")).toBe("/v2/messages?limit=50&q=UPI&band=high");
  });
});

describe("demo payments after a message", () => {
  const sent = {text: "t", channel: "sms", bank: "0101", account: "W7V01"};
  it("builds the payment from the message's payer", () => {
    expect(payBody(sent, "upi", "x@upi", "2026-01-01 10:00")).toEqual({timestamp: "2026-01-01 10:00", from_bank: "0101", from_account: "W7V01", to_bank: "upi", to_account: "x@upi", amount_paid: 2500, payment_format: "ACH"});
  });
  it("shows the decision, decision_before_lure, the lure reasons and the prompt", () => {
    const r = {decision: "hold", band: "high", decision_before_lure: "allow", payer_prompt: "Pause", reasons: [{feature: "Payee named in a scam message", display: "x"}, {feature: "Amount", display: "y"}]};
    expect(payShown(r)).toEqual({decision: "hold", before: "allow", prompt: "Pause", lure: ["Payee named in a scam message: x"], tone: "p-bad"});
    expect(payShown({decision: "allow", reasons: []})).toMatchObject({before: "", prompt: "", lure: []});
  });
});

describe("lure rows and ledger", () => {
  it("keeps only alerts carrying a lure reason, with those reasons", () => {
    const mk = (...f: string[]) => ({assessed: {payment: {reasons: f.map((feature) => ({feature}))}}});
    const rows = lureRows([mk("Other"), mk("Other", LURE_FEATURES[1]), {}]);
    expect(rows.length).toBe(1);
    expect(rows[0][1].map((r) => r.feature)).toEqual([LURE_FEATURES[1]]);
  });
  it("shows the newest entries first and counts the rest", () => {
    expect(newest([1, 2, 3, 4], 2)).toEqual({shown: [4, 3], hidden: 2});
    expect(newest([1], 20)).toEqual({shown: [1], hidden: 0});
  });
});
