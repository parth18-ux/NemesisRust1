"""Payment second opinion: the pooled model trained again without the data that may not be used commercially.

    (after cargo build --release -p rusetect --example research_dump, and a dump of every set below with NO_EXTRA=1)
    python3 -I research/commercial_payment.py <folder with the dumps> [--write <folder>]

Why. The served format-free model (service/models/hardening_xgb.json) learned from 13 payment sets. SAML-D and BankSim are CC BY-NC-SA 4.0
and IEEE-CIS is reported as non-commercial (research/out/payment_baseline.json). RuseTect is to be sold.

DESIGN (written before any candidate was trained; later changes are recorded at the end).
Candidate. The recipe of research/unified_train.py without a change (29 inputs, 500 trees, the same settings and weights, first 60% of each set
in time), on the 10 sets whose licence allows commercial use: the six IBM AMLworld sets (CDLA-Sharing-1.0), AMLgentex (MIT), Sparkov (CC0),
PaySim (CC BY-SA 4.0) and TabFormer (Apache-2.0). Then, as in research/pooled_hardening.py, risk = max(iso(cascade), iso(second opinion)) with the
map of the second opinion fitted on HI-Small validation, and the bands set to the cascade's alert rates there. The cascade does not change.
No choice is made: one candidate, one seed. A second fit without PaySim is only reported, in case its share-alike licence is a problem.
Comparison with the served score on the validation parts (60% to 80% of each set in time), which neither model was trained on. The
rows of the test parts are not used. The three left-out sets are not read either; what research/out/unified_train.json says about leaving them out is copied.
NOT WORSE means all of:
  P1  HI-Small PR-AUC at most 0.01 below the served score
  P2  the worst HI-Small PR-AUC when laundering switches payment format at least 0.8 of the clean value (rule G2 of pooled_hardening.py)
  P3  mean ROC-AUC over the other nine sets at most 0.005 below the served score, and none more than 0.02 below
The result goes to the owner of the project either way: payment_baseline.json keeps the served model until its owner decides.
On HI-Small the new model has a small advantage: its map is fitted on the very sample that is scored, the served map on another sample of the same rows.
Result: research/out/commercial_payment.json

Changes after the run, none of which touches a score: the served files are read from git, so that the script still compares with them after a
switch; the hash of the new model is recorded; the left-out sets got PR-AUC and recall next to ROC-AUC, from models with the same inputs; and
the sentence on HI-Small above said before that neither score has an advantage there, which an independent review found to be wrong.
"""
import hashlib, json, os, subprocess, sys
import numpy as np
import xgboost as xgb
import lightgbm as lgb
from sklearn.isotonic import IsotonicRegression
from sklearn.metrics import average_precision_score as AP, roc_auc_score as AUC

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pooled_hardening as ph  # noqa: E402
import unified_train as ut  # noqa: E402

SETS = ("hismall", "himed", "hi_large", "li_small", "li_medium", "li_large", "amlgentex", "sparkov", "paysim", "tabformer")
LEFT_OUT = {"samld": "CC BY-NC-SA 4.0", "banksim": "CC BY-NC-SA 4.0", "ieee": "Kaggle competition rules, reported as non-commercial"}
BI = [ph.F.index(f) for f in ph.BASE]
BEFORE = "f48c9af172828b5737c6c53571af11320bbaf2fe"  # the commit that pins the second opinion served before the switch


def before(name):
    """a file of the second opinion served before the switch, so that this script still compares with it afterwards"""
    return subprocess.run(["git", "show", f"{BEFORE}:service/models/{name}"], cwd=ph.ROOT, capture_output=True, check=True).stdout


def left_out(old):
    """what two research models with the same 42 inputs scored on the test part of each left-out set (research/unified_train.py)"""
    return {n: {"trained_on_it": old[n]["pooled_base_new"], "never_seen": old[n]["leave_dataset_out"], "note": "never_seen still learned from the other 12 sets, the other two left-out ones among them"} for n in LEFT_OUT}


def train(D):
    """unified_train.train with every set given the same total weight"""
    X = np.vstack([d[0] for d in D.values()]); y = np.concatenate([d[1] for d in D.values()])
    w = np.concatenate([d[2] / d[2].sum() * 1e6 for d in D.values()])
    return xgb.train(dict(ut.PARAMS, seed=0), xgb.DMatrix(X, y, weight=w, missing=np.nan), 500)


def main(folder, target):
    path = lambda n: os.path.join(folder, f"{n}.csv.gz")
    reg = json.load(open(os.path.join(ph.OUT, "payment_baseline.json")))["datasets"]
    ph.H = json.loads(before("hardening.json"))
    assert all(reg[n]["licence"]["commercial_use"] == "allowed" for n in SETS)
    ph.NEG = ut.NEG_TRAIN
    T, count = {}, {}
    for n in SETS:
        X, y, w, _ = ph.part(path(n), 0, 0.6)
        T[n] = (X[:, BI], y, w)
        count[n] = {"train_positives": int(y.sum()), "train_genuine_sampled": int((y == 0).sum())}
        assert count[n]["train_positives"] == reg[n]["pooled_historical_counts"]["train_positives"], n  # the same rows as the served model's
        print(n, count[n], flush=True)
    models = {"candidate": train(T), "without_paysim": train({n: d for n, d in T.items() if n != "paysim"})}
    del T
    ph.NEG = 600_000
    V = {n: ph.part(path(n), 0.6, 0.8) for n in SETS}

    served = xgb.Booster(); served.load_model(bytearray(before(ph.H["model"])))
    raw = {"served": lambda X: served.predict(xgb.DMatrix(X[:, BI], missing=np.nan, feature_names=ph.H["features"]))}
    raw |= {k: (lambda X, b=b: b.predict(xgb.DMatrix(X[:, BI], missing=np.nan))) for k, b in models.items()}
    Xh, yh, wh, sh = V["hismall"]
    maps = {"served": (ph.H["iso_free"]["x"], ph.H["iso_free"]["y"])}
    for k in models:
        iso = IsotonicRegression(out_of_bounds="clip", y_min=0, y_max=1).fit(raw[k](Xh), yh, sample_weight=wh)
        maps[k] = (list(map(float, iso.X_thresholds_)), list(map(float, iso.y_thresholds_)))
    iso_s = (ph.H["iso_served"]["x"], ph.H["iso_served"]["y"])
    risk = {k: (lambda X, s, k=k: np.maximum(np.interp(s, *iso_s), np.interp(raw[k](X), *maps[k]))) for k in raw}

    def thresholds(s):
        order = np.argsort(-s); cw = np.cumsum(wh[order]) / wh.sum()
        return {b: float(s[order][min(len(s) - 1, np.searchsorted(cw, np.sum(wh[sh >= ph.CFG[f"{b}_threshold"]]) / wh.sum()))]) for b in ("verify", "hold", "block")}

    clean = {k: f(Xh, sh) for k, f in risk.items()}
    bands = {k: ph.H["thresholds"] if k == "served" else thresholds(clean[k]) for k in risk}
    R = {"sets": count, "left_out": LEFT_OUT, "validation": {}, "hismall_bands": {}}
    sets = []
    for n in SETS:
        X, y, w, s = V[n]
        r = {k: f(X, s) for k, f in risk.items()}
        o = {k: f(X) for k, f in raw.items()}
        R["validation"][n] = {"positives": int(y.sum()), "score": {k: {"pr_auc": round(float(AP(y, v, sample_weight=w)), 4), "roc_auc": round(float(AUC(y, v, sample_weight=w)), 4)} for k, v in r.items()},
                              "second_opinion_alone": {k: {"pr_auc": round(float(AP(y, v, sample_weight=w)), 4), "roc_auc": round(float(AUC(y, v, sample_weight=w)), 4)} for k, v in o.items()}}
        if n != "hismall":
            sets.append((y, w, r["served"], r["candidate"]))
        print(n, R["validation"][n], flush=True)
    for k in risk:
        R["hismall_bands"][k] = {b: {"alerts": int(round(wh[clean[k] >= t].sum())), "recall": round(float((clean[k][yh == 1] >= t).mean()), 4),
                                     "precision": round(float((clean[k][yh == 1] >= t).sum() / wh[clean[k] >= t].sum()), 4)} for b, t in bands[k].items()}

    b1 = xgb.Booster(); b1.load_model(os.path.join(ph.MD, "l1_gatekeeper.json"))
    bx = xgb.Booster(); bx.load_model(os.path.join(ph.MD, "l2_xgb.json"))
    bl = lgb.Booster(model_file=os.path.join(ph.ROOT, "ml", "exported", "l2_lgbm.txt"))

    def cascade(X):
        dm = xgb.DMatrix(X, missing=np.nan, feature_names=ph.F)
        s1 = b1.predict(dm)
        return np.where(s1 < ph.L1T, s1, (bx.predict(dm) + bl.predict(X.astype(np.float64))) / 2)
    attack = {k: {} for k in risk}
    for name, code in ph.CFG["fmt_codes"].items():
        if name in ("ACH", "Reinvestment"):
            continue
        Xa = Xh.copy(); Xa[yh == 1, ph.F.index("fmt_code")] = code
        sa = cascade(Xa)
        for k, f in risk.items():
            attack[k][name] = round(float(AP(yh, f(Xa, sa), sample_weight=wh)), 4)
    R["hismall_format_attack_pr_auc"] = attack

    V_ = R["validation"]
    pr = {k: V_["hismall"]["score"][k]["pr_auc"] for k in risk}
    diff = {n: round(V_[n]["score"]["candidate"]["roc_auc"] - V_[n]["score"]["served"]["roc_auc"], 4) for n in SETS[1:]}
    checks = {"P1": pr["candidate"] >= pr["served"] - 0.01, "P2": min(attack["candidate"].values()) >= 0.8 * pr["candidate"],
              "P3": bool(np.mean(list(diff.values())) >= -0.005 and min(diff.values()) >= -0.02)}
    R["comparison"] = {"checks": checks, "not_worse": all(checks.values()), "roc_auc_change_other_sets": diff, "mean_roc_auc_change": round(float(np.mean(list(diff.values()))), 4),
                       "mean_roc_auc_change_95": ph.boot_roc_diff(sets)}
    old = json.load(open(os.path.join(ph.OUT, "unified_train.json")))["test"]
    R["left_out_sets_from_unified_train"] = left_out(old)
    R["model_sha256"] = hashlib.sha256(models["candidate"].save_raw("json")).hexdigest()  # what --write saves
    json.dump(R, open(os.path.join(ph.OUT, "commercial_payment.json"), "w"), indent=1)
    print(json.dumps({k: R[k] for k in ("hismall_bands", "hismall_format_attack_pr_auc", "comparison")}, indent=1))
    if target:
        os.makedirs(target, exist_ok=True)
        json.dump({"note": "written by research/commercial_payment.py; risk = max(iso_served(cascade), iso_free(pooled 29-feature XGBoost))",
                   "model": "hardening_xgb.json", "features": ph.BASE, "iso_served": ph.H["iso_served"], "iso_free": {"x": maps["candidate"][0], "y": maps["candidate"][1]},
                   "thresholds": bands["candidate"], "previous": "pooled model trained on 13 sets, 3 of them not for commercial use (research/pooled_hardening.py)"},
                  open(os.path.join(target, "hardening.json"), "w"), indent=1)
        models["candidate"].save_model(os.path.join(target, "hardening_xgb.json"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[sys.argv.index("--write") + 1] if "--write" in sys.argv else None)
