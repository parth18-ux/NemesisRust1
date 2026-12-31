"""Typing check: does it get better when it also knows how long each letter key is held down? Trains the new model if it does.

    python3 -I research/typing_holds_eval.py <Keystrokes.zip> <DSL-StrongPasswordData.csv> [--adopt]

Why. On the CMU password data a model trained on CMU did not beat the served one, but hold times helped both models
(research/out/cmu_eval.json, exploratory). CMU is 51 people and one password, so this asks again on free text.

DESIGN (committed before the script first read the data; later changes are recorded at the end).
Data. Aalto 136M Keystrokes (Dhakal, Feit, Kristensson and Oulasvirta, CHI 2018), non-commercial use with attribution. Keystrokes.zip,
SHA-256 5fb217e0e1273017a6789c5c7ebcc00eed624f2f6426c284da2077a88e270420.
People. The 8,000 people of results/aalto_eval.json are left out, its spent test people among them: they are the first
8,000 of the file list after random.Random(0).shuffle, which gives back that run's 7,169 usable people exactly. From the
rest, in random order (seed 1): 4,000 to train, 2,000 to choose, 4,000 to test. Only people with 14 usable sentences count.
Input. As the live check gets it: per letter pair the mean key-down to key-down time, and now per letter key the mean time
it is held down, sent as one-letter names in the same list. Only a to z, 20 to 1500 ms, whole ms. A sentence is usable with
5 letter pairs.
Attempts, as in results/aalto_eval.json: a person enrols with 8 sentences. Genuine: the next 6, one at a time and as two
groups of 3. Impostor: 6 sentences and 2 groups of 3 from other people of the same part.
Candidates, all with the 13 features of crates/rusetect/src/behaviour.rs:
  served         service/models/typing_verifier.json before this change (read from git), on letter pairs only
  served_holds   the same model, not retrained, on pairs and holds
  aalto_holds    LightGBM with the settings of the served model, trained on the 4,000 people. Every attempt is in training
                 twice, with and without holds, because a bank may go on sending pairs only
  cmu_holds      the same, trained on the 51 CMU people only
RULE.
  1. Take the candidate with the best validation ROC-AUC (mean of 1 and 3 sentences) with holds. If served_holds is within
     0.005 of it, take served_holds, because then no model changes.
  2. It replaces the served check only if it is at least 0.02 better than served on validation, the margin the served model had
     to clear, and if callers that send pairs only do not lose: without holds at most 0.005 below served on validation.
  3. The gain must also show on the CMU people, on 6 letter pairs and 8 letter holds: the 95% interval of the difference to
     served is above 0. (For cmu_holds this is the cross-validated result of cmu_eval.json.)
  4. Threshold: the 95% quantile of the scores of genuine single sentences on validation, with holds or without, whichever is
     higher, so neither kind of caller gets more than about 5% false alarms.
  The test people are scored once, after the choice. They decide nothing.
Extra groups, test only: people on phone screens and people aged 50 or over (first 1,500 each in the same random order, not in the
three parts), with impostors from the test people. Some were in the extra groups of the earlier run, which chose nothing.
Uncertainty. 95% intervals over 1,000 resamples of whole people (owners).
Result: research/out/typing_holds_eval.json
Its model was served only on 31 December 2026: Aalto may not be used commercially, so research/keyrecs_eval.py replaced it. Do not use --adopt again.
Changes after the first run. (0) A crash while reading a broken line was fixed before any score was computed. (1) That run
dropped the 24,704 of 64,000 test attempts that pairs alone cannot score, because fewer than 5 pairs were typed in 3 of the
owner's sentences. With holds nearly all of them can be scored, and the live check will score them. So holds now train on, set the
threshold on and report all attempts that they can score ("with_holds_all_attempts"); the choice still compares the same attempts.
(2) Since the first run had read its 4,000 test people, the test now uses 4,000 others. No run used them to train or choose;
195 of them had been in the extra groups of the first run. The rule is the same. The first run chose aalto_holds too; its file is in the commit before this change. (3) Added the
false alarms of the chosen model on the CMU people ("chosen_on_cmu_people"), after the choice. (4) After an independent review: the
share of attempts that can be scored per length, what callers without holds lose on the CMU people, and the test people again with the 3
enrolment sentences at which the live profile becomes ready ("test_enrolled_with_3_sentences"). They decide nothing.
Not independent: when rule 3 was written, cmu_eval.py had already shown that holds help the old model on the same 51 people.
"""
import csv, io, json, os, random, sys, warnings, zipfile
from multiprocessing import Pool
import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cmu_eval as c  # noqa: E402

MODEL = os.path.join(c.ROOT, "service", "models", "typing_verifier.json")
ENROL, NEED, PARTS = 8, 14, {"train": 4000, "validation": 2000, "test": 4000}
EXTRA = 1500


def sentences(text):
    """One {letter pair or letter: mean ms} per typed sentence, in the order typed."""
    by = {}
    for line in text.split("\n")[1:]:
        f = line.rstrip("\r").split("\t")
        try:
            section, event = f[1], (float(f[-4]), float(f[-3]), f[-2].lower())
        except (IndexError, ValueError):
            continue
        by.setdefault(section, []).append(event)
    out = []
    for ev in sorted(by.values(), key=lambda e: min(e)[0]):
        ev.sort()
        acc = {}
        letter = [len(k) == 1 and "a" <= k <= "z" for _, _, k in ev]
        for i, (down, up, k) in enumerate(ev):
            if letter[i] and 20 < up - down < 1500:
                acc.setdefault(k, []).append(up - down)
            if i and letter[i] and letter[i - 1] and 20 < down - ev[i - 1][0] < 1500:
                acc.setdefault(ev[i - 1][2] + k, []).append(down - ev[i - 1][0])
        if sum(len(k) == 2 for k in acc) >= 5:
            out.append({k: float(round(np.mean(v))) for k, v in acc.items()})
    return out


def read(job):
    path, names = job
    with zipfile.ZipFile(path) as z:
        return [(person(n), sentences(z.read(n).decode("utf-8", "ignore"))[:NEED]) for n in names]


def person(name):
    return name.rsplit("/", 1)[1].split("_")[0]


def load(path, names):
    with Pool(4) as p:
        got = dict(x for part in p.imap(read, [(path, names[i:i + 100]) for i in range(0, len(names), 100)]) for x in part)
    return {person(n): got[person(n)] for n in names if len(got[person(n)]) >= NEED}


def rows_of(job):
    """Features of one owner's attempts, with and without holds. The owner's own sentences and the impostors' are dicts."""
    own, impostors, enrol = job
    first, tries = own[ENROL - enrol:ENROL], own[ENROL:] + impostors
    keys = sorted({k for s in first + tries for k in s})
    M = np.array([[s.get(k, np.nan) for k in keys] for s in first + tries])
    single, n_gen = M[enrol:], NEED - ENROL
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # a key that nobody typed has no mean
        A = np.vstack([single[:n_gen], c.mean_of(single[0:3]), c.mean_of(single[3:6]), single[n_gen:n_gen + 6],
                       c.mean_of(single[n_gen + 6:n_gen + 9]), c.mean_of(single[n_gen + 9:n_gen + 12])])
        pairs = np.array([len(k) == 2 for k in keys])
        return c.features(M[:enrol][:, pairs], A[:, pairs]), c.features(M[:enrol], A)


def attempts(group, pool_people, seed, enrol=ENROL):
    """Owner, label 1 = impostor, sentences merged; and the features without and with holds."""
    rnd, ids, jobs = random.Random(seed), sorted(pool_people), []
    for u in group:
        others = [v for v in rnd.sample(ids, 7) if v != u][:6]
        imp = [pool_people[v][rnd.randrange(NEED)] for v in others]
        for v in others[:2]:
            i = rnd.randrange(NEED - 2)
            imp += pool_people[v][i:i + 3]
        jobs.append((group[u], imp, enrol))
    with Pool(4) as p:
        got = p.map(rows_of, jobs, chunksize=50)
    one = [(0, 1)] * 6 + [(0, 3)] * 2 + [(1, 1)] * 6 + [(1, 3)] * 2
    meta = pd.DataFrame([(u, y, n) for u in group for y, n in one], columns=["owner", "y", "n"])
    X, H = np.vstack([a for a, _ in got]), np.vstack([b for _, b in got])
    return Part(meta, X, H)


class Part:
    """Attempts of a group of people: m, X, H are those that pairs alone can score, am and aH all that pairs and holds can score."""

    def __init__(self, meta, X, H):
        ok, scored = ~np.isnan(X).any(1), ~np.isnan(H).any(1)
        self.meta = meta
        self.m, self.X, self.H = meta[ok].reset_index(drop=True), X[ok], H[ok]
        self.am, self.aH = meta[scored].reset_index(drop=True), H[scored]
        self.scored = {f"{n}_sentence": {"attempts": int(k.sum()), "scored_with_pairs_only": round(float(ok[k].mean()), 4), "scored_with_holds": round(float(scored[k].mean()), 4)}
                       for n, k in ((n, (meta.n == n).to_numpy()) for n in c.LENGTHS)}

    def fit(self):
        return c.verifier(np.vstack([self.X, self.aH]), np.r_[self.m.y, self.am.y])

    def numbers(self, f, thr):
        return {"with_holds": numbers(self.m, f(self.H), thr), "with_holds_all_attempts": numbers(self.am, f(self.aH), thr), "pairs_only": numbers(self.m, f(self.X), thr)}


def genuine_singles(m):
    return ((m.y == 0) & (m.n == 1)).to_numpy()


def numbers(m, s, thr):
    out = {"mean_roc_auc": round(c.mean_auc(m, s), 4)}
    for n in c.LENGTHS:
        k = (m.n == n).to_numpy()
        y, hit = m.y[k].to_numpy(), s[k] > thr
        out[f"{n}_sentence"] = {"attempts": int(k.sum()), "roc_auc": round(float(roc_auc_score(y, s[k])), 4), "equal_error_rate": round(c.eer(y, s[k]), 4),
                                "false_alarm_rate": round(float(hit[y == 0].mean()), 4), "impostors_caught": round(float(hit[y == 1].mean()), 4)}
    return out


def difference(m, a, b):
    """Mean ROC-AUC of a minus b, with its interval over people."""
    owner, who = pd.factorize(m.owner)
    counts = np.random.default_rng(7).multinomial(len(who), np.full(len(who), 1 / len(who)), c.BOOT)
    d = np.mean([c.resampled_auc(m.y[k].to_numpy(), a[k], owner[k], counts) - c.resampled_auc(m.y[k].to_numpy(), b[k], owner[k], counts)
                 for k in ((m.n == n).to_numpy() for n in c.LENGTHS)], 0)
    return {"difference": round(c.mean_auc(m, a) - c.mean_auc(m, b), 4), "interval_95": [round(float(x), 4) for x in np.percentile(d, [2.5, 97.5])]}


def main(path, cmu_path, adopt):
    with zipfile.ZipFile(path) as z:
        names = [n for n in z.namelist() if n.endswith("_keystrokes.txt")]
        meta = {r["PARTICIPANT_ID"]: r for r in csv.DictReader(io.StringIO(z.read("Keystrokes/files/metadata_participants.txt").decode("utf-8", "ignore")), delimiter="\t")}
    random.Random(0).shuffle(names)
    fresh = names[8000:]
    random.Random(1).shuffle(fresh)
    rest = fresh[19500:]
    people, new = load(path, fresh[:13500]), load(path, fresh[13500:19500])
    ids = list(people)
    parts = {"train": ids[:4000], "validation": ids[4000:6000], "test": list(new)[:4000]}
    groups = {g: {u: (people | new)[u] for u in v} for g, v in parts.items()}
    assert {g: len(v) for g, v in groups.items()} == PARTS
    age = {u: int(r["AGE"]) if r["AGE"].isdigit() else 0 for u, r in meta.items()}
    keyboard = {u: r["KEYBOARD_TYPE"] for u, r in meta.items()}
    extra = {"phone_screen": [n for n in rest if keyboard.get(person(n)) == "on-screen"][:EXTRA], "age_50_plus": [n for n in rest if age.get(person(n), 0) >= 50][:EXTRA]}
    extra = {g: load(path, v) for g, v in extra.items()}

    data = {g: attempts(d, d, 10 + i) for i, (g, d) in enumerate(groups.items())}
    cmu = c.timings(pd.read_csv(cmu_path))
    cm, (cX, cH) = c.attempts(cmu, sorted(cmu), np.random.default_rng(300), [c.SETS[""], c.SETS["_letter_holds"]])
    cp = Part(cm, cX, cH)
    served_file = c.model_before()
    served = c.booster(served_file["booster"])
    models = {"served_holds": served}
    trained = {"aalto_holds": data["train"].fit(), "cmu_holds": cp.fit()}
    models |= {k: (lambda X, g=g: g.predict_proba(X)[:, 1]) for k, g in trained.items()}

    v = data["validation"]
    vm, vX, vH = v.m, v.X, v.H
    threshold = {k: float(max(np.quantile(f(X)[genuine_singles(m)], 0.95) for m, X in ((v.m, v.X), (v.am, v.aH)))) for k, f in models.items()}
    base = c.mean_auc(vm, served(vX))
    val = {"served": numbers(vm, served(vX), served_file["threshold"])} | {
        k: v.numbers(f, threshold[k]) for k, f in models.items()}
    auc = {k: c.mean_auc(vm, f(vH)) for k, f in models.items()}
    best = max(auc, key=auc.get)
    pick = "served_holds" if auc["served_holds"] >= auc[best] - 0.005 else best
    if pick == "cmu_holds":
        on_cmu = json.load(open(os.path.join(c.ROOT, "research", "out", "cmu_eval.json")))["difference_to_served_mean_roc_auc"]["cmu_gbm_letter_holds"]
    else:
        on_cmu = difference(cp.m, models[pick](cp.H), served(cp.X))
    rule = {"gain_on_validation": round(auc[pick] - base, 4), "gain_is_enough": bool(auc[pick] >= base + 0.02),
            "pairs_only_change_on_validation": round(c.mean_auc(vm, models[pick](vX)) - base, 4),
            "pairs_only_not_worse": bool(c.mean_auc(vm, models[pick](vX)) >= base - 0.005),
            "on_cmu_people": on_cmu, "shows_on_cmu": bool(on_cmu["interval_95"][0] > 0)}
    passed = rule["gain_is_enough"] and rule["pairs_only_not_worse"] and rule["shows_on_cmu"]

    t = data["test"]
    m, X, H = t.m, t.X, t.H
    s0, thr0 = served(X), served_file["threshold"]
    test = {"served": numbers(m, s0, thr0)} | {k: t.numbers(f, threshold[k]) | {"with_holds_against_served": difference(m, f(H), s0)} for k, f in models.items()}
    f, thr = models[pick], threshold[pick]

    few = attempts(groups["test"], groups["test"], 12, enrol=3)  # the same attempts, 3 enrolment sentences
    three = {"scored": few.scored, "chosen_with_holds_all_attempts": numbers(few.am, f(few.aH), thr)}

    in_group = {"age_under_50": lambda u: 0 < age.get(u, 0) < 50, "age_50_plus": lambda u: age.get(u, 0) >= 50, "keyboard_full": lambda u: keyboard.get(u) == "full",
                "keyboard_laptop": lambda u: keyboard.get(u) == "laptop", "gender_female": lambda u: meta.get(u, {}).get("GENDER") == "female",
                "gender_male": lambda u: meta.get(u, {}).get("GENDER") == "male"}

    def alarms(f, thr, m, X, inside):
        k = genuine_singles(m) & m.owner.map(inside).to_numpy()
        return {"genuine_attempts": int(k.sum()), "false_alarm_rate": round(float((f(X)[k] > thr).mean()), 4)}
    fairness = {g: {"served": alarms(served, thr0, m, X, q), "chosen_with_holds_all_attempts": alarms(f, thr, t.am, t.aH, q), "chosen_pairs_only": alarms(f, thr, m, X, q)}
                for g, q in in_group.items()}
    more = {}
    for i, (g, d) in enumerate(extra.items()):
        e = attempts(d, groups["test"], 50 + i)
        more[g] = {"people": len(d), "scored": e.scored, "served": numbers(e.m, served(e.X), thr0), "chosen": e.numbers(f, thr)}

    res = {"dataset": "Aalto 136M Keystrokes (real; desktop, laptop and phone keyboards)", "source": "https://userinterfaces.aalto.fi/136Mkeystrokes/",
           "citation": "Dhakal, Feit, Kristensson, Oulasvirta. Observations on Typing from 136 Million Keystrokes. CHI 2018.",
           "licence": "non-commercial use with attribution", "people": {g: len(d) for g, d in groups.items()}, "enrol_sentences": ENROL, "test_scored": t.scored, "test_enrolled_with_3_sentences": three,
           "validation": val, "chosen": pick, "rule": rule, "adopt": bool(passed), "chosen_on_cmu_people": cp.numbers(models[pick], threshold[pick]) | {"pairs_only_against_served": difference(cp.m, models[pick](cp.X), served(cp.X))}, "thresholds": {"served": thr0} | {k: round(v, 4) for k, v in threshold.items()},
           "test": test, "test_false_alarms_by_group": fairness, "extra_groups": more}
    json.dump(res, open(os.path.join(c.ROOT, "research", "out", "typing_holds_eval.json"), "w"), indent=1)
    print(json.dumps(res, indent=1))
    if adopt and passed and pick in trained:
        origin = "Aalto 136M Keystrokes, 4,000 random participants, with and without key hold times" if pick == "aalto_holds" else "CMU Keystroke Dynamics Benchmark, 51 people, with and without key hold times"
        model = {"kind": "lightgbm", "features": c.FEATURES, "booster": trained[pick].booster_.dump_model(), "threshold": thr, "trained_on": origin,
                 "threshold_rule": "5% false alarms on genuine 1-sentence attempts of validation participants, with or without hold times, whichever is higher"}
        json.dump(model, open(MODEL, "w"), separators=(",", ":"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], "--adopt" in sys.argv)
