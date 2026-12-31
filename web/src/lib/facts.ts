// Every number on the landing page, imported at build time from the committed result files. Nothing here is typed by hand:
// each fact names its file and key, and the page prints that as the caption ("source: results/…").
import fullEval from "../../../results/full_eval_HI.json";
import tabular from "../../../results/model_comparison_tabular.json";
import sequence from "../../../results/model_comparison_sequence.json";
import livePath from "../../../results/live_path_audit.json";
import message from "../../../results/message_model_eval.json";
import l0 from "../../../results/retrain_l0_variants.json";
import typed from "../../../research/out/typing_holds_eval.json";
import e2e from "../../../results/e2e_bench.json";
import pramaan from "../../../research/out/pramaan_eval.json";

export type Fact<T = number> = {v: T; source: string; key: string};

/** The value at `path` in a result file; throws when it is missing, so a renamed key fails the tests instead of showing blank. */
export function fact<T = number>(source: string, json: unknown, path: Array<string | number>): Fact<T> {
  const v = path.reduce<any>((o, k) => (o == null ? undefined : o[k]), json);
  if (v === undefined || v === null || (typeof v === "number" && !Number.isFinite(v))) throw new Error(`${source}: no ${path.join(".")}`);
  return {v, source, key: path.join(".")};
}

const F = "results/full_eval_HI.json", T = "results/model_comparison_tabular.json", S = "results/model_comparison_sequence.json";
const fe = (...p: Array<string | number>) => fact(F, fullEval, p);

export const funnel = {
  payments: fe("scored_payments"),
  laundering: fe("scored_laundering"),
  l1PassRate: fe("l1_pass_rate"),
  l1Kept: fe("l1_laundering_kept"),
  blockFlagged: fe("levels", "payment_model", "block", "flagged"),
  blockCaught: fe("levels", "payment_model", "block", "laundering_caught"),
  blockPrecision: fe("levels", "payment_model", "block", "precision"),
  blockRecall: fe("levels", "payment_model", "block", "recall"),
  cases: fe("l4_cases_from_blocks"),
  rings: fe("rings", "payment_model", "block", "rings_in_scored_period"),
  ringsCaught: fe("rings", "payment_model", "block", "rings_caught"),
  ringRate: fe("rings", "payment_model", "block", "rate"),
};

/** Ring typologies caught at block level, highest rate first. */
export const typologies = Object.keys(fullEval.rings.payment_model.block.by_typology)
  .map((t) => ({name: t, ...fe("rings", "payment_model", "block", "by_typology", t, "rate")}))
  .sort((a, b) => b.v - a.v);

/** The payment-model scoreboard: test-period PR-AUC (average precision) of every model in both comparisons, best first. */
export const scoreboard = [
  ...Object.keys(tabular.models).map((m) => ({name: m, ...fact(T, tabular, ["models", m, "test", "average_precision"])})),
  ...Object.keys(sequence.models).map((m) => ({name: m, ...fact(S, sequence, ["models", m, "test", "average_precision"])})),
].sort((a, b) => b.v - a.v);

/** One tabular model's test PR-AUC. */
export const modelAp = (m: string) => fact(T, tabular, ["models", m, "test", "average_precision"]);

export const dataset = {
  rows: fact(T, tabular, ["dataset", "rows"]),
  positives: fact(T, tabular, ["dataset", "positives"]),
  split: fact<string>(T, tabular, ["dataset", "split"]),
  testPrevalence: fact(T, tabular, ["dataset", "test_prevalence"]),
};

const LP = "results/live_path_audit.json";
export const live = {
  ap: fact(LP, livePath, ["test", "average_precision", "live_score"]),
  xgbAlone: fact(LP, livePath, ["test", "average_precision", "l2_xgboost_alone"]),
  lgbmAlone: fact(LP, livePath, ["test", "average_precision", "l2_lightgbm_alone"]),
};

export const lure = fact("results/message_model_eval.json", message, ["served_decision", "india", "high", "precision"]);

const L0 = "results/retrain_l0_variants.json", L0T = ["candidates", "retrain_variants", "Base", "test_months_6_7"];
export const onboarding = {
  parity: fact(L0, l0, [...L0T, "fpr_parity"]),
  parityBefore: fact(L0, l0, ["candidates", "current", "Base", "test_months_6_7", "fpr_parity"]),
  recall: fact(L0, l0, [...L0T, "recall"]),
  fpr: fact(L0, l0, [...L0T, "fpr"]),
};

export const typing = {
  auc: fact("research/out/typing_holds_eval.json", typed, ["test", "aalto_holds", "with_holds_all_attempts", "1_sentence", "roc_auc"]),
  people: fact("research/out/typing_holds_eval.json", typed, ["people", "test"]),
};

export const latency = fact("results/e2e_bench.json", e2e, ["results", "memory", "POST /api/v2/payment", 0, "latency_ms", "p50"]);
export const latencyConcurrency = fact("results/e2e_bench.json", e2e, ["results", "memory", "POST /api/v2/payment", 0, "concurrency"]);

const P = "research/out/pramaan_eval.json";
export const takeover = {
  check: fact(P, pramaan, ["without_behaviour", "pramaan", "attack_requests_stopped"]),
  rule: fact(P, pramaan, ["without_behaviour", "rusetect", "attack_requests_stopped"]),
};

/** Every fact inside any nested value (objects, arrays), in order. */
export function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}
export const collect = (x: unknown) => [...walk(x)];

/** Formatting: numbers as the files hold them, shown in a fixed style. */
export const fmt = {
  int: (n: number) => n.toLocaleString("en-US"),
  pct: (x: number, d = 1) => `${(x * 100).toFixed(d)}%`,
  dec: (x: number, d = 3) => x.toFixed(d),
};

/** Every source file the facts above use, in a fixed order: the numbers of the citations in the sources panel. */
export const SOURCES = [F, T, S, LP, "results/message_model_eval.json", L0, "research/out/typing_holds_eval.json", "results/e2e_bench.json", P];
/** The citation number of a fact's file (1-based). */
export const citeNo = (f: Fact<unknown>, list = SOURCES) => {
  const i = list.indexOf(f.source);
  if (i < 0) throw new Error(`${f.source} is not in its sources list`);
  return i + 1;
};
