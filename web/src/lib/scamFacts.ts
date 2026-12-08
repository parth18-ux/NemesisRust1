// Scam intelligence (section C): model figures taken from the committed result files at build time. Each fact names its
// file and key, and the page prints that as the caption. Nothing here is typed by hand.
import message from "../../../results/message_model_eval.json";
import sanctions from "../../../research/out/sanctions_eval_v2.json";
import payee from "../../../research/out/payee_check_eval_v2.json";
import {fact} from "./facts";

const M = "results/message_model_eval.json", S = "research/out/sanctions_eval_v2.json", P = "research/out/payee_check_eval_v2.json";

export const thresholds = {caution: fact(M, message, ["thresholds", "caution"]), high: fact(M, message, ["thresholds", "high"])};

const checks = (src: string, json: {checks: Record<string, boolean>}) =>
  Object.keys(json.checks).map((k) => ({name: k, ...fact<boolean>(src, json, ["checks", k])}));

export const sanctionsV2 = {
  threshold: fact(S, sanctions, ["v2", "threshold"]),
  precision: fact(S, sanctions, ["v2", "fresh_test", "precision"]),
  recall: fact(S, sanctions, ["v2", "fresh_test", "recall"]),
  adopted: fact<boolean>(S, sanctions, ["adopted"]),
  checks: checks(S, sanctions),
};

export const payeeV2 = {
  tHi: fact(P, payee, ["t_hi"]), tLo: fact(P, payee, ["t_lo"]),
  precision: fact(P, payee, ["fresh_test", "v2", "match_precision"]),
  sameClose: fact(P, payee, ["fresh_test", "v2", "same_match_or_close"]),
  adopted: fact<boolean>(P, payee, ["adopted"]),
  checks: checks(P, payee),
};

/** Result files this page reads, in the order of the citations in its sources panel. */
export const SCAM_SOURCES = [M, S, P];
/** Where the live figures on this page come from, listed last in the sources panel. */
export const SCAM_LIVE = "GET /api/v2/messages, /v2/message-model, /v2/campaigns, /v2/alerts, /v2/consortium";
