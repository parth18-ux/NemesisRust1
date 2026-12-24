"""ML-03: calibration of the assembled served policy on HI-Small validation. Evaluation only: no model, map or
threshold that is served changes.

    python3 -I research/calibration_eval.py <hi_small_to_test0.csv>                      (prints the dump's first row)
    cargo run --release -p rusetect --example research_dump -- <hi_small_to_test0.csv> <dump.csv.gz> 1.0 <first row>
    python3 -I research/calibration_eval.py <hi_small_to_test0.csv> <dump.csv.gz>

DESIGN (committed before the script first read real data; mechanical fixes, if any, are recorded at the end).
Data. HI-Small_Trans.csv, 475,664,283 bytes, at the Hugging Face revision and SHA-256 in PROVENANCE. Header replaced by
the repository's (ts,fb,fa,tb,ta,amt_recv,cur_recv,amt_paid,cur_paid,fmt,y), body LC_ALL=C sort -s -t, -k1,1, then cut to
the first TEST0 = 4,062,676 rows and the rest deleted. The test part is a spent holdout: this script refuses a file with
any other row count before parsing a row. Rows before VAL0 = 3,047,007 only build engine state; the dump also holds the
24 h of rows before VAL0, because the served pair window reaches back that far, and those rows enter no metric.
Score. As Engine::finish_risk (crates/rusetect/src/engine.rs): cascade risk (L1 score below the gate, else the mean of
the two L2 scores), raised to the 24 h noisy-OR of the same payer-payee pair, then max(iso_served, iso_free).
Views.
  served_maps_in_sample   the served maps and thresholds on all of validation. The maps and thresholds were fitted on
                          these rows, so this is IN-SAMPLE and optimistic.
  crossfit                both isotonic maps refitted on validation half 1 [VAL0, MID) and evaluated on half 2
                          [MID, TEST0), MID = 3,554,841. Procedure of research/pooled_hardening.py: isotonic regression
                          clipped to [0, 1], iso_served on the plain cascade risk, iso_free on the pooled model's score;
                          band thresholds are the hardened risk (before the pair window) at the cascade's half-1 alert
                          rates. All half-1 rows are used, where pooled_hardening.py used a weighted sample of genuine rows.
  served_maps_half2       the served maps and thresholds on half 2, for comparison (in-sample).
  Half 2 is not untouched: earlier studies used it (docs/decision.md 8al), the served maps, the pooled model's adoption
  and the cascade's band thresholds were chosen on all of validation. No view is a confirmation; that stays under ML-04.
Metrics, overall and by rail (fmt): Brier; log loss with the risk clipped to [EPS, 1 - EPS], EPS = 1e-6 (the maps output
exact zeros, so log loss depends on EPS); ECE with 20 equal-count bins and its reliability table; mean risk against the
observed rate; per band, flags, precision, recall and the mean risk of the flagged rows at the view's thresholds. The
reference is a constant equal to the evaluated rows' own rate, the best constant in hindsight. Prevalence is about 0.1%,
so Brier and ECE are small for any score that is near zero almost everywhere: read them against the reference and the
band rows. A rail with fewer than 50 positives is marked too small to judge. Tied risks at a bin edge are split in row order.
Uncertainty: 95% percentile intervals over 500 resamples of whole days (numpy default_rng(41)) for Brier, log loss and
ECE, overall and for rails with 50 positives or more. Each part spans few days (days is reported), so these intervals are
rough and probably too narrow. A part on a single day gets no interval.
Results: research/out/calibration_eval.json
Mechanical fixes after the first run: none. Text-only edit after review: input.rows_used (here and in the JSON) now says the
test part was cut off before any row was parsed or scored, since the whole file was hashed and sorted first; no recomputation.
"""
import hashlib, json, os, sys
import numpy as np, pandas as pd, xgboost as xgb
from sklearn.isotonic import IsotonicRegression

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from evasion_validation import minutes, COLS, VAL0, TEST0  # noqa: E402
from served_eval import at_thr, ece, B, BANDS, DESIGN  # noqa: E402
from structuring_defence import pair_noisy_or, H, L1T  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MID = VAL0 + (TEST0 - VAL0) // 2
EPS, BINS, MIN_POS, SEED = 1e-6, 20, 50, 41
PROVENANCE = {"source": "https://huggingface.co/datasets/OsamaMIT/IBM-AML-HI-Small", "file": "HI-Small_Trans.csv",
              "revision": "95aa8c419e7c43eb1f3299901aab601889c6dd1b",
              "raw_sha256": "b19d39f515523373f991b689c07e11e7b0b95c17a2c27a87d91584ae16c5b040", "licence": "CDLA-Sharing-1.0"}


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def read_raw(path):
    with open(path, "rb") as f:
        rows = sum(c.count(b"\n") for c in iter(lambda: f.read(1 << 22), b"")) - 1
    if rows != TEST0:
        sys.exit(f"{path} has {rows} rows, expected exactly {TEST0}: cut the test part off first")
    raw = pd.read_csv(path, dtype=str, keep_default_na=False)[COLS]
    t = minutes(raw.ts)
    assert (np.diff(t) >= 0).all(), "not sorted by time"
    return raw, t, int(np.searchsorted(t, t[VAL0] - 1440, side="right"))  # the pair window drops rows 24 h old


def fit(x, y):
    m = IsotonicRegression(out_of_bounds="clip", y_min=0, y_max=1).fit(x, y)
    return m.X_thresholds_.astype(float), m.y_thresholds_.astype(float)


def assemble(cas, raw_free, served, free):
    return np.maximum(np.interp(cas, *served), np.interp(raw_free, *free))


def losses(y, p):
    q = np.clip(p, EPS, 1 - EPS)
    return float(np.mean((p - y) ** 2)), float(-np.mean(np.where(y == 1, np.log(q), np.log1p(-q)))), ece(y, p, BINS)


def report(y, p, day, thr):
    R = {"rows": int(len(y)), "positives": int(y.sum())}
    if R["positives"] < MIN_POS:
        R["too_small_to_judge"] = True
    rate = float(y.mean())
    for k, v in zip(("brier", "log_loss", "ece"), losses(y, p)):
        R[k] = float(f"{v:.6g}")
    R["constant_base_rate"] = {k: float(f"{v:.6g}") for k, v in zip(("brier", "log_loss"), losses(y, np.full(len(y), rate)))}
    R["mean_risk"], R["observed_rate"] = float(f"{p.mean():.6g}"), float(f"{rate:.6g}")
    R["bands"] = {b: at_thr(y, p, thr[b]) | {"mean_risk": round(float(p[p >= thr[b]].mean()), 4) if (p >= thr[b]).any() else None}
                  for b in BANDS}
    R["reliability"] = [{"n": len(i), "risk_min": float(f"{p[i].min():.6g}"), "risk_max": float(f"{p[i].max():.6g}"),
                         "mean_risk": float(f"{p[i].mean():.6g}"), "observed_rate": float(f"{y[i].mean():.6g}"), "positives": int(y[i].sum())}
                        for i in np.array_split(np.argsort(p, kind="stable"), BINS) if len(i)]
    if R["positives"] >= MIN_POS:
        days = np.unique(day)
        if len(days) < 2:
            return R | {"ci95_day_bootstrap": None}
        idx = [np.flatnonzero(day == d) for d in days]
        rng = np.random.default_rng(SEED)
        s = []
        for _ in range(B):
            pick = np.concatenate([idx[j] for j in rng.integers(0, len(days), len(days))])
            s.append(losses(y[pick], p[pick]))
        lo, hi = np.quantile(s, [0.025, 0.975], axis=0)
        R["ci95_day_bootstrap"] = {k: [float(f"{a:.6g}"), float(f"{b:.6g}")] for k, a, b in zip(("brier", "log_loss", "ece"), lo, hi)}
        R["ci95_day_bootstrap"] |= {"resamples": B, "days": len(days)}
    return R


def scores(raw, t, first, dump):
    """validation rows: label, plain cascade risk, cascade risk raised by the pair window, pooled model score"""
    d = pd.read_csv(dump, usecols=["row", "y", "fmt", "l1", "l2x", "l2l"] + H["features"],
                    dtype={c: np.float32 for c in ["l1", "l2x"] + H["features"]})
    assert (d.row.values == np.arange(first, TEST0)).all(), "dump must hold rows [first row, TEST0)"
    r = raw.iloc[first:]
    assert (d.y.values == r.y.values.astype(int)).all() and (d.fmt.values == r.fmt.values).all()
    l1, l2x = d.l1.values.astype(np.float64), d.l2x.values.astype(np.float64)  # f32 scores compared as f64, as the engine
    cas = np.where(l1 < L1T, l1, (l2x + d.l2l.values) / 2)
    key = (r.fb + "|" + r.fa + ">" + r.tb + "|" + r.ta).values
    raised = np.maximum(cas, pair_noisy_or(t[first:], key, cas))
    b = xgb.Booster(); b.load_model(os.path.join(ROOT, "service", "models", H["model"]))
    free = b.predict(xgb.DMatrix(d[H["features"]].values, missing=np.nan, feature_names=H["features"])).astype(np.float64)
    v = slice(VAL0 - first, None)
    return d.y.values[v].astype(np.int8), cas[v], raised[v], free[v]


def main():
    raw, t, first = read_raw(sys.argv[1])
    if len(sys.argv) == 2:
        return print(first)
    y, cas, raised, free = scores(raw, t, first, sys.argv[2])
    rail, day = raw.fmt.values[VAL0:], raw.ts.str.slice(0, 10).values[VAL0:]
    h1, h2, full = slice(0, MID - VAL0), slice(MID - VAL0, None), slice(None)
    served = [(np.asarray(H[k]["x"]), np.asarray(H[k]["y"])) for k in ("iso_served", "iso_free")]
    refit = [fit(cas[h1], y[h1]), fit(free[h1], y[h1])]
    hp = np.sort(assemble(cas[h1], free[h1], *refit))[::-1]
    cw = np.arange(1, len(hp) + 1) / len(hp)
    rates = {b: float((cas[h1] >= DESIGN[b]).mean()) for b in BANDS}
    thr = {b: float(hp[min(len(hp) - 1, np.searchsorted(cw, r))]) for b, r in rates.items()}
    views = {"served_maps_in_sample": (full, served, H["thresholds"], [VAL0, TEST0], "IN-SAMPLE: maps and thresholds were fitted on these rows"),
             "crossfit": (h2, refit, thr, [MID, TEST0], "maps and thresholds fitted on half 1 only; half 2 was used by earlier studies, so not an untouched confirmation"),
             "served_maps_half2": (h2, served, H["thresholds"], [MID, TEST0], "IN-SAMPLE: the served maps and thresholds were fitted on all of validation")}
    R = {"script": "research/calibration_eval.py", "task": "ML-03",
         "status": "Evaluation only. Half 2 of validation was used by earlier studies (docs/decision.md 8al): no view is an untouched confirmation, which stays blocked under ML-04.",
         "input": PROVENANCE | {"rows_used": f"[0, {TEST0}) of the time-sorted file; the test part was cut off before any row was parsed or scored",
                                "warm_up_rows": [first, VAL0], "validation_rows": [VAL0, TEST0], "half_2_start": MID,
                                "sorted_truncated_sha256": sha256(sys.argv[1]), "dump_sha256": sha256(sys.argv[2])},
         "settings": {"log_loss_epsilon": EPS, "ece_bins": BINS, "min_positives": MIN_POS, "bootstrap_seed": SEED},
         "crossfit_fit": {"rows": [VAL0, MID], "positives": int(y[h1].sum()), "alert_rates": rates}, "views": {}}
    for name, (part, maps, th, rows, note) in views.items():
        p, yy, dd, rr = assemble(raised[part], free[part], *maps), y[part], day[part], rail[part]
        R["views"][name] = {"note": note, "rows": rows, "thresholds": th, "days": sorted(set(dd)), "overall": report(yy, p, dd, th),
                            "by_rail": {k: report(yy[rr == k], p[rr == k], dd[rr == k], th) for k in sorted(set(rr))}}
        print(name, json.dumps({k: v for k, v in R["views"][name]["overall"].items() if k != "reliability"}), flush=True)
    json.dump(R, open(os.path.join(ROOT, "research", "out", "calibration_eval.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
