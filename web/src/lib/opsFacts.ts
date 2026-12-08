// Operations: every figure taken from the committed result files, imported at build time (see facts.ts). Each names its file
// and key, and the page prints that as the caption.
import restore from "../../../results/standalone_restore.json";
import rollback from "../../../results/model_rollback_rehearsal.json";
import pilot from "../../../results/pilot_rehearsal.json";
import load from "../../../results/load_test.json";
import audit from "../../../results/audit_exceptions.json";
import {fact, live} from "./facts";

const R = "results/standalone_restore.json", B = "results/model_rollback_rehearsal.json", P = "results/pilot_rehearsal.json";
const L = "results/load_test.json", A = "results/audit_exceptions.json";
const r = (...k: Array<string | number>) => fact(R, restore, k);
const p = (...k: Array<string | number>) => fact(P, pilot, k);
const l = (...k: Array<string | number>) => fact(L, load, k);

export const restored = {
  pass: fact<boolean>(R, restore, ["pass"]),
  payments: r("fixture_payments"),
  sequence: r("durable_records", "sequence"), ledger: r("durable_records", "ledger"), alerts: r("durable_records", "alerts"),
  replayed: r("replayed"),
  signing: fact<boolean>(R, restore, ["signing_identity_preserved"]),
  signaturesVerify: fact<boolean>(R, restore, ["original_and_restored_signatures_verify"]),
  actionPreserved: fact<boolean>(R, restore, ["alert_and_analyst_action_preserved"]),
  appBefore: r("app_audit_entries_before"), appAfter: r("app_audit_entries_after"),
  evBefore: r("evidence_audit_entries_before"), evAfter: r("evidence_audit_entries_after"),
  packUnchanged: fact<boolean>(R, restore, ["regenerated_pack_hash_unchanged"]),
};

export const rolledBack = {
  status: fact<string>(B, rollback, ["status"]),
  promotion: fact<string>(B, rollback, ["promotion"]),
  steps: rollback.steps.map((_, i) => ({
    step: fact<string>(B, rollback, ["steps", i, "step"]),
    engineLoaded: fact<boolean>(B, rollback, ["steps", i, "engine_loaded"]),
    readyAfter: fact(B, rollback, ["steps", i, "ready_after_s"]),
    hash: fact<string>(B, rollback, ["steps", i, "cascade_config_sha256"]),
    check: fact<string>(B, rollback, ["steps", i, "hash_check"]),
  })),
};

export const rehearsal = {
  sent: p("first_pass", "sent"), accepted: p("first_pass", "accepted"), failed: p("first_pass", "failed"),
  replayed: p("second_pass", "replayed"), sameResult: p("second_pass_same_result"),
  chainValid: fact<boolean>(P, pilot, ["ledger_chain_valid"]), ledger: p("ledger_entries"),
  p50: p("latency_ms", "server_p50"), p95: p("latency_ms", "server_p95"), latencyNote: fact<string>(P, pilot, ["latency_ms", "note"]),
  byAction: Object.keys(pilot.decisions_by_action).map((a) => ({name: a, ...p("decisions_by_action", a)})),
  drift: fact<string>(P, pilot, ["drift", "status"]),
};

export const loadTest = {
  requests: l("requests"), workers: l("workers"), errors: l("errors"), rps: l("throughput_rps"),
  p50: l("latency_ms", "p50"), p95: l("latency_ms", "p95"), p99: l("latency_ms", "p99"),
  target: fact<string>(L, load, ["target"]), met: fact<boolean>(L, load, ["met"]), machine: fact<string>(L, load, ["machine"]),
};

export type AuditRow = {advisory: string; why_accepted: string; owner: string; expires: string};
export const exceptions = fact<AuditRow[]>(A, audit, ["accepted"]);

/** The live-path audit's test-period PR-AUC (shared with the landing page). */
export const livePath = live;

/** Result files this page reads, in the order of the citations in its sources panel. */
export const OPS_SOURCES = [R, B, P, L, "results/live_path_audit.json", A];
