import {describe, it, expect} from "vitest";
import {ApiError} from "../src/lib/api";
import {customerView, digraphsOf, duressRecord, failText, formOf, identityBody, onboardBody, onboardProblem, pillOf, takeoverBody, takeoverProblem, PRESETS, sessionRows,
  rhythm, synthetic, typedSample, typingKind, enrolStatus} from "../src/lib/behaviour";
import {simulation, typingTest} from "../src/lib/behaviourFacts";

describe("typing capture", () => {
  it("averages the key-down gaps per letter pair and drops gaps outside 20 to 1500 ms and non-letters", () => {
    const ev: Array<[string, number]> = [["a", 0], ["b", 100], ["a", 200], ["b", 320], [" ", 400], ["c", 500], ["d", 510], ["e", 2100]];
    expect(digraphsOf(ev)).toEqual({ab: 110, ba: 100});
  });
  it("averages how long each letter key is held, also when the next key goes down first, and skips keys not yet released", () => {
    expect(digraphsOf([["a", 0, 90], ["b", 80, 200], ["a", 210, 320], [" ", 400, 480], ["c", 500, 510], ["d", 900]])).toEqual({a: 100, ab: 80, b: 120, ba: 130, cd: 400});
  });
  it("needs 5 letter pairs", () => {
    expect("error" in typedSample("abcd".split("").map((k, i) => [k, i * 100, i * 100 + 90]))).toBe(true); // hold times are not pairs
    expect(typedSample([["a", 0], ["b", 100]])).toEqual({error: "Type the sentence first: 1 letter pairs captured, at least 5 are needed."});
    const ev: Array<[string, number]> = "abcdefg".split("").map((k, i) => [k, i * 100]);
    expect("digraphs" in typedSample(ev)).toBe(true);
  });
  it("draws the enrolled range and counts how much of a sample is inside it", () => {
    const r = rhythm([{th: 100, he: 90}, {th: 140, he: 110}], [{th: 120, he: 300, qu: 80}])!;
    expect(r.pairs).toEqual(["th", "he", "qu"]);
    expect(r.band).toEqual([{lo: 100, hi: 140}, {lo: 90, hi: 110}, null]);
    expect(r.inside).toEqual([[1, 2]]);
    expect(r.max).toBe(300);
    expect(rhythm([], [{zz: 100}])).toBeNull();
  });
  it("synthetic owner and impostor differ and are repeatable", () => {
    const o1 = synthetic("owner", 11), o2 = synthetic("owner", 11), imp = synthetic("impostor", 7);
    expect(o1).toEqual(o2);
    expect(Object.keys(o1).length).toBeGreaterThan(5);
    const k = Object.keys(o1)[0];
    expect(Math.abs(o1[k] - imp[k])).toBeGreaterThan(30);
  });
  it("names the result kind and the enrolment status", () => {
    expect([{anomaly: true, ready: true}, {ready: true}, {ready: false}].map(typingKind)).toEqual(["anomaly", "match", "not_ready"]);
    expect(enrolStatus("acc", {sessions: 2, ready: false})).toBe("2 enrolment session(s) stored for acc; profile needs at least 3.");
  });
});

describe("request bodies", () => {
  it("account takeover: blank SIM is null, ts is passed through, numbers are numbers", () => {
    const b = takeoverBody("u", 1000, PRESETS.swap) as any;
    expect([b.user_id, b.ts, b.device.device_id, b.device.sim_change_hours, b.behaviour.input_events, b.transaction.amount]).toEqual(["u", 1000, "attacker-phone", 1, 2, 60000]);
    expect((takeoverBody("u", 1, PRESETS.owner) as any).device.sim_change_hours).toBeNull();
  });
  it("account takeover: refuses a negative amount and a bad SIM, in the old wording", () => {
    expect(takeoverProblem({...PRESETS.owner, amount: "-1"})).toBe("Amount must be a number of 0 or more.");
    expect(takeoverProblem({...PRESETS.owner, events: ""})).toBe("Input events must be a number of 0 or more.");
    expect(takeoverProblem({...PRESETS.owner, sim: "x"})).toBe("SIM change hours must be a number of 0 or more.");
    expect(takeoverProblem(PRESETS.coached)).toBeNull();
  });
  it("identity: splits the enrolled list and nulls the blanks", () => {
    expect(identityBody({dev: " ", enrolled: "a, b,,c", sim: ""})).toEqual({device_hash: null, enrolled_device_hashes: ["a", "b", "c"], sim_swap_hours: null});
  });
  it("onboarding: form values go over the sample, other fields stay", () => {
    const sample = {customer_age: 40, income: 0.4, device_os: "linux", email_is_free: 0, phone_mobile_valid: 0, phone_home_valid: 1, name_email_similarity: 0.5, credit_risk_score: 77, zip_count_4w: 717};
    const f = formOf(sample);
    expect(f).toMatchObject({age: "40", os: "linux", freeEmail: false, homeValid: true});
    expect(onboardBody(sample, {...f, age: "25", freeEmail: true})).toMatchObject({customer_age: 25, email_is_free: 1, zip_count_4w: 717, phone_home_valid: 1});
    expect(onboardProblem({...f, age: "4.5"})).toMatch(/whole number/);
    expect(onboardProblem({...f, credit: ""})).toMatch(/Credit risk score/);
    expect(onboardProblem(f)).toBeNull();
  });
});

describe("duress", () => {
  const duress = {result: "duress", shown_to_customer: "Payment successful", funds: "held", trusted_contacts_alerted: 1, fraud_desk: "priority alert"};
  it("the customer's screen is the same for a duress PIN and the normal PIN", () => {
    expect(customerView(duress)).toBe(customerView({result: "ok"}));
    expect(customerView(duress)).toBe("Payment successful");
  });
  it("the held funds appear only in the operator record, only for a duress match", () => {
    expect(duressRecord(duress)).toEqual([["Funds", "held"], ["Trusted contacts alerted", "1"], ["Fraud desk", "priority alert"]]);
    expect(duressRecord({result: "ok"})).toEqual([]);
    expect(customerView({result: "wrong_pin"})).not.toMatch(/success/i);
    expect(customerView({result: "not_registered"})).toMatch(/Register/);
  });
});

describe("session signals and errors", () => {
  const al = (id: string, d?: any) => ({alert_id: id, payment: {from_bank: "0100", from_account: "A"}, assessed: {final_decision: "hold", context: d ? {session_detail: d} : {}}});
  it("keeps alerts with session signals, caps the rows and counts them all", () => {
    const r = sessionRows([al("1"), al("2", {points: 3, cues: ["screen_share"], identity: {decision: "challenge"}, force_verify: true}), al("3", {points: 1})], 1);
    expect(r.total).toBe(2);
    expect(r.rows).toEqual([{id: "2", payer: "0100:A", points: 3, cues: ["screen_share"], coercion: "n/a", identity: "challenge", decision: "hold", forced: true}]);
  });
  it("a 422 is shown as invalid input, other errors with the client's explanation", () => {
    expect(failText(new ApiError(422, "bad pin"))).toBe("Refused as invalid input (bad pin)");
    expect(failText(new ApiError(400, "PINs are 4 to 6 digits"))).toContain("PINs are 4 to 6 digits");
    expect(pillOf("deny_otp_reverify")).toBe("p-bad");
    expect(pillOf("other")).toBe("p-info");
  });
});

describe("figures come from the result files", () => {
  it("reads the typing verifier test and the account-takeover simulation, each with its file", () => {
    expect(typingTest.one.auc).toMatchObject({source: "research/out/typing_holds_eval.json", key: "test.aalto_holds.with_holds_all_attempts.1_sentence.roc_auc"});
    expect(typingTest.three.auc.v).toBeGreaterThan(typingTest.one.auc.v);
    expect(simulation.check.stopped.source).toBe("research/out/pramaan_eval.json");
    expect(simulation.scenarios.length).toBeGreaterThan(0);
  });
});
