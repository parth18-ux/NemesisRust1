"""Typing check: does training on the CMU password data beat the served Aalto verifier? Evaluation, and the model if it wins.

    python3 -I research/cmu_eval.py <DSL-StrongPasswordData.csv>

DESIGN (committed before the script first read the data; later changes are recorded at the end).
Data. CMU Keystroke Dynamics Benchmark (Killourhy and Maxion, DSN 2009): 51 real people, each typed the same password
(.tie5Roanl, then Return) 400 times in 8 sessions of 50 on different days. Labels: who typed it. No fraud, no payments.
Input. What the live check gets (web/src/lib/behaviour.ts): key-down to key-down times of consecutive letters, in whole
ms, between 20 and 1500. The password has six such pairs: ti, ie, ro, oa, an, nl. The features are VERIFIER_FEATURES of
crates/rusetect/src/behaviour.rs, computed the same way.
Attempts, as in the Aalto test (results/aalto_eval.json): a person enrols with 8 samples, here the last 8 of session 4 (a
practised password). Genuine: all 200 repetitions of sessions 5 to 8, which are other days, one at a time and as the mean
of 3 in a row. Impostor: as many of each, drawn at random from sessions 5 to 8 of other people of the same group.
Scorers, all on the same attempts:
  median_z       the fallback of the live check, no training
  served_aalto   service/models/typing_verifier.json, as it is
  cmu_lr, cmu_gbm  logistic regression and LightGBM with the settings of the served model, trained on CMU people only
Split. Five folds by person (seed 0). A CMU model scores only people it was not trained on, and impostors come from the
same fold, so an impostor was not seen in training either. Metrics are on the attempts of all folds together.
Uncertainty. 95% intervals of the difference to served_aalto over 1,000 resamples of whole people (owners).
RULE. A CMU model replaces the served one only if both hold:
  (a) on CMU its mean ROC-AUC (1 and 3 samples) is at least 0.02 above served_aalto, the margin the served model had to
      clear, and the interval of the difference is above 0;
  (b) on Aalto people that no earlier run used, its mean ROC-AUC is at most 0.005 below served_aalto. The live check gets
      free text as well as passwords, so a model that only knows one password must not make it worse.
  The Aalto test people of results/aalto_eval.json are spent and are not scored again.
Data check. The scaled Manhattan detector under the protocol of the paper (31 timings, 200 repetitions to train, first 5 of
every other person as impostors) must give the published mean equal error rate, 0.0962; otherwise the file is not the data.
Result: research/out/cmu_eval.json
"""
import hashlib, json, os, sys
import numpy as np
import pandas as pd
import lightgbm as lgb
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score, roc_curve

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHA = "b11d23538b1865fa6ecf4e8b78567caa312e9c1027604bb022fcc6ad7eaa7a33"
PAIRS = {"ti": "DD.t.i", "ie": "DD.i.e", "ro": "DD.Shift.r.o", "oa": "DD.o.a", "an": "DD.a.n", "nl": "DD.n.l"}
ENROL, FOLDS, LENGTHS, BOOT = 8, 5, (1, 3), 1000
FEATURES = ["median_z", "mean_z_clipped", "frac_z_over_2", "frac_z_over_3", "log_shared_pairs", "frac_shared", "median_log_ratio",
            "abs_median_log_ratio", "mean_abs_log_ratio", "spread_log_ratio", "owner_variability", "attempt_speed", "owner_speed"]


def features(enrol, att):
    """verifier_features of behaviour.rs for many attempts of one owner. Rows are samples, columns pairs, NaN = not typed."""
    n = (~np.isnan(enrol)).sum(0)
    mu, sd = np.nanmean(enrol, 0), np.nanstd(enrol, 0)
    a = np.where(n >= 3, att, np.nan)
    shared = (~np.isnan(a)).sum(1)
    out = np.full((len(att), len(FEATURES)), np.nan)
    ok = shared >= 5
    a, full, k = a[ok], att[ok], shared[ok]
    z, r, has = np.abs(a - mu) / np.maximum(np.maximum(sd, 0.15 * mu), 5.0), np.log(a / mu), ~np.isnan(a)
    med = np.nanmedian(r, 1)
    out[ok] = np.column_stack([
        np.nanmedian(z, 1), np.nanmean(np.minimum(z, 10), 1), np.nansum(z > 2, 1) / k, np.nansum(z > 3, 1) / k, np.log1p(k),
        k / (~np.isnan(full)).sum(1), med, np.abs(med), np.nanmean(np.abs(r), 1), np.nanmedian(np.abs(r - med[:, None]), 1),
        np.nanmedian(np.where(has, sd / mu, np.nan), 1), np.log(np.nanmedian(full, 1)), np.log(np.nanmedian(np.where(has, mu, np.nan), 1))])
    return out


def booster(dump):
    """Scores of a LightGBM dump_model() JSON with numeric splits and no missing values, as models/lgbm.rs computes them."""
    def walk(n, X, rows, out):
        if "leaf_value" in n and "split_feature" not in n:
            out[rows] += n["leaf_value"]
            return
        assert n["decision_type"] == "<="
        left = X[rows, n["split_feature"]] <= n["threshold"]
        walk(n["left_child"], X, rows[left], out); walk(n["right_child"], X, rows[~left], out)

    def predict(X):
        raw = np.zeros(len(X))
        for t in dump["tree_info"]:
            walk(t["tree_structure"], X, np.arange(len(X)), raw)
        return 1 / (1 + np.exp(-raw))
    return predict


def attempts(data, group, rng):
    """Rows (owner, label 1 = impostor, samples merged) and their features, for every owner in the group."""
    meta, X = [], []
    for u in group:
        enrol, own = data[u][4 * 50 - ENROL:4 * 50], data[u][200:]
        others = [v for v in group if v != u]
        for n in LENGTHS:
            starts = np.arange(0, 200 - n + 1, n)
            gen = np.array([mean_of(own[s:s + n]) for s in starts])
            imp = np.array([mean_of(data[others[rng.integers(len(others))]][200 + s:200 + s + n]) for s in rng.integers(0, 200 - n + 1, len(starts))])
            X += [features(enrol, gen), features(enrol, imp)]
            meta += [(u, 0, n)] * len(gen) + [(u, 1, n)] * len(imp)
    return pd.DataFrame(meta, columns=["owner", "y", "n"]), np.vstack(X)


def mean_of(rows):
    n = (~np.isnan(rows)).sum(0)
    return np.where(n > 0, np.nansum(rows, 0) / np.maximum(n, 1), np.nan)


def eer(y, s):
    f, t, _ = roc_curve(y, s)
    i = np.argmin(np.abs(1 - t - f))
    return float((f[i] + 1 - t[i]) / 2)


def mean_auc(m, s):
    return float(np.mean([roc_auc_score(m.y[m.n == n], s[m.n == n]) for n in LENGTHS]))


def published_check(df):
    """Scaled Manhattan, Killourhy and Maxion 2009, table 2: mean equal error rate 0.0962."""
    T = {u: g.iloc[:, 3:].to_numpy() for u, g in df.groupby("subject")}
    out = []
    for u, x in T.items():
        mu = x[:200].mean(0); mad = np.abs(x[:200] - mu).mean(0)
        t = np.vstack([x[200:]] + [T[v][:5] for v in T if v != u])
        out.append(eer(np.r_[np.zeros(200), np.ones(5 * (len(T) - 1))], (np.abs(t - mu) / mad).sum(1)))
    return float(np.mean(out))


def main(path):
    assert hashlib.sha256(open(path, "rb").read()).hexdigest() == SHA, "not the published file"
    df = pd.read_csv(path)
    check = published_check(df)
    assert abs(check - 0.0962) < 0.002, check
    ms = (df[list(PAIRS.values())] * 1000).round()
    ms = ms.where((ms > 20) & (ms < 1500))
    data = {u: ms[df.subject == u].to_numpy() for u in sorted(df.subject.unique())}
    people = np.random.default_rng(0).permutation(sorted(data))
    folds = np.array_split(people, FOLDS)
    served = json.load(open(os.path.join(ROOT, "service", "models", "typing_verifier.json")))
    assert served["features"] == FEATURES
    aalto = booster(served["booster"])
    parts = []
    for i, test in enumerate(folds):
        train = [u for u in people if u not in set(test)]
        tm, tX = attempts(data, train, np.random.default_rng(100 + i))
        m, X = attempts(data, list(test), np.random.default_rng(200 + i))
        ok, tok = ~np.isnan(X).any(1), ~np.isnan(tX).any(1)
        m, X, tm, tX = m[ok].reset_index(drop=True), X[ok], tm[tok], tX[tok]
        mu, sd = tX.mean(0), tX.std(0) + 1e-9
        lr = LogisticRegression(C=1.0, max_iter=2000).fit((tX - mu) / sd, tm.y)
        gbm = lgb.LGBMClassifier(n_estimators=300, learning_rate=0.05, num_leaves=31, min_child_samples=50, subsample=0.8, subsample_freq=1,
                                 colsample_bytree=0.8, verbose=-1, n_jobs=2, random_state=0).fit(tX, tm.y)
        m["median_z"], m["served_aalto"] = X[:, 0], aalto(X)
        m["cmu_lr"], m["cmu_gbm"] = lr.predict_proba((X - mu) / sd)[:, 1], gbm.predict_proba(X)[:, 1]
        m["fold"], m["unscored"] = i, int((~ok).sum())
        parts.append(m)
    m = pd.concat(parts, ignore_index=True)
    names = ["median_z", "served_aalto", "cmu_lr", "cmu_gbm"]
    res = {"scorers": {}, "difference_to_served_mean_roc_auc": {}}
    for k in names:
        res["scorers"][k] = {"mean_roc_auc": round(mean_auc(m, m[k]), 4)} | {
            f"{n}_sample": {"roc_auc": round(float(roc_auc_score(m.y[m.n == n], m[k][m.n == n])), 4), "equal_error_rate": round(eer(m.y[m.n == n], m[k][m.n == n]), 4)}
            for n in LENGTHS}
    for n in LENGTHS:
        d, hit = m[m.n == n], m.served_aalto[m.n == n] > served["threshold"]
        res["scorers"]["served_aalto"][f"{n}_sample"] |= {"false_alarm_rate_at_live_threshold": round(float(hit[d.y == 0].mean()), 4),
                                                         "impostors_caught_at_live_threshold": round(float(hit[d.y == 1].mean()), 4)}
    rng, by = np.random.default_rng(7), {u: g for u, g in m.groupby("owner")}
    draws = []
    for _ in range(BOOT):
        b = pd.concat([by[u] for u in rng.choice(list(by), len(by))], ignore_index=True)
        base = mean_auc(b, b.served_aalto)
        draws.append([mean_auc(b, b[k]) - base for k in names])
    draws = np.array(draws)
    for j, k in enumerate(names):
        if k != "served_aalto":
            res["difference_to_served_mean_roc_auc"][k] = {
                "difference": round(res["scorers"][k]["mean_roc_auc"] - res["scorers"]["served_aalto"]["mean_roc_auc"], 4),
                "interval_95": [round(float(x), 4) for x in np.percentile(draws[:, j], [2.5, 97.5])]}
    best = max(("cmu_lr", "cmu_gbm"), key=lambda k: res["scorers"][k]["mean_roc_auc"])
    diff = res["difference_to_served_mean_roc_auc"][best]
    out = {"dataset": "CMU Keystroke Dynamics Benchmark (real people, one password)", "source": "https://www.kaggle.com/datasets/carnegiecylab/keystroke-dynamics-benchmark-data-set (the authors' own copy)",
           "citation": "Killourhy and Maxion. Comparing Anomaly-Detection Algorithms for Keystroke Dynamics. DSN 2009.", "sha256": SHA,
           "people": len(data), "folds": FOLDS, "enrol_samples": ENROL, "letter_pairs": list(PAIRS),
           "attempts": int(len(m)), "unscored": int(sum(p.unscored.iloc[0] for p in parts)),
           "published_check": {"scaled_manhattan_mean_eer": round(check, 4), "published": 0.0962}} | res | {
           "best_cmu_model": best, "rule_a_passed": bool(diff["difference"] >= 0.02 and diff["interval_95"][0] > 0)}
    json.dump(out, open(os.path.join(ROOT, "research", "out", "cmu_eval.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main(sys.argv[1])
