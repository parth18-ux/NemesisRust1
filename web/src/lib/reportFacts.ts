// Every number on the /report page, imported at build time from the committed result files (same pattern as facts.ts: each fact
// names its file and key, and the page prints that as the caption "source: results/…"). Nothing here is typed by hand.
import tabular from "../../../results/model_comparison_tabular.json";
import sequence from "../../../results/model_comparison_sequence.json";
import fullHI from "../../../results/full_eval_HI.json";
import fullLI from "../../../results/full_eval_LI.json";
import holdout from "../../../results/holdout_eval.json";
import driftV from "../generated/drift_validation.json"; // trimmed by scripts/extract-facts.mjs at build time
import driftA from "../../../results/drift_amlsim.json";
import livePath from "../../../results/live_path_audit.json";
import loadTest from "../../../results/load_test.json";
import scaleOut from "../../../results/scale_out_bench.json";
import e2e from "../../../results/e2e_bench.json";
import pilot from "../../../results/pilot_rehearsal.json";
import restore from "../../../results/standalone_restore.json";
import rollback from "../../../results/model_rollback_rehearsal.json";
import balabit from "../../../results/balabit_eval.json";
import baf from "../../../results/baf_variant_eval.json";
import scaleBench from "../../../results/scale_bench.json";
import retrain from "../../../results/retrain_extended.json";
import {fact} from "./facts";

const R = "results/";
/** The citation list of this page: the order of the numbers in its sources panel. */
export const SOURCES = ["model_comparison_tabular", "model_comparison_sequence", "full_eval_HI", "full_eval_LI", "holdout_eval", "drift_validation",
  "drift_amlsim", "live_path_audit", "load_test", "scale_out_bench", "e2e_bench", "pilot_rehearsal", "standalone_restore", "model_rollback_rehearsal",
  "balabit_eval", "baf_variant_eval", "scale_bench", "retrain_extended"].map((n) => `${R}${n}.json`);
const at = (name: string, json: unknown) => <T = number>(...p: Array<string | number>) => fact<T>(`${R}${name}.json`, json, p);
const keys = (o: object) => Object.keys(o);

// ---- 1. model comparisons: the payment models of both comparison files on one split
const tab = at("model_comparison_tabular", tabular), seq = at("model_comparison_sequence", sequence);
const modelRows = (f: ReturnType<typeof at>, json: {models: object}) => keys(json.models).map((name) => ({
  name, evaluation: f<string>("models", name, "evaluation"), family: f<string>("models", name, "family"),
  ap: f("models", name, "test", "average_precision"), roc: f("models", name, "test", "roc_auc"),
  precision: f("models", name, "test", "precision"), recall: f("models", name, "test", "recall"), f1: f("models", name, "test", "f1"),
}));
export const models = [...modelRows(tab, tabular), ...modelRows(seq, sequence)].sort((a, b) => b.ap.v - a.ap.v);
export const dataset = {
  name: tab<string>("dataset", "name"), rows: tab("dataset", "rows"), positives: tab("dataset", "positives"), split: tab<string>("dataset", "split"),
  trainPositives: tab("dataset", "train_positives"), testRows: tab("dataset", "test_rows"), testPositives: tab("dataset", "test_positives"),
  testPrevalence: tab("dataset", "test_prevalence"),
};

// ---- 2. full evaluations: every payment of the file streamed through the live path, in time order
const LEVELS: Array<[string, string, string]> = [
  ["Payment model", "payment_model", "verify_or_more"], ["Payment model", "payment_model", "hold_or_more"], ["Payment model", "payment_model", "block"],
  ["Context layer alone", "context_layer_alone", "verify_or_more"], ["Context layer alone", "context_layer_alone", "hold_or_more"],
  ["Combined final", "combined_final", "verify_or_more"], ["Combined final", "combined_final", "hold_or_more"],
];
function evaluation(name: string, json: unknown) {
  const f = at(name, json);
  return {
    dataset: f<string>("dataset"), ruleset: f<string>("ruleset"), protocol: f<string>("protocol"), payments: f("payments_total"), scored: f("scored_payments"),
    laundering: f("scored_laundering"), prAuc: f("live_model_pr_auc"), rocAuc: f("live_model_roc_auc"), l1Pass: f("l1_pass_rate"), l1Kept: f("l1_laundering_kept"),
    levels: LEVELS.map(([label, g, l]) => ({label, band: l, flagged: f("levels", g, l, "flagged"), rate: f("levels", g, l, "flag_rate"),
      caught: f("levels", g, l, "laundering_caught"), recall: f("levels", g, l, "recall"), precision: f("levels", g, l, "precision")})),
    rings: f("rings", "payment_model", "block", "rings_in_scored_period"), ringsCaught: f("rings", "payment_model", "block", "rings_caught"),
    ringRate: f("rings", "payment_model", "block", "rate"),
    typologies: keys((json as any).rings.payment_model.block.by_typology).map((t) => ({name: t,
      rings: f("rings", "payment_model", "block", "by_typology", t, "rings"), caught: f("rings", "payment_model", "block", "by_typology", t, "caught"),
      rate: f("rings", "payment_model", "block", "by_typology", t, "rate")})),
    cases: f("l4_cases_from_blocks"), casesHolds: f("l4_cases_from_holds"), casesMerged: f("l4_cases_from_holds_entity_merged"),
    muleFlagged: f("mule_signature", "flagged"), mulePrecision: f("mule_signature", "precision"),
    caveats: keys((json as any).caveats).map((i) => f<string>("caveats", i)),
  };
}
export const evalHI = evaluation("full_eval_HI", fullHI);
export const evalLI = evaluation("full_eval_LI", fullLI);

// ---- 3. holdout: a message set and a payment ablation the rules were frozen before
const ho = at("holdout_eval", holdout);
const setting = (s: string) => ({scam: ho("A_message_holdout", "by_setting", s, "scam_verify_or_more"), legit: ho("A_message_holdout", "by_setting", s, "legit_verify_or_more")});
const ablation = (k: string) => ({flagged: ho("B_payment_ablation_ibm", k, "flagged_verify_or_more"), caught: ho("B_payment_ablation_ibm", k, "laundering_caught"),
  laundering: ho("B_payment_ablation_ibm", k, "laundering"), recall: ho("B_payment_ablation_ibm", k, "recall")});
export const hold = {
  ruleset: ho<string>("ruleset"), messages: ho("A_message_holdout", "messages"), scam: ho("A_message_holdout", "scam"), legit: ho("A_message_holdout", "legitimate"),
  settings: ["worst", "new", "none"].map((s) => ({name: s, ...setting(s)})),
  keyword: {scam: ho("A_message_holdout", "keyword_baseline", "scam_flagged"), legit: ho("A_message_holdout", "keyword_baseline", "legit_flagged")},
  payments: ho("B_payment_ablation_ibm", "payments"),
  ablations: [["Full", "full"], ["Without transaction domain", "without_transaction"], ["Without graph domain", "without_graph"]].map(([label, k]) => ({label, ...ablation(k)})),
  note: ho<string>("B_payment_ablation_ibm", "note"),
  caveats: keys(holdout.caveats).map((i) => ho<string>("caveats", i)),
};

// ---- 4. drift: replay of the served drift monitor over the validation weeks, and over the AMLSim stream
const dv = at("drift_validation", driftV), da = at("drift_amlsim", driftA);
export const drift = {
  chosen: dv("chosen_window"), reference: dv<string>("full_history", "windows", "250000", "final", "reference"),
  windows: (["full_history", "demo_history"] as const).flatMap((h) => keys(driftV[h].windows).map((w) => ({
    history: h, window: Number(w), checks: dv(h, "windows", w, "checks"), ok: dv(h, "windows", w, "check_status", "ok"),
    warn: dv(h, "windows", w, "check_status", "warn"), alert: dv(h, "windows", w, "check_status", "alert"), psi: dv(h, "windows", w, "final", "score_psi"),
    status: dv<string>(h, "windows", w, "final", "status")}))),
  amlsim: {rows: da("rows"), window: da("window"), expected: da<string>("expected"), result: da<string>("result"), asExpected: da<boolean>("as_expected")},
};

// ---- 5. load test of the older Python service, the Redis scale-out, and the end-to-end HTTP bench of the Rust server
const lt = at("load_test", loadTest), so = at("scale_out_bench", scaleOut), eb = at("e2e_bench", e2e);
export const load = {
  requests: lt("requests"), workers: lt("workers"), errors: lt("errors"), rps: lt("throughput_rps"), p50: lt("latency_ms", "p50"), p95: lt("latency_ms", "p95"),
  p99: lt("latency_ms", "p99"), target: lt<string>("target"), met: lt<boolean>("met"), machine: lt<string>("machine"),
};
export const scale = {
  payments: so("payments"), cores: so("cores"), note: so<string>("note"),
  workers: [0, 1].map((i) => ({workers: so("throughput", i, "workers"), pps: so("throughput", i, "payments_per_second"), bytes: so("throughput", i, "redis_bytes_per_account")})),
  rate: so("latency", "target_rate_per_second"), p50: so("latency", "p50_ms"), p95: so("latency", "p95_ms"), p99: so("latency", "p99_ms"),
};
export const bench = {
  scope: eb<string>("scope"), requests: eb("requests_per_level"), cpus: eb("machine", "logical_cpus"),
  rows: keys(e2e.results).flatMap((mode) => keys((e2e.results as any)[mode]).flatMap((route) => (e2e.results as any)[mode][route].map((_: unknown, i: number) => {
    const p = ["results", mode, route, i] as const;
    return {mode, route, concurrency: eb(...p, "concurrency"), errors: eb(...p, "errors"), rps: eb(...p, "throughput_rps"),
      p50: eb(...p, "latency_ms", "p50"), p95: eb(...p, "latency_ms", "p95"), p99: eb(...p, "latency_ms", "p99")};
  }))),
};

// ---- 6. live-path audit: the served score on the validation and test weeks
const lp = at("live_path_audit", livePath);
const lpCol = (s: "validation" | "test") => ({
  rows: lp(s, "rows"), positives: lp(s, "positives"), ap: lp(s, "average_precision", "live_score"), apXgb: lp(s, "average_precision", "l2_xgboost_alone"),
  apLgbm: lp(s, "average_precision", "l2_lightgbm_alone"), l1Pass: lp(s, "l1_pass_rate"), l1Recall: lp(s, "l1_recall"),
  blockPrecision: lp(s, "block_band_committed_threshold", "precision"), blockRecall: lp(s, "block_band_committed_threshold", "recall"),
  holdOrBlock: lp(s, "hold_or_block_rate"), stepUp: lp(s, "step_up_or_above_rate"),
});
export const audit = {
  validation: lpCol("validation"), test: lpCol("test"), note: lp<string>("note"),
  retunedPrecision: lp("test", "block_band_if_retuned_on_validation", "precision"), retunedRecall: lp("test", "block_band_if_retuned_on_validation", "recall"),
};

// ---- 7. rehearsals: shadow pilot, restore drill, model rollback
const pr = at("pilot_rehearsal", pilot), rs = at("standalone_restore", restore), rb = at("model_rollback_rehearsal", rollback);
export const pilotRun = {
  what: pr<string>("what"), sent: pr("first_pass", "sent"), accepted: pr("first_pass", "accepted"), failed: pr("first_pass", "failed"),
  replayed: pr("second_pass", "replayed"), sameResult: pr("second_pass_same_result"), ledger: pr("ledger_entries"), chainValid: pr<boolean>("ledger_chain_valid"),
  p50: pr("latency_ms", "server_p50"), p95: pr("latency_ms", "server_p95"), latencyNote: pr<string>("latency_ms", "note"),
  actions: keys(pilot.decisions_by_action).map((a) => ({name: a, n: pr("decisions_by_action", a)})),
  driftStatus: pr<string>("drift", "status"), driftReasons: keys(pilot.drift.reasons).map((i) => pr<string>("drift", "reasons", i)),
  reviews: pr("fixed_budget", "ranking", "rusetect", "reviews"), found: pr("fixed_budget", "ranking", "rusetect", "confirmed_cases_found"),
  foundRecall: pr("fixed_budget", "ranking", "rusetect", "confirmed_case_recall"), incumbentFound: pr("fixed_budget", "ranking", "incumbent", "confirmed_cases_found"),
  incumbentRecall: pr("fixed_budget", "ranking", "incumbent", "confirmed_case_recall"), cases: pr("fixed_budget", "ranking", "confirmed_cases"),
};
export const restoreDrill = {
  pass: rs<boolean>("pass"), fixture: rs("fixture_payments"), replayed: rs("replayed"), ledger: rs("durable_records", "ledger"), alerts: rs("durable_records", "alerts"),
  anonymous: rs("authorization", "anonymous_evidence"), viewer: rs("authorization", "viewer_review"),
  checks: [["signing identity preserved", "signing_identity_preserved"], ["original and restored signatures verify", "original_and_restored_signatures_verify"],
    ["alert and analyst action preserved", "alert_and_analyst_action_preserved"], ["regenerated pack hash unchanged", "regenerated_pack_hash_unchanged"]]
    .map(([label, k]) => ({label, ok: rs<boolean>(k)})),
  auditBefore: rs("app_audit_entries_before"), auditAfter: rs("app_audit_entries_after"),
};
export const rollbackRun = {
  status: rb<string>("status"), promotion: rb<string>("promotion"),
  steps: [0, 1, 2].map((i) => ({step: rb<string>("steps", i, "step"), release: rb<string>("steps", i, "release"), ready: rb("steps", i, "ready_after_s"), hash: rb<string>("steps", i, "hash_check")})),
};

// ---- 8. results the old report.html carried: mouse dynamics, the account-opening gate on every BAF variant, engine state, retraining
const bl = at("balabit_eval", balabit), bf = at("baf_variant_eval", baf), sb = at("scale_bench", scaleBench), rt = at("retrain_extended", retrain);
export const mouse = {dataset: bl<string>("dataset"), at10: bl("summary", "first_10_actions", "median_user_auc"), at50: bl("summary", "first_50_actions", "median_user_auc")};
const bafRow = (name: string, path: string[]) => ({name, set: bf<string>(...path, "set"), roc: bf(...path, "roc_auc"), recall: bf(...path, "with_age_thresholds", "recall"),
  fpr: bf(...path, "with_age_thresholds", "fpr"), parity: bf(...path, "with_age_thresholds", "fpr_parity_ratio")});
export const bafRows = [bafRow("Base (benchmark test)", ["base_test_months_6_7"]), ...keys(baf.variants).map((v) => bafRow(v, ["variants", v, "months_6_7"]))];
export const bafNotes = keys(baf.notes).map((i) => bf<string>("notes", i));
export const engine = {
  payments: sb("engine", "payments"), note: sb<string>("note"), agreement: sb("agreement_bloom_vs_exact", "decision_agreement"),
  layouts: (["engine", "exact", "bloom"] as const).map((k) => ({name: k, pps: sb(k, "payments_per_second"), stateMb: sb(k, "state_mb"), peakMb: sb(k, "peak_mb")})),
};
export const retrained = {
  rule: rt<string>("adoption_rule"), adopt: rt<boolean>("adopt"),
  rows: ["current", "retrain_HI", "retrain_HI_LI"].flatMap((c) => ["HI", "LI"].map((d) => {
    const p = ["candidates", c, d, "test"];
    return {candidate: c, data: d, ap: rt(...p, "pr_auc"), verify: rt(...p, "caught_at_verify_volume", "caught"), hold: rt(...p, "caught_at_hold_volume", "caught"),
      verifyAlerts: rt(...p, "caught_at_verify_volume", "alerts"), holdAlerts: rt(...p, "caught_at_hold_volume", "alerts")};
  })),
};
