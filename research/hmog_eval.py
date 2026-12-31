"""What HMOG can teach the session checks: phone typing and touch swipes. RESEARCH ONLY, no model is written.

    python3 -I research/hmog_eval.py <folder with the 100 person zips of hmog_dataset.zip>

Licence. HMOG (Sitova et al., IEEE TIFS 2016; College of William and Mary) allows non-commercial research only and may not be
passed on. So nothing trained here goes into service/models, no row of the data is in the repository, and no number here
chooses a served model. hmog_dataset.zip from the university's own link, MD5 4fd46756abec13815f426c66a58e626f, terms accepted by Parth
Sharma on 31 December 2026.

DESIGN (committed before the script first computed a score; later changes are recorded at the end).
Data. 100 real people on one phone model, 24 sessions each: reading, writing and map tasks, sitting and walking. Labels: who
held the phone. No fraud, no payments.
Split. Five folds by person (seed 0), as in cmu_eval.py: a model trained here scores only people it has not seen, and impostors
come from the same fold.

A. Typing on the phone. Writing sessions, key down and key up of the letters. 50 key presses in a row are one sample ("sentence").
   Attempts as in typing_holds_eval.py: enrol with the first 8 samples of the person, genuine are the last 6, which come from a later session.
   served        the typing model with key hold times served on 31 December 2026 (typing_holds_eval.py), given pairs only or pairs and holds. It
                 has never seen HMOG or this phone
   hmog_trained  LightGBM with the same settings, trained on HMOG people
B. Touch. Reading sessions, one finger. A swipe is a touch that moves 50 pixels or more; it becomes 12 numbers (time, start, end, travel,
   straightness, speed, contact size). Enrolment: 100 swipes spread over the first half of the person's reading sessions. Attempts:
   10 swipes in a row from the second half, up to 20 per person, and as many from other people.
   distance      mean distance of the attempt's averages from the owner's, in the owner's spreads; no training
   lda           the kind of model PRAMAAN's authors named as next to port (docs/decision.md 8f): averages and spreads of 10 swipes, a linear
                 discriminant projection fitted on training people, distance to the owner's centre
   gbm           LightGBM on the 24 deviations from the owner, trained on training people
RuseTect serves no touch model today, so B has no served number to beat. The account-takeover check takes a touch deviation from the bank.
Uncertainty. 95% intervals over 1,000 resamples of whole people (owners).
Result: research/out/hmog_eval.json
Changes after the first run. That run enrolled everybody from one sitting ("enrolled_in_one_session") and gave many false alarms in the
later session. A bank enrols over several sessions, so the same attempts are also scored after enrolling with 2 samples from each of the
first four writing sessions ("enrolled_over_four_sessions"). Nothing else changed.
"""
import json, os, subprocess, sys, warnings, zipfile
from multiprocessing import Pool
import numpy as np
import pandas as pd
from sklearn.discriminant_analysis import LinearDiscriminantAnalysis
from sklearn.metrics import roc_auc_score

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cmu_eval as c  # noqa: E402
import typing_holds_eval as t  # noqa: E402

PRESSES, WINDOW, ENROL_SWIPES, MAX_TRIES = 50, 10, 100, 20
SWIPE = ["log_time", "x0", "y0", "x1", "y1", "dx", "dy", "log_travel", "straightness", "log_speed", "size_mean", "size_max"]


def served_then():
    """The typing model served on 31 December 2026, before research/keyrecs_eval.py replaced it"""
    return json.loads(subprocess.check_output(["git", "-C", c.ROOT, "show", "5bb0986:service/models/typing_verifier.json"]))


def table(z, person, session, name, cols, use):
    f = f"{person}/{person}_session_{session}/{name}.csv"
    if f not in z.NameToInfo or not z.getinfo(f).file_size:
        return pd.DataFrame(columns=cols)
    return pd.read_csv(z.open(f), header=None, names=cols, usecols=use, on_bad_lines="skip").apply(pd.to_numeric, errors="coerce").dropna()


def samples(z, person, session):
    """Timings of each run of 50 key presses: letter pairs (down to down) and letters (down to up), as the live check gets them."""
    k = table(z, person, session, "KeyPressEvent", ["sys", "time", "act", "type", "key", "rot"], ["time", "type", "key"]).sort_values("time", kind="stable")
    ups = {key: g.time.to_numpy() for key, g in k[k.type == 1].groupby("key")}
    down = k[k.type == 0]
    ev = [(when, chr(int(key)).lower() if 65 <= key <= 90 or 97 <= key <= 122 else None, key) for when, key in zip(down.time, down.key)]
    out = []
    for s in range(0, len(ev) - PRESSES + 1, PRESSES):
        acc, run = {}, ev[s:s + PRESSES]
        for i, (when, letter, key) in enumerate(run):
            if letter is None:
                continue
            after = ups.get(key, np.empty(0))
            j = np.searchsorted(after, when, side="right")
            if j < len(after) and 20 < after[j] - when < 1500:
                acc.setdefault(letter, []).append(after[j] - when)
            if i and run[i - 1][1] and 20 < when - run[i - 1][0] < 1500:
                acc.setdefault(run[i - 1][1] + letter, []).append(when - run[i - 1][0])
        if sum(len(p) == 2 for p in acc) >= 5:
            out.append({p: float(round(np.mean(v))) for p, v in acc.items()})
    return out


def swipes(z, person, session):
    e = table(z, person, session, "TouchEvent", ["sys", "time", "act", "fingers", "id", "kind", "x", "y", "press", "size", "rot"], ["time", "fingers", "kind", "x", "y", "size", "rot"])
    e = e.sort_values("time", kind="stable")
    e["touch"] = (e.kind == 0).cumsum()
    out = []
    for _, g in e.groupby("touch"):
        if len(g) < 4 or (g.fingers != 1).any() or g.rot.iloc[0] != 0 or g.kind.iloc[0] != 0:
            continue
        x, y, d = g.x.to_numpy(), g.y.to_numpy(), g.time.iloc[-1] - g.time.iloc[0]
        travel, chord = np.hypot(np.diff(x), np.diff(y)).sum(), np.hypot(x[-1] - x[0], y[-1] - y[0])
        if chord >= 50 and d > 0:
            out.append([np.log(d), x[0], y[0], x[-1], y[-1], x[-1] - x[0], y[-1] - y[0], np.log(travel), chord / travel, np.log(travel / d), g["size"].mean(), g["size"].max()])
    return np.array(out).reshape(-1, len(SWIPE))


def read(path):
    """Typing samples in time order and swipes per reading session, for one person."""
    person = os.path.basename(path)[:-4]
    typed, touch = [], []
    with zipfile.ZipFile(path) as z:
        for s in range(1, 25):
            files = {n.rsplit("/", 1)[1] for n in z.namelist() if n.startswith(f"{person}/{person}_session_{s}/")}
            task = "read" if "Reading1answer" in files else "write" if "Writing1answer" in files else "map"
            if task == "write":
                typed.append(samples(z, person, s))
            elif task == "read":
                touch.append(swipes(z, person, s))
    return person, typed, touch


def owner_view(enrol, tries):
    """Deviations of windows of swipes from the owner: averages in the owner's spreads, and log ratio of the spreads."""
    mu, sd = enrol.mean(0), enrol.std(0) + 1e-6
    return np.array([np.r_[np.abs(w.mean(0) - mu) / sd, np.log((w.std(0) + 1e-6) / sd)] for w in tries])


def window(w):
    return np.r_[w.mean(0), w.std(0)]


def touch_attempts(people, group, rng):
    meta, dev, raw, centre = [], [], [], []
    for u in group:
        enrol, own = people[u]
        others = [v for v in group if v != u]
        gen = own[:MAX_TRIES]
        imp = [people[v][1][rng.integers(len(people[v][1]))] for v in rng.choice(others, len(gen))]
        meta += [(u, 0, 1)] * len(gen) + [(u, 1, 1)] * len(imp)
        dev.append(owner_view(enrol, gen + imp))
        raw += [window(w) for w in gen + imp]
        blocks = np.array([window(enrol[i:i + WINDOW]) for i in range(0, ENROL_SWIPES, WINDOW)])
        centre += [blocks] * (len(gen) + len(imp))
    return pd.DataFrame(meta, columns=["owner", "y", "n"]), np.vstack(dev), np.array(raw), np.array(centre)


def summary(m, s):
    owner, who = pd.factorize(m.owner)
    counts = np.random.default_rng(7).multinomial(len(who), np.full(len(who), 1 / len(who)), c.BOOT)
    ci = np.percentile(c.resampled_auc(m.y.to_numpy(), s, owner, counts), [2.5, 97.5])
    return {"roc_auc": round(float(roc_auc_score(m.y, s)), 4), "interval_95": [round(float(x), 4) for x in ci], "equal_error_rate": round(c.eer(m.y, s), 4)}


def typing(people):
    served_file = served_then()
    served = c.booster(served_file["booster"])
    folds = np.array_split(np.random.default_rng(0).permutation(sorted(people)), c.FOLDS)
    rows = []
    for i, test in enumerate(folds):
        group = {u: people[u] for u in test}
        train = {u: people[u] for u in people if u not in group}
        p, g = t.attempts(group, group, 200 + i), t.attempts(train, train, 100 + i).fit()
        f = lambda X, g=g: g.predict_proba(X)[:, 1]
        rows.append((p, f))
    out = {"people": len(people), "scored": {"attempts": sum(len(p.meta) for p, _ in rows), "with_pairs_only": round(sum(len(p.m) for p, _ in rows) / sum(len(p.meta) for p, _ in rows), 4),
                                             "with_holds": round(sum(len(p.am) for p, _ in rows) / sum(len(p.meta) for p, _ in rows), 4)}}
    for view, m, X in (("pairs_only", "m", "X"), ("with_holds", "am", "aH")):
        both = pd.concat([getattr(p, m) for p, _ in rows], ignore_index=True)
        s = {"served": np.concatenate([served(getattr(p, X)) for p, _ in rows]), "hmog_trained": np.concatenate([f(getattr(p, X)) for p, f in rows])}
        out[view] = {}
        for n in c.LENGTHS:
            k = (both.n == n).to_numpy()
            out[view][f"{n}_sample"] = {name: summary(both[k].reset_index(drop=True), v[k]) for name, v in s.items()}
            hit, y = s["served"][k] > served_file["threshold"], both.y[k].to_numpy()
            out[view][f"{n}_sample"]["served"] |= {"false_alarm_rate": round(float(hit[y == 0].mean()), 4), "impostors_caught": round(float(hit[y == 1].mean()), 4)}
    return out


def touch(people):
    folds = np.array_split(np.random.default_rng(0).permutation(sorted(people)), c.FOLDS)
    ms, scores = [], {"distance": [], "lda": [], "gbm": []}
    for i, test in enumerate(folds):
        train = [u for u in people if u not in set(test)]
        tm, tD, _, _ = touch_attempts(people, train, np.random.default_rng(100 + i))
        m, D, R, E = touch_attempts(people, list(test), np.random.default_rng(200 + i))
        gbm = c.verifier(tD, tm.y)
        W = [(u, window(people[u][0][j:j + WINDOW])) for u in train for j in range(0, ENROL_SWIPES, WINDOW)] + [(u, window(w)) for u in train for w in people[u][1][:MAX_TRIES]]
        X = np.array([w for _, w in W])
        mu, sd = X.mean(0), X.std(0) + 1e-9
        lda = LinearDiscriminantAnalysis(solver="eigen", shrinkage="auto", n_components=15).fit((X - mu) / sd, [u for u, _ in W])
        centres = lda.transform((E.reshape(-1, X.shape[1]) - mu) / sd).reshape(len(E), -1, 15).mean(1)
        scores["distance"].append(D[:, :len(SWIPE)].mean(1))
        scores["lda"].append(np.linalg.norm(lda.transform((R - mu) / sd) - centres, axis=1))
        scores["gbm"].append(gbm.predict_proba(D)[:, 1])
        ms.append(m)
    m = pd.concat(ms, ignore_index=True)
    return {"people": len(people), "swipes_per_attempt": WINDOW, "enrol_swipes": ENROL_SWIPES, "attempts": len(m)} | {k: summary(m, np.concatenate(v)) for k, v in scores.items()}


def main(folder):
    paths = sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".zip"))
    with Pool(4) as p:
        got = p.map(read, paths, chunksize=1)
    typed, spread, touched = {}, {}, {}
    for person, sessions, reading in got:
        first, last = [x for s in sessions[:-1] for x in s], sessions[-1] if sessions else []
        if len(first) >= t.ENROL and len(last) >= t.NEED - t.ENROL:
            typed[person] = first[:t.ENROL] + last[-(t.NEED - t.ENROL):]
            if len(sessions) >= 5 and all(len(s) >= 2 for s in sessions[:4]):
                spread[person] = [x for s in sessions[:4] for x in s[:2]] + typed[person][t.ENROL:]
        half = len(reading) // 2
        early = np.vstack(reading[:half]) if half else np.empty((0, len(SWIPE)))
        late = [s[i:i + WINDOW] for s in reading[half:] for i in range(0, len(s) - WINDOW + 1, WINDOW)]
        if len(early) >= ENROL_SWIPES and len(late) >= 5:
            pick = np.sort(np.random.default_rng(int(person)).permutation(len(late))[:MAX_TRIES])
            touched[person] = (early[np.linspace(0, len(early) - 1, ENROL_SWIPES).astype(int)], [late[i] for i in pick])
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        res = {"dataset": "HMOG (real people, one phone model)", "source": "https://hmog-dataset.github.io/hmog/", "licence": "non-commercial research only, no redistribution; nothing trained here is served",
               "citation": "Sitova et al. HMOG: New Behavioral Biometric Features for Continuous Authentication of Smartphone Users. IEEE TIFS 2016.",
               "people_in_data": len(paths), "served_model": served_then()["trained_on"],
               "typing_on_phone": {"enrolled_in_one_session": typing(typed), "enrolled_over_four_sessions": typing(spread)}, "touch_swipes": touch(touched)}
    json.dump(res, open(os.path.join(c.ROOT, "research", "out", "hmog_eval.json"), "w"), indent=1)
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main(sys.argv[1])
