// Section D figures: the typing verifier's test result and the account-takeover simulation, imported at build time from the committed
// result files. Nothing here is typed by hand; each fact names its file and key and the page prints that as the caption.
import typed from "../../../research/out/typing_holds_eval.json";
import pramaan from "../../../research/out/pramaan_eval.json";
import {fact} from "./facts";

const A = "research/out/typing_holds_eval.json", P = "research/out/pramaan_eval.json";
export const BH_SOURCES = [A, P];

const t = (n: "1_sentence" | "3_sentence", k: string) => fact(A, typed, ["test", "aalto_holds", "with_holds_all_attempts", n, k]);
const row = (n: "1_sentence" | "3_sentence") => ({
  attempts: t(n, "attempts"), auc: t(n, "roc_auc"), eer: t(n, "equal_error_rate"), falseAlarm: t(n, "false_alarm_rate"), caught: t(n, "impostors_caught"),
});
export const typingTest = {
  chosen: fact<string>(A, typed, ["chosen"]),
  people: fact(A, typed, ["people", "test"]),
  dataset: fact<string>(A, typed, ["dataset"]),
  one: row("1_sentence"),
  three: row("3_sentence"),
  otherDays: fact(A, typed, ["chosen_on_cmu_people", "with_holds_all_attempts", "1_sentence", "false_alarm_rate"]),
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
