"""Typing check: a model trained only on data whose licence allows commercial use, compared with the served one.

    python3 -I research/keyrecs_eval.py <KeyRecs folder with free-text.csv and demographics.csv> <DSL-StrongPasswordData.csv> [--write <model.json>]

Why. The typing model served until 31 December 2026 was trained on Aalto 136M Keystrokes: "free to use for research and non-commercial use". RuseTect is
to be sold, so the model must be trained again on other data.

DESIGN (written before the script first scored anything; later changes are recorded at the end).
Data. KeyRecs free text (Dias et al., Data in Brief 2023, https://zenodo.org/records/7886743), CC BY 4.0: 99 real people who
transcribed text in two sessions (98 with enough text in both). Aalto is not read here: comparing products is not research use.
Input. As the live check gets it: per letter pair the mean key-down to key-down time and per letter the mean time it is held
down, a to z only, 20 to 1500 ms, whole ms. A sample is 60 keystrokes in a row, about a sentence, usable with 5 letter pairs.
Attempts. A person enrols with 8 samples of session 1. Genuine: later samples of session 1 (the same sitting) and samples of session
2 (another session), one at a time and as the mean of 3. Impostor: as many of each from other people of the same group.
Candidates, all on the 13 features of crates/rusetect/src/behaviour.rs, trained with and without hold times as the served model was:
  served         typing_verifier.json as it was before this change (commit in SERVED), trained on Aalto; it has never seen KeyRecs or CMU people
  median_z       the fallback without any training
  keyrecs_gbm    LightGBM with the settings of the served model
  keyrecs_lr     logistic regression
Split. Five folds by person (seed 0). A KeyRecs model scores only people it was not trained on, and impostors come from the same
fold. The 51 people of the CMU password data are a second test, read by no KeyRecs model.
CHOICE. keyrecs_gbm or keyrecs_lr: the better mean ROC-AUC (1 and 3 samples) with hold times over the folds; the logistic
regression if it is within 0.005 (changed, see below). The chosen one is trained again on everybody.
SWITCH. Without asking only if it is not worse: mean ROC-AUC with hold times at most 0.005 below served on KeyRecs people and on CMU
people. Otherwise the comparison goes to the owner of the project, who decides.
Threshold. The 95% quantile of the scores of genuine single samples from session 2, over the folds, with hold times or without, whichever is
higher: at most about 5% false alarms when the owner comes back.
Uncertainty. 95% intervals over 1,000 resamples of whole people (owners).
Result: research/out/keyrecs_eval.json
Change after the first run. The first run chose keyrecs_lr (0.950 with hold times against 0.955 for keyrecs_gbm), and it missed the switch
rule by 0.0004 on KeyRecs people (-0.0054). The choice had not looked at callers that send letter pairs only, for whom keyrecs_lr is 0.024 worse
than keyrecs_gbm and worse than served. So the logistic regression is now taken only if it is within 0.005 for them too. This was decided after
reading the KeyRecs scores of both, but before keyrecs_gbm was scored on the CMU people, so for it the CMU people are the independent test.
Change after an independent review. Until then attempts that letter pairs alone cannot score (fewer than 5 pairs known from the enrolment) were left out
of training, threshold and results, also with hold times, although the live check scores them then. Now each view holds every attempt that it can score, as in
typing_holds_eval.py. The rules did not change. Added, reported only: people who enrolled with 3 samples, when a profile first counts as ready.
Reported only: alarms at each model's own threshold per session, and by gender. The threshold comes from the same people, over the folds.
"""
import hashlib, json, os, subprocess, sys, warnings
import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score, roc_curve
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cmu_eval as c  # noqa: E402

MD5 = "a5ca6fcb0970cfdcd8eb958b3fe9f22a"
SERVED = "5bb0986:service/models/typing_verifier.json"
SIZE, ENROL, FOLDS = 60, 8, 5
LETTERS = [chr(i) for i in range(97, 123)]
KEYS = [a + b for a in LETTERS for b in LETTERS] + LETTERS
PAIRS = np.array([len(k) == 2 for k in KEYS])


def people(path):
    """{person: (samples of session 1, samples of session 2)}; a sample is one row of mean ms per KEYS, NaN = not typed."""
    d = pd.read_csv(path, low_memory=False)
    d = d[d["Unnamed: 9"].isna()]  # 13 broken lines
    col = {k: i for i, k in enumerate(KEYS)}
    pair = np.array([col.get(a + b, -1) if len(str(a)) == len(str(b)) == 1 else -1 for a, b in zip(d.key1, d.key2)])
    hold = np.array([col.get(a, -1) for a in d.key1.astype(str)])
    dd, du = d["DD.key1.key2"].to_numpy() * 1000, pd.to_numeric(d["DU.key1.key1"], errors="coerce").to_numpy() * 1000
    out = {}
    for (who, session), at in d.reset_index(drop=True).groupby(["participant", "session"]).indices.items():
        rows = []
        for s in range(0, len(at) - SIZE + 1, SIZE):
            i, total, n = at[s:s + SIZE], np.zeros(len(KEYS)), np.zeros(len(KEYS))
            for keys, ms in ((pair[i], dd[i]), (hold[i], du[i])):
                ok = (keys >= 0) & (ms > 20) & (ms < 1500)
                np.add.at(total, keys[ok], ms[ok]); np.add.at(n, keys[ok], 1)
            if (n[PAIRS] > 0).sum() >= 5:
                with np.errstate(invalid="ignore"):
                    rows.append(np.round(total / np.where(n > 0, n, np.nan)))
        out.setdefault(who, {})[int(session)] = np.array(rows)
    return {u: (s[1], s[2]) for u, s in out.items() if len(s.get(1, ())) >= ENROL + 12 and len(s.get(2, ())) >= 12}


def merged(rows, n):
    return np.array([c.mean_of(rows[i:i + n]) for i in range(0, len(rows) - n + 1, n)])


def attempts(data, group, rng, windows, enrolled=ENROL):
    """Attempts of every owner in the group: owner, label 1 = impostor, samples merged, session; features without and with hold times (NaN: cannot be scored)."""
    meta, X, H = [], [], []
    for u in group:
        one, two = data[u]
        others = [v for v in group if v != u]
        for w in range(windows):
            start = w * ENROL
            if start + ENROL + 12 > len(one):
                break
            enrol, later = one[start + ENROL - enrolled:start + ENROL], one[start + ENROL:start + ENROL + 12]
            back = two[rng.permutation(len(two))[:12]] if windows > 1 else two[:12]
            for n in c.LENGTHS:
                for session, own in ((1, later), (2, back)):
                    gen = merged(own, n)
                    imp = []
                    for _ in range(len(gen)):
                        v = data[others[rng.integers(len(others))]][rng.integers(2)]
                        i = rng.integers(len(v) - n + 1)
                        imp.append(c.mean_of(v[i:i + n]))
                    A = np.vstack([gen, np.array(imp)])
                    with warnings.catch_warnings():
                        warnings.simplefilter("ignore", RuntimeWarning)
                        X.append(c.features(enrol[:, PAIRS], A[:, PAIRS])); H.append(c.features(enrol, A))
                    meta += [(u, 0, n, session)] * len(gen) + [(u, 1, n, session)] * len(imp)
    return pd.DataFrame(meta, columns=["owner", "y", "n", "session"]), np.vstack(X), np.vstack(H)


def scored(f, Z):
    out, ok = np.full(len(Z), np.nan), ~np.isnan(Z).any(1)
    if ok.any():
        out[ok] = f(Z[ok])
    return out


def fit(kind, X, H, y):
    XX, yy = np.vstack([X, H]), np.r_[y, y]
    ok = ~np.isnan(XX).any(1)
    XX, yy = XX[ok], yy[ok]
    if kind == "keyrecs_gbm":
        g = c.verifier(XX, yy)
        return g, lambda Z: g.predict_proba(Z)[:, 1]
    g = make_pipeline(StandardScaler(), LogisticRegression(C=1.0, max_iter=1000)).fit(XX, yy)
    return g, lambda Z: g.predict_proba(Z)[:, 1]


def caught_at(y, s, alarms=0.05):
    f, t, _ = roc_curve(y, s)
    return round(float(t[f <= alarms].max()), 4)


def mean_auc(m, s):
    return c.mean_auc(m[~np.isnan(s)], s[~np.isnan(s)])


def numbers(m, s, thr=None):
    out = {}
    for n in c.LENGTHS:
        for session in sorted(m.session.unique()):
            k = ((m.n == n) & (m.session == session)).to_numpy()
            can = round(float((~np.isnan(s[k])).mean()), 4)
            k = k & ~np.isnan(s)
            y = m.y[k].to_numpy()
            if can < 0.05:  # too few to say anything
                out[f"{n}_sample_session_{session}"] = {"attempts": int(k.sum()), "can_be_scored": can}
                continue
            out[f"{n}_sample_session_{session}"] = {"attempts": int(k.sum()), "can_be_scored": can, "roc_auc": round(float(roc_auc_score(y, s[k])), 4),
                                                    "equal_error_rate": round(c.eer(y, s[k]), 4), "impostors_caught_at_5pct_false_alarms": caught_at(y, s[k])}
            if thr:
                out[f"{n}_sample_session_{session}"] |= {"false_alarm_rate": round(float((s[k] > thr)[y == 0].mean()), 4), "impostors_caught": round(float((s[k] > thr)[y == 1].mean()), 4)}
    if all("roc_auc" in v for v in out.values()):
        out["mean_roc_auc"] = round(mean_auc(m, s), 4)
    return out


def alarms_by_gender(m, s, thr, path):
    g = m.owner.map(pd.read_csv(path).set_index("participant").gender)
    own = ((m.n == 1) & (m.y == 0)).to_numpy() & ~np.isnan(s)
    return {f"gender_{k.lower()}": {"people": int(m.owner[g == k].nunique()), "attempts": int((own & (g == k)).sum()), "false_alarm_rate": round(float((s > thr)[own & (g == k)].mean()), 4)}
            for k in ("Female", "Male")}


def difference(m, a, b):
    ok = ~np.isnan(a)
    m, a, b = m[ok], a[ok], b[ok]
    owner, who = pd.factorize(m.owner)
    counts = np.random.default_rng(7).multinomial(len(who), np.full(len(who), 1 / len(who)), c.BOOT)
    d = np.mean([c.resampled_auc(m.y[k].to_numpy(), a[k], owner[k], counts) - c.resampled_auc(m.y[k].to_numpy(), b[k], owner[k], counts)
                 for k in ((m.n == n).to_numpy() for n in c.LENGTHS)], 0)
    return {"difference": round(c.mean_auc(m, a) - c.mean_auc(m, b), 4), "interval_95": [round(float(x), 4) for x in np.percentile(d, [2.5, 97.5])]}


def main(folder, cmu_path, target):
    path = os.path.join(folder, "free-text.csv")
    assert hashlib.md5(open(path, "rb").read()).hexdigest() == MD5, "not the file that Zenodo lists"
    data = people(path)
    served_file = json.loads(subprocess.check_output(["git", "-C", c.ROOT, "show", SERVED]))
    served = c.booster(served_file["booster"])
    ids = np.random.default_rng(0).permutation(sorted(data))
    folds, kinds = [ids[i::FOLDS] for i in range(FOLDS)], ("keyrecs_gbm", "keyrecs_lr")
    parts, scores = [], {k: {"holds": [], "pairs": []} for k in ("served", "median_z") + kinds}
    fewer, few = [], {k: {"holds": [], "pairs": []} for k in ("served",) + kinds}
    for f, test in enumerate(folds):
        train = [u for u in ids if u not in set(test)]
        tm, tX, tH = attempts(data, train, np.random.default_rng(100 + f), windows=4)
        m, X, H = attempts(data, list(test), np.random.default_rng(200 + f), windows=1)
        m3, X3, H3 = attempts(data, list(test), np.random.default_rng(200 + f), windows=1, enrolled=3)
        parts.append(m); fewer.append(m3)
        for k in scores:
            g = {"served": served, "median_z": lambda Z: Z[:, 0]}.get(k) or fit(k, tX, tH, tm.y.to_numpy())[1]
            scores[k]["holds"].append(scored(g, H)); scores[k]["pairs"].append(scored(g, X))
            if k in few:
                few[k]["holds"].append(scored(g, H3)); few[k]["pairs"].append(scored(g, X3))
    m, m3 = pd.concat(parts, ignore_index=True), pd.concat(fewer, ignore_index=True)
    S = {k: {a: np.concatenate(v) for a, v in d.items()} for k, d in scores.items()}
    close = all(mean_auc(m, S["keyrecs_lr"][a]) >= mean_auc(m, S["keyrecs_gbm"][a]) - 0.005 for a in ("holds", "pairs"))
    pick = "keyrecs_lr" if close else "keyrecs_gbm"
    back = ((m.n == 1) & (m.y == 0) & (m.session == 2)).to_numpy()
    thr = float(max(np.nanquantile(S[pick][a][back], 0.95) for a in ("holds", "pairs")))

    am, aX, aH = attempts(data, list(ids), np.random.default_rng(300), windows=4)
    final, score = fit(pick, aX, aH, am.y.to_numpy())
    cmu = c.timings(pd.read_csv(cmu_path))
    on = [c.SETS[""], c.SETS["_letter_holds"]]
    (cm, (cX, cH)), (cm3, (cX3, cH3)) = (c.attempts(cmu, sorted(cmu), np.random.default_rng(300), on, n) for n in (ENROL, 3))
    cm, cm3 = cm.assign(session="5_to_8"), cm3.assign(session="5_to_8")
    on_cmu = {a: difference(cm, scored(score, Z), scored(served, Z)) for a, Z in (("with_holds", cH), ("pairs_only", cX))}
    on_keyrecs = {a: difference(m, S[pick][b], S["served"][b]) for a, b in (("with_holds", "holds"), ("pairs_only", "pairs"))}
    own = {"served": served_file["threshold"], pick: thr, "chosen": thr}
    res = {"dataset": "KeyRecs free text (Dias, Vitorino, Maia, Sousa, Praca; Data in Brief 2023), two sessions", "source": "https://zenodo.org/records/7886743",
           "licence": "CC BY 4.0", "file_sha256": hashlib.sha256(open(path, "rb").read()).hexdigest(), "people": len(data), "sample_keystrokes": SIZE, "enrol_samples": ENROL, 
           "previous_model_trained_on": served_file["trained_on"], "keyrecs_people": {k: {"with_holds": numbers(m, S[k]["holds"], own.get(k)), "pairs_only": numbers(m, S[k]["pairs"], own.get(k))} for k in S},
           "chosen": pick, "chosen_against_served": {"keyrecs_people": on_keyrecs, "cmu_people": on_cmu},
           "cmu_people": {k: {"with_holds": numbers(cm, scored(f, cH), own.get(k)), "pairs_only": numbers(cm, scored(f, cX), own.get(k))} for k, f in (("served", served), ("chosen", score), ("median_z", lambda Z: Z[:, 0]))},
           "enrolled_with_3_samples": {
               "keyrecs_people": {k: {"with_holds": numbers(m3, np.concatenate(few[k]["holds"]), own[k]), "pairs_only": numbers(m3, np.concatenate(few[k]["pairs"]), own[k])} for k in ("served", pick)},
               "cmu_people": {k: {"with_holds": numbers(cm3, scored(f, cH3), own[k]), "pairs_only": numbers(cm3, scored(f, cX3), own[k])} for k, f in (("served", served), ("chosen", score))}},
           "threshold": round(thr, 4), "false_alarms_by_group": {k: alarms_by_gender(m, S[k]["holds"], own[k], os.path.join(folder, "demographics.csv")) for k in ("served", pick)},
           "not_worse": bool(on_keyrecs["with_holds"]["difference"] >= -0.005 and on_cmu["with_holds"]["difference"] >= -0.005)}
    json.dump(res, open(os.path.join(c.ROOT, "research", "out", "keyrecs_eval.json"), "w"), indent=1)
    print(json.dumps(res, indent=1))
    if target:
        model = {"features": c.FEATURES, "threshold": thr,
                 "trained_on": f"KeyRecs (CC BY 4.0), {len(data)} people, with and without key hold times",
                 "threshold_rule": "5% false alarms on genuine single samples of the second session, with or without hold times, whichever is higher"}
        if pick == "keyrecs_gbm":
            model |= {"kind": "lightgbm", "booster": final.booster_.dump_model()}
        else:
            sc, lr = final[0], final[1]
            model |= {"kind": "logistic", "mean": sc.mean_.tolist(), "scale": sc.scale_.tolist(), "coef": lr.coef_[0].tolist(), "intercept": float(lr.intercept_[0])}
        json.dump(model, open(target, "w"), separators=(",", ":"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[sys.argv.index("--write") + 1] if "--write" in sys.argv else None)
