// Section D figures: the typing verifier's test result and the account-takeover simulation, imported at build time from the committed
// result files. Nothing here is typed by hand; each fact names its file and key and the page prints that as the caption.
import typed from "../../../research/out/keyrecs_eval.json";
import pramaan from "../../../research/out/pramaan_eval.json";
import {fact} from "./facts";

const A = "research/out/keyrecs_eval.json", P = "research/out/pramaan_eval.json";
export const BH_SOURCES = [A, P];

// the second session: the owner enrolled in the first one and came back
const t = (n: "1_sample" | "3_sample", k: string) => fact(A, typed, ["keyrecs_people", "keyrecs_gbm", "with_holds", `${n}_session_2`, k]);
const row = (n: "1_sample" | "3_sample") => ({
  attempts: t(n, "attempts"), auc: t(n, "roc_auc"), eer: t(n, "equal_error_rate"), falseAlarm: t(n, "false_alarm_rate"), caught: t(n, "impostors_caught"),
});
export const typingTest = {
  chosen: fact<string>(A, typed, ["chosen"]),
  people: fact(A, typed, ["people"]),
  dataset: fact<string>(A, typed, ["dataset"]),
  one: row("1_sample"),
  three: row("3_sample"),
  few: fact(A, typed, ["enrolled_with_3_samples", "keyrecs_people", "keyrecs_gbm", "with_holds", "1_sample_session_2", "impostors_caught"]),
  password: fact(A, typed, ["cmu_people", "chosen", "with_holds", "1_sample_session_5_to_8", "false_alarm_rate"]),
};

const arm = "with_behaviour";
const p = (who: "pramaan" | "rusetect", ...k: string[]) => fact(P, pramaan, [arm, who, ...k]);
export const simulation = {
  requests: fact(P, pramaan, [arm, "traffic", "requests"]),
  attacks: fact(P, pramaan, [arm, "traffic", "attack_requests"]),
  note: fact<string>(P, pramaan, ["note"]),
  check: {stopped: p("pramaan", "attack_requests_stopped"), challenged: p("pramaan", "genuine_challenged"), refused: p("pramaan", "genuine_refused")},
  rule: {stopped: p("rusetect", "attack_requests_stopped"), challenged: p("rusetect", "genuine_challenged"), refused: p("rusetect", "genuine_refused")},
  scenarios: Object.keys(pramaan.with_behaviour.pramaan.stopped_by_scenario).map((s) => ({
    name: s, check: p("pramaan", "stopped_by_scenario", s), rule: p("rusetect", "stopped_by_scenario", s),
  })),
};
