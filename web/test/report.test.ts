// Every figure on /report is a fact from reportFacts.ts; each must equal the value at its key in the file it names, and the
// report's own tables must hold what the files hold (every model, every ring typology, every bench level).
import {describe, it, expect} from "vitest";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import * as report from "../src/lib/reportFacts";
import {citeNo, collect} from "../src/lib/facts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (src: string) => JSON.parse(readFileSync(ROOT + src, "utf8"));
// the longest existing name wins, so "POST /api/v2/payment" or a "10000" window is one step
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
const list = collect(Object.values(report).filter((v) => typeof v !== "function"));

describe("report facts", () => {
  it("there are many, each from results/ and cited in the report's own source list", () => {
    expect(list.length).toBeGreaterThan(300);
    for (const f of list) {
      expect(f.source).toMatch(/^results\/[\w.-]+\.json$/);
      expect(citeNo(f, report.SOURCES)).toBeGreaterThan(0);
    }
  });
  it("each equals the value at its key in its file", () => {
    for (const f of list) expect(at(read(f.source), f.key), `${f.source} ${f.key}`).toEqual(f.v);
  });
  it("every source in the list is used", () => {
    const used = new Set(list.map((f) => f.source));
    expect(report.SOURCES.filter((s) => !used.has(s))).toEqual([]);
  });
});

describe("report tables hold what the files hold", () => {
  const n = (f: string, k: string) => Object.keys(read(f)[k]).length;
  it("models: every model of both comparisons, best PR-AUC first", () => {
    expect(report.models.length).toBe(n("results/model_comparison_tabular.json", "models") + n("results/model_comparison_sequence.json", "models"));
    expect(report.models.every((m, i) => i === 0 || report.models[i - 1].ap.v >= m.ap.v)).toBe(true);
  });
  it("full evaluations: HI and LI each show their file's counts and every ring typology", () => {
    for (const [e, file] of [[report.evalHI, "full_eval_HI"], [report.evalLI, "full_eval_LI"]] as const) {
      const j = read(`results/${file}.json`);
      expect(e.scored.v).toBe(j.scored_payments);
      expect(e.prAuc.v).toBe(j.live_model_pr_auc);
      expect(e.typologies.map((t) => t.name)).toEqual(Object.keys(j.rings.payment_model.block.by_typology));
      expect(e.levels.length).toBe(7);
    }
  });
  it("drift: every window of both histories", () => {
    const j = read("results/drift_validation.json");
    expect(report.drift.windows.length).toBe(Object.keys(j.full_history.windows).length + Object.keys(j.demo_history.windows).length);
  });
  it("end-to-end bench: every level of every route", () => {
    const j = read("results/e2e_bench.json").results;
    const total = Object.values<any>(j).reduce((a, m) => a + Object.values<any>(m).reduce((b, l) => b + l.length, 0), 0);
    expect(report.bench.rows.length).toBe(total);
  });
  it("rehearsals: the three drill files, each step and decision action", () => {
    expect(report.rollbackRun.steps.length).toBe(read("results/model_rollback_rehearsal.json").steps.length);
    expect(report.pilotRun.actions.map((a) => a.name)).toEqual(Object.keys(read("results/pilot_rehearsal.json").decisions_by_action));
    expect(report.restoreDrill.checks.length).toBe(4);
  });
  it("the figures old report.html typed by hand now come from files", () => {
    const so = read("results/scale_out_bench.json");
    expect([report.scale.workers[0].pps.v, report.scale.workers[1].pps.v, report.scale.p50.v]).toEqual([so.throughput[0].payments_per_second, so.throughput[1].payments_per_second, so.latency.p50_ms]);
  });
  it("the figures old report.html also carried map to their files and keys", () => {
    const b = read("results/balabit_eval.json").summary, f = read("results/baf_variant_eval.json"), sc = read("results/scale_bench.json"), rt = read("results/retrain_extended.json");
    expect([report.mouse.at10.v, report.mouse.at50.v]).toEqual([b.first_10_actions.median_user_auc, b.first_50_actions.median_user_auc]);
    expect(report.bafRows.map((x) => x.roc.v)).toEqual([f.base_test_months_6_7.roc_auc, ...Object.values<any>(f.variants).map((v) => v.months_6_7.roc_auc)]);
    expect(report.bafRows.map((x) => x.parity.v)).toEqual([f.base_test_months_6_7, ...Object.values<any>(f.variants).map((v) => v.months_6_7)].map((v) => v.with_age_thresholds.fpr_parity_ratio));
    expect(report.engine.layouts.map((l) => [l.pps.v, l.stateMb.v])).toEqual(["engine", "exact", "bloom"].map((k) => [sc[k].payments_per_second, sc[k].state_mb]));
    expect(report.retrained.rows.length).toBe(6);
    expect(report.retrained.rows[0].ap.v).toBe(rt.candidates.current.HI.test.pr_auc);
    expect(report.retrained.rows[5].verify.v).toBe(rt.candidates.retrain_HI_LI.LI.test.caught_at_verify_volume.caught);
    expect(report.retrained.adopt.v).toBe(rt.adopt);
  });
});
