"""Paired candidate-minus-reference p50 differences of the ReviewDesk read benchmarks (decision.md 8ar, 8as).

    python3 -I research/paired_bench.py

The harness (`e2e_bench read`) reports per-trial p50s but not the per-order paired differences that 8ar specifies.
This script pairs trial k of one revision with trial k of the other, per stage and endpoint (in the 8ar order
M B B M M B B M, trial k of each revision are adjacent runs), and reports each difference with their median, min and
max. A trial is the in-place rerun when the first attempt was invalid. A stage is "not computable" when either side has
fewer than 2 valid trials, or when the file holds no per-trial p50. A trial (revision, index) that appears twice in
one stage is an error, not a silent overwrite. Stdlib only.

Inputs: results/read_bench.json (8ar), results/read_bench_8ar*.json and results/read_bench_8as*.json.
Roles: 8ar is main minus baseline (8ar report rule); 8as puts the candidate in the harness slot `baseline`, so it is
baseline minus main. Output: research/out/read_bench_paired.json
"""
import glob, json, os, statistics

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MIN_VALID = 2


def effective(entry):
    """The trial that counts: the rerun when the first attempt was invalid."""
    return (entry.get("rerun") or entry["invalid_first_attempt"]) if "invalid_first_attempt" in entry else entry


def p50(trial, endpoint):
    try:
        return trial["endpoints"][endpoint]["request_ms"]["p50"]
    except (KeyError, TypeError):
        return None


def pair_stage(trials, stage, cand, ref, endpoint):
    """trials: effective trials in run order. Returns the paired summary of one stage and endpoint."""
    side = {cand: {}, ref: {}}
    pos = {cand: {}, ref: {}}
    seen = set()
    for i, t in enumerate(trials):
        key = (t.get("revision"), t.get("trial"))
        if t.get("stage") == stage and key in seen:
            raise ValueError(f"stage {stage}: effective trial {key} appears twice; refusing to pick one")
        if t.get("stage") == stage:
            seen.add(key)
        if t.get("stage") == stage and t.get("revision") in side and t.get("valid") is True:
            v = p50(t, endpoint)
            if v is not None:
                side[t["revision"]][t["trial"]] = v
                pos[t["revision"]][t["trial"]] = i
    nc, nr = len(side[cand]), len(side[ref])
    if not any(p50(t, endpoint) is not None for t in trials if t.get("stage") == stage):
        return {"computable": False, "reason": "no per-trial p50 for this endpoint in the file"}
    if nc < MIN_VALID or nr < MIN_VALID:
        return {"computable": False, "valid_trials": {"candidate": nc, "reference": nr},
                "reason": f"fewer than {MIN_VALID} valid trials on a side (candidate {nc}, reference {nr})"}
    keys = sorted(set(side[cand]) & set(side[ref]))
    if len(keys) < MIN_VALID:
        return {"computable": False, "valid_trials": {"candidate": nc, "reference": nr},
                "reason": f"fewer than {MIN_VALID} trial indices valid on both sides"}
    diffs = [round(side[cand][k] - side[ref][k], 2) for k in keys]
    return {"computable": True, "valid_trials": {"candidate": nc, "reference": nr},
            "pairs": [{"trial": k, "candidate_p50_ms": side[cand][k], "reference_p50_ms": side[ref][k], "diff_ms": d}
                      for k, d in zip(keys, diffs)],
            "pairs_adjacent_in_run_order": all(abs(pos[cand][k] - pos[ref][k]) == 1 for k in keys),
            "median_diff_ms": round(statistics.median(diffs), 2), "min_diff_ms": min(diffs), "max_diff_ms": max(diffs)}


def summarise(d, cand, ref):
    trials = [effective(e) for e in d.get("trials", [])]
    stages = d.get("design", {}).get("stages_durable_alerts") or sorted({t["stage"] for t in trials if "stage" in t})
    endpoints = sorted({e for t in trials for e in t.get("endpoints", {})})
    return {str(s): {e: pair_stage(trials, s, cand, ref, e) for e in endpoints} for s in stages}


def self_check():
    def t(rev, k, v, valid=True, stage=1):
        return {"revision": rev, "stage": stage, "trial": k, "valid": valid,
                "endpoints": {"E": {"request_ms": {"p50": v}}}}
    order = [t("m", 1, 10), t("b", 1, 7), t("b", 2, 8), t("m", 2, 11), t("m", 3, 9), t("b", 3, 9), t("b", 4, 5), t("m", 4, 12)]
    r = pair_stage(order, 1, "b", "m", "E")
    assert r["computable"] and [p["diff_ms"] for p in r["pairs"]] == [-3, -3, 0, -7], r
    assert (r["median_diff_ms"], r["min_diff_ms"], r["max_diff_ms"]) == (-3, -7, 0) and r["pairs_adjacent_in_run_order"]
    bad = [t("m", k, 1, valid=k == 1) for k in range(1, 5)] + [t("b", k, 2) for k in range(1, 5)]
    r = pair_stage(bad, 1, "b", "m", "E")
    assert not r["computable"] and r["valid_trials"] == {"candidate": 4, "reference": 1}, r
    assert effective({"invalid_first_attempt": {"valid": False}, "rerun": {"valid": True}}) == {"valid": True}
    assert effective({"valid": True, "trial": 1}) == {"valid": True, "trial": 1}
    r = pair_stage([{"revision": "m", "stage": 1, "trial": 1, "valid": True, "endpoints": {}}], 1, "b", "m", "E")
    assert not r["computable"] and "no per-trial p50" in r["reason"], r
    try:
        pair_stage(order + [t("m", 2, 99)], 1, "b", "m", "E")
        raise AssertionError("a repeated effective trial was accepted")
    except ValueError:
        pass


def main():
    self_check()
    files = sorted({os.path.join(ROOT, "results", "read_bench.json"),
                    *glob.glob(os.path.join(ROOT, "results", "read_bench_8ar*.json")),
                    *glob.glob(os.path.join(ROOT, "results", "read_bench_8as*.json"))})
    out = {"what": "Paired p50 request-latency differences, candidate minus reference, trial k with trial k "
                   "(docs/decision.md 8ar report rule; the harness does not compute them)",
           "generated_by": "research/paired_bench.py", "unit": "ms", "min_valid_trials_per_side": MIN_VALID,
           "files": {}}
    for f in files:
        if not os.path.exists(f):
            continue
        d = json.load(open(f))
        name = os.path.basename(f)
        cand, ref = ("main", "baseline") if name == "read_bench.json" or name.startswith("read_bench_8ar") else ("baseline", "main")
        out["files"][f"results/{name}"] = {
            "candidate_role": cand, "candidate_revision": d.get("revisions", {}).get(cand),
            "reference_role": ref, "reference_revision": d.get("revisions", {}).get(ref),
            "stages": summarise(d, cand, ref)}
    path = os.path.join(ROOT, "research", "out", "read_bench_paired.json")
    with open(path, "w") as fh:
        json.dump(out, fh, indent=1)
        fh.write("\n")
    lst = "GET /api/v2/alerts?limit=20"
    for f, v in out["files"].items():
        for s, eps in v["stages"].items():
            r = eps.get(lst, {})
            print(f, s, lst, (r["median_diff_ms"], r["min_diff_ms"], r["max_diff_ms"]) if r.get("computable") else r.get("reason"))
    print("wrote", os.path.relpath(path, ROOT))


if __name__ == "__main__":
    main()
