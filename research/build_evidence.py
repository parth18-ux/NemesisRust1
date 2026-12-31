"""Build docs/MODEL_EVIDENCE.md (roadmap ML-02, R-01, R-02, R-04) from committed result files. It runs no model.

    python3 -I research/build_evidence.py            writes the document
    python3 -I research/build_evidence.py --check    fails when the committed document is not what the files give

Every number is read from a file and shown with that file. A missing file or key stops the build: a value that was never
measured is written as NM in the text below, so a renamed key can never turn into "not measured" by itself.
"""
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parent.parent
DOC = ROOT / "docs" / "MODEL_EVIDENCE.md"
NM = "not measured"
RO, RE = "research/out/", "results/"
SERVED_SUM = "hardened_pre_calibration"  # the served order: sum the pair before calibration (docs/decision.md, 5)


class Missing(Exception):
    pass


def get(file, *keys, root=ROOT):
    """The value under keys in a committed result file."""
    try:
        value = json.loads((root / file).read_bytes())
    except (OSError, ValueError) as e:
        raise Missing(f"{file}: {e}") from None
    for i, k in enumerate(keys):
        try:
            value = value[k]
        except (KeyError, IndexError, TypeError):
            raise Missing(f"{file}: no key {' > '.join(map(str, keys[:i + 1]))}") from None
    return value


def num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v:
        raise Missing(f"not a number: {v!r}")
    return f"{v:,}" if isinstance(v, int) else f"{v:.4f}".rstrip("0").rstrip(".") if abs(v) >= 0.001 else f"{v:.2g}"


def pct(v):
    num(v)
    return f"{100 * v:.1f}%"


def ci(pair):
    lo, hi = pair
    return f"[{num(lo)}, {num(hi)}]"


def src(*files):
    return ", ".join(f"[{f.rsplit('/', 1)[-1]}](../{f})" for f in files)


def rules_now():
    return re.search(r'"(ctx-[\d.]+)"', (ROOT / "crates/rusetect/src/context_rules.rs").read_text())[1]


def old_model_note():
    """coordination_eval.json does not name its model: infer it from the alert counts."""
    f = RE + "coordination_eval.json"
    a, b = get(f, "fusion", "HI", "without_rule", "test"), get(f, "HI", "test", "payment_model_verify_or_more")
    now, prev = get(RE + "full_eval_HI.json", "levels", "combined_final", "verify_or_more"), get(RE + "retrain_extended.json", "candidates", "current", "HI", "test", "caught_at_verify_volume")
    if (b["flagged"], b["caught"]) != (prev["alerts"], prev["caught"]) or a["flagged"] == now["flagged"]:
        raise Missing(f"{f}: no longer looks like the previous models, rewrite this note")
    return (f"The whole file seems to be older than the current models. It does not name its model; we infer this from the counts: without the rule it has {num(a['flagged'])} alerts and "
            f"{num(a['caught'])} caught on HI-Small test ({num(b['flagged'])} and {num(b['caught'])} from the previous payment models, the rest from context), the current models give {num(now['flagged'])} and {num(now['laundering_caught'])}")


def table(head, rows):
    for r in rows:
        if len(r) != len(head):
            raise Missing(f"row of {len(r)} cells under {len(head)} columns: {r[0]}")
    lines = [head, ["---"] * len(head), *rows]
    return "\n".join("| " + " | ".join(r) + " |" for r in lines)


# ---------------------------------------------------------------- ML-02

def left_out_verdict(ap, roc, base):
    """Fails when it ranks no better than chance on either measure."""
    if ap <= base or roc <= 0.5:
        return "**fails**"
    return f"AP {ap / base:.1f} times the base rate"


def transfer():
    uni, tr, reg = RO + "unified_train.json", RO + "hardened_transfer.json", RO + "payment_baseline.json"
    sample = int(re.search(r"^NEG_TRAIN, NEG_EVAL = [\d_]+, ([\d_]+)$", (ROOT / "research/unified_train.py").read_text(), re.M)[1])
    own = {"samld": (RO + "transfer_samld.json", ("in_domain_control", "pr_auc")),
           "amlgentex": (RO + "amlgentex_transfer.json", ("difficult", "in_domain_xgboost_test", "pr_auc_mean")),
           "paysim": (RE + "paysim_eval.json", ("models", "history_only_no_balances", "test_pr_auc")),
           "ieee": (RO + "other_ieee.json", ("transaction_features", "pr_auc")),
           "hismall": (RE + "model_comparison_tabular.json", ("models", "XGBoost", "test", "average_precision"))}
    rows, cap, failed, unread, weak = [], [], [], [], []
    for d in get(tr):
        n, pos = get(tr, d, "test_rows"), get(tr, d, "test_positives")
        base, left = pos / n, get(uni, "test", d, "leave_dataset_out")
        verdict = left_out_verdict(left["pr_auc"], left["roc_auc"], base)
        name = get(tr, d, "label").split(" (")[0]
        real = "real" if get(reg, "datasets", d, "labels").startswith("observed") else "simulated"
        if verdict == "**fails**":
            failed.append(name)
        if get(tr, d, "cascade", "roc_auc") <= 0.5:
            weak.append(name)
        sibling = " (IBM siblings stay in training)" if d.startswith(("hi", "li")) else ""
        rows.append([name, real, num(base), f"{num(left['pr_auc'])} / {num(left['roc_auc'])}", verdict + sibling,
                     " / ".join(num(get(tr, d, "cascade", k)) for k in ("pr_auc", "roc_auc")),
                     " / ".join(num(get(tr, d, "hardened", k)) for k in ("pr_auc", "roc_auc")),
                     num(get(own[d][0], *own[d][1])) if d in own else NM])
        if n <= sample:  # the scored rows are the whole test part, so "top 0.5%" really is 0.5% of the payments
            cap.append([name, "left-one-out model", "top 0.5% of payments", pct(left["recall_top_0.5pct"]), NM, src(uni)])
        else:
            unread.append(name)
    se, sa, am, tab = RO + "served_eval.json", RO + "transfer_samld.json", RO + "holdout_amlsim.json", RE + "model_comparison_tabular.json"
    b = get(se, "all", "bands_at_design_budget", "served", "block")
    cap.append(["HI-Small", "served score", f"{num(b['flags'])} alerts, the block budget", pct(b["recall"]), pct(b["precision"]), src(se)])
    for m in ("Decision Tree", "Logistic Regression", "Dummy (class prior)"):
        t = get(tab, "models", m, "test")
        cap.append(["HI-Small", f"{m}, trained in the domain", "top 0.2% of payments", pct(t["recall_at_top_0_2pct"]), pct(t["precision_at_top_0_2pct"]), src(tab)])
    li, ext = ("candidates", "retrain_HI_LI", "LI", "test", "caught_at_hold_volume"), RE + "retrain_extended.json"
    v = get(ext, *li)
    cap.append(["LI-Small", "served cascade", f"{num(v['alerts'])} alerts, the hold volume", pct(v["recall"]), pct(v["precision"]), src(ext)])
    pil, pay = RE + "pilot_rehearsal.json", RE + "paysim_eval.json"
    day = f"{num(get(pil, 'fixed_budget', 'queue', 'reviews_per_utc_day'))} reviews a day"
    for m, label in (("served", "served score"), ("amount_usd", "amount only"), ("velocity", "payment count in 24 hours"), ("random", "random")):
        v = get(pil, "fixed_budget", "queue", "methods", m)
        cap.append(["HI-Small demo data", label, day + ", reviewed as they arrive", pct(v["confirmed_case_recall"]) + " of cases", pct(v["confirmed_event_yield"]) + " of reviews", src(pil)])
    for b in ("0.1%", "0.5%", "1.0%"):
        v = get(pay, "models", "history_only_no_balances", "budget_" + b)
        cap.append(["PaySim", "own model, trained here", f"{b} budget set on validation; {100 * v['alerts_share_test']:.2f}% alerted on test", pct(v["recall"]), pct(v["precision"]), src(pay)])
    v = get(pay, "models", "rule_payment_empties_account")
    cap.append(["PaySim", "simple rule: the payment empties the account", f"no fixed budget; {pct(v['test_alert_share'])} alerted", pct(v["recall"]), pct(v["precision"]), src(pay)])
    for arm, label in (("served_zero_shot", "served cascade, never trained here"), ("in_domain_control", "own model, trained here")):
        cap.append(["SAML-D", label, "top 0.5% of payments", pct(get(sa, arm, "recall_at_0.5pct_alerts")), pct(get(sa, arm, "precision_at_0.5pct_alerts")), src(sa)])
    cap.append(["AMLSim", "served score", NM + " (only the served bands)", NM, NM, src(am)])

    def row(label, f, value, interval, bound):
        return [label, num(get(f, *value)), ci(get(f, *interval)) if interval else NM, bound, src(f)]
    days, pays = "whole days resampled", "payments resampled"
    ag = RO + "amlgentex_transfer.json"
    cis = [row("HI-Small, served, AP", se, ("all", "pr_auc", "served"), ("all", "pr_auc_ci95_day_bootstrap", "served"), days),
           *[row(f"AMLSim, {l}", am, v, ("ci95_day_bootstrap", c), days) for l, v, c in (
               ("served, AP", ("served", "pr_auc"), "served_pr_auc"), ("served, ROC-AUC", ("served", "roc_auc"), "served_roc_auc"),
               ("cascade, AP", ("cascade", "pr_auc"), "cascade_pr_auc"), ("cascade, ROC-AUC", ("cascade", "roc_auc"), "cascade_roc_auc"),
               ("amount only, AP", ("baseline_amount", "pr_auc"), "amount_pr_auc"))],
           row("AMLgentex difficult, cascade never trained here, AP", ag, ("difficult", "zero_shot_served_model_test", "pr_auc"), ("difficult", "zero_shot_served_model_test", "pr_auc_ci95"), pays),
           row("AMLgentex easy, cascade never trained here, AP", ag, ("easy", "zero_shot_served_model_test", "pr_auc"), ("easy", "zero_shot_served_model_test", "pr_auc_ci95"), pays),
           row("IEEE-CIS, own model trained there, AP", RO + "other_ieee.json", ("transaction_features", "pr_auc"), ("transaction_features", "pr_auc_ci95"), pays)]

    def other(label, f, m, base, pr="pr_auc", roc="roc_auc", note=""):
        v = get(RO + f, *m)
        return [label, base if isinstance(base, str) else num(base), num(v[pr]), ci(v["pr_auc_ci95"]) if "pr_auc_ci95" in v else NM, num(v[roc]), note, src(RO + f)]
    rate = lambda f, *m: get(RO + f, *m, "positives") / get(RO + f, *m, "rows")
    rs = RO + "real_vs_synthetic.json"
    kinds = [[get(tr, d, "label").split(" (")[0], *(num(get(rs, "test", a, d, "roc_auc")) for a in ("real_only", "synthetic_only", "hybrid"))] for d in ("ieee", "sparkov", "banksim", "tabformer")]
    ell, shut = ("other_elliptic.json", "local_features"), "test_after_dark_market_shutdown_ts43plus"
    others = [other("ULB cards, real fraud", "other_ulb.json", ("xgboost",), rate("other_ulb.json", "xgboost")),
              other("Elliptic Bitcoin, real labels", ell[0], ell[1:], rate(*ell)),
              other("Elliptic after the market shutdown", ell[0], (*ell[1:], shut), rate(*ell, shut), note="**collapses** after a change in the world"),
              other("Elliptic++ wallets, real labels", "other_ellipticpp.json", ("xgboost",), rate("other_ellipticpp.json", "xgboost")),
              other("BitcoinHeist, real ransomware", "other_bitcoinheist.json", ("xgboost",), rate("other_bitcoinheist.json", "xgboost"), note="**fails** by F1 at its own threshold: families change over time"),
              other("Ethereum addresses, real flags", "other_ethereum.json", ("xgboost",), get(RO + "other_ethereum.json", "fraud") / get(RO + "other_ethereum.json", "addresses"), "pr_auc_mean", "roc_auc_mean", "random folds, no time test"),
              other("DGraph-Fin, real loan default", "other_dgraph.json", ("node_plus_graph_aggregates",), get(RO + "other_dgraph.json", "fraud_in_heldout_validation") / get(RO + "other_dgraph.json", "labelled", "valid"), note="validation part, test labels are hidden"),
              other("Berka, real loan default", "other_berka.json", ("test",), get(RO + "other_berka.json", "test", "bad") / get(RO + "other_berka.json", "test", "loans"), note=f"only {num(get(RO + 'other_berka.json', 'test', 'bad'))} positives"),
              other("RBA logins, account takeover", "other_rba.json", ("xgboost",), "not recorded for the test part", "pr_auc_weighted", "roc_auc_weighted", f"only {num(get(RO + 'other_rba.json', 'test_takeovers'))} positives"),
              *[other(f"{g}, review spam", "other_gad.json", (g, "plus_neighbour_aggregates"), get(RO + "other_gad.json", g, "positives") / get(RO + "other_gad.json", g, "nodes"), "pr_auc_mean", "roc_auc_mean", "not payments") for g in ("YelpChi", "InstrumentReviews")]]
    return f"""## 1. Cross-domain transfer (ML-02)

**We do not claim that the score transfers to a new bank or a new payment type: the evidence is against it.** On the only pre-registered new
generator (AMLSim) the verdict is: {get(am, "rule", "verdict")}. When a dataset is left out of training, the model is no better
than random on {", ".join(failed)}. The IBM sets look good when left out because the other IBM sets stay in training.

AP is average precision (PR-AUC). The base rate is the share of bad payments, and it is also the AP of a random ranking.
All values in the first table come from the last 20% of time of each dataset. "Fails" means that AP is not above the base
rate, or ROC-AUC is not above 0.5. The served cascade also has a ROC-AUC of 0.5 or less on {", ".join(weak)}.

* **Left out**: a research model ({len(get(uni, "features", "base"))} inputs plus {len(get(uni, "features", "new"))} new ones) trained on the {len(get(tr)) - 1} other datasets. This is the transfer test. It is not the served model.
* **Cascade**: the served cascade. It trained only on HI-Small and LI-Small, so all other rows are transfer.
* **Served score**: it trained on the first 60% of every dataset here, so it is **not** a transfer result.
* **Own model**: trained only inside that dataset. Its inputs differ from ours in IEEE-CIS and PaySim (PaySim: history only, no balances).

{table(["Domain", "Labels", "Base rate", "Left out: AP / ROC-AUC", "Left out: result", "Cascade: AP / ROC-AUC", "Served score: AP / ROC-AUC", "Own model: AP"], rows)}

Sources: {src(uni, tr, reg, *(f for f, _ in own.values()))}.
The served score is also weak inside its own training domains: see IEEE-CIS (the only real labels), TabFormer, AMLgentex and
LI-Large, where it has AP {num(get(tr, "li_large", "hardened", "pr_auc"))} and the cascade alone has {num(get(tr, "li_large", "cascade", "pr_auc"))}.

AMLSim, {num(get(am, "test", "rows"))} test payments, base rate {num(get(am, "test", "prevalence"))}: served AP {num(get(am, "served", "pr_auc"))} and ROC-AUC {num(get(am, "served", "roc_auc"))},
below the amount ranking (AP {num(get(am, "baseline_amount", "pr_auc"))}) and below random. The cascade alone gives AP {num(get(am, "cascade", "pr_auc"))}. Source: {src(am)}.

### Recall and precision at a fixed number of alerts

The capacity differs per row, so do not compare rows with a different capacity. The rows with reviews per day are the only
result at a fixed daily capacity. They use the demo data ({num(get(pil, "fixed_budget", "queue", "confirmed_cases"))} cases), each clock hour re-dated to its own day.

{table(["Domain", "Model", "Capacity", "Recall", "Precision", "Source"], cap)}

For the left-out model this is {NM} on {", ".join(unread)}. `unified_train.json` has a field `recall_top_0.5pct` for them, but `research/unified_train.py`
takes that 0.5% from a sample of about {num(sample)} payments with all bad payments kept. It is not 0.5% of the real payments, so it is not shown.

### Confidence intervals (95%)

{table(["Measure", "Value", "Interval", "Method", "Source"], cis)}

Intervals for the left-out models, and for the served score outside HI-Small and AMLSim, are {NM}.

### Simple baselines

Random is the base rate. Ranking by amount was measured on AMLSim (AP) and on the HI-Small demo data (reviews per day, table above).
PaySim has one simple rule (table above). A simple tree and a logistic regression were measured only on
HI-Small (table above; AP {num(get(tab, "models", "Decision Tree", "test", "average_precision"))} and {num(get(tab, "models", "Logistic Regression", "test", "average_precision"))}, {src(tab)}). For every other domain these baselines are {NM}.

### Real card data against simulated card data

ROC-AUC on test of a research model per training choice. A model trained on one kind works poorly on the other. Source: {src(rs)}.

{table(["Tested on", "Trained on real (IEEE-CIS)", "Trained on simulated cards", "Trained on both"], kinds)}

### Other datasets: new model per dataset, not our score

These rows train and test a new model inside one dataset. They show how hard the dataset is. They say nothing about our score.

{table(["Dataset", "Base rate", "AP", "95% interval", "ROC-AUC", "Note", "Source"], others)}
"""


# ---------------------------------------------------------------- R-01

def robustness():
    ev, hs, fix, sd, am, ph = (RO + f for f in ("evasion_validation.json", "hardened_eval_served.json", "evasion_fix.json", "structuring_defence.json", "holdout_amlsim.json", "pooled_hardening.json"))
    rows = [[a.replace("_", " "), num(v["pr_auc"]), num(v["pr_auc_drop"]), pct(v["block_recall"]), num(v["block_alerts"]), pct(v["block_recall_at_clean_alert_count"]),
             "**open weakness**" if v["known_weakness"] else ""] for a, v in get(ev, "attacks").items()]
    weak = [w.replace("_", " ") for w in get(ev, "known_weaknesses")]
    split = lambda v, *ks: get(sd, "scales", SERVED_SUM, "variants", v, *ks)
    blocked = lambda v: pct(split(v, "pair_aggregated", "block", "laundering_recall_any_part"))
    me, lay, baf, ell = RO + "message_external_eval.json", RE + "layered_engine.json", RE + "baf_variant_eval.json", RO + "other_elliptic.json"
    test = lambda arm: get(hs, "test", "attack", arm)
    su, sl, se, gap = RO + "evasion_suite.json", RO + "slice_results.json", RO + "served_eval.json", RO + "evasion_gap_diagnostic.json"
    names = {"base": "none (clean)", "cheque": "payment format changed to Cheque", "amount_minus10": "amount 10% lower", "amount_jitter": "amount changed at random", "delay_6h": "6 hour delay",
             "split4_spread": "split in 4, spread in time", "split4_new_payees": "split in 4, each to a new payee", "cheque_split4": "Cheque and split in 4"}
    if set(names) != set(get(su, "attacks")):
        raise Missing(f"{su}: the attacks changed")
    hard = [[label, *(pct(get(su, "attacks", a, "hardened_with_pair", k)) for k in ("block", "verify"))] for a, label in names.items()]
    fmt = get(sl, "F_missing_field")
    true, nan, ach = (fmt[k] for k in ("true_format", "format_missing_as_nan", "format_missing_defaulted_to_ACH (current API)"))
    hist = get(sl, "I_history_depth", "history_10000_payments")
    mule = {x: get(RE + f"full_eval_{x}.json", "mule_signature") for x in ("HI", "LI")}
    dr = RE + "drift_amlsim.json"
    unseen = get(lay, "unseen_typology_holdout")
    flat = "XGBoost, all features (flat, supervised only)"
    var = {k: v["months_6_7"]["roc_auc"] for k, v in get(baf, "variants").items()}
    worst = min(var, key=var.get)
    tail = "without_sep11_18_tail"
    shifts = [
        ["Launderer changes the payment format, worst format", "HI-Small test", f"AP {num(get(hs, 'test', 'hardened', 'pr_auc'))} to {num(min(test('hardened').values()))}; cascade alone falls to {num(min(test('served').values()))}", NM + " for the attacked value", src(hs)],
        ["One payment split in 4, parts 30 minutes apart", f"HI-Small demo window, {num(split('split4_spread', 'laundering_payments'))} bad payments, exploratory", f"block recall {blocked('base')} to {blocked('split4_spread')}", NM, src(sd)],
        ["New generator", "AMLSim test, pre-registered", f"AP {num(get(am, 'served', 'pr_auc'))}, base rate {num(get(am, 'test', 'prevalence'))}", ci(get(am, "ci95_day_bootstrap", "served_pr_auc")), src(am)],
        ["Without the simulator's last days", "HI-Small test", f"AP {num(get(hs, 'test', 'hardened', 'pr_auc'))} to {num(get(se, tail, 'pr_auc', 'served'))}", ci(get(se, tail, "pr_auc_ci95_day_bootstrap", "served")), src(hs, se)],
        ["Payment format missing", "HI-Small demo window, cascade only", f"AP {num(true['pr_auc'])} to {num(nan['pr_auc'])} if left empty, {num(ach['pr_auc'])} if set to ACH, as the API did at that time; good payments flagged rise from {num(true['legit_flagged_verify_plus'])} to {num(ach['legit_flagged_verify_plus'])} with ACH", NM, src(sl)],
        ["Short account history", "HI-Small demo window, cascade only", f"AP {num(hist['pr_auc'])} after 10,000 payments, {num(get(sl, 'I_history_depth', 'history_100000_payments', 'pr_auc'))} after 100,000", ci(hist["ci95"]) + " (first value, payments resampled)", src(sl)],
        ["Mule rule tuned on HI-Small, used on LI-Small", "test parts, one context rule", f"catches {num(mule['HI']['laundering_caught'])} of {num(mule['HI']['laundering'])}, then {num(mule['LI']['laundering_caught'])} of {num(mule['LI']['laundering'])}", NM, src(RE + "full_eval_HI.json", RE + "full_eval_LI.json")],
        ["Does the drift monitor see the new generator?", "AMLSim", f"expected {get(dr, 'expected')}, got {get(dr, 'result')}", "does not apply", src(dr)],
        ["Laundering pattern removed from training, worst pattern", "HI-Small test, research XGBoost", f"recall at the top 0.2% is {pct(min(v[flat]['recall_at_top_0_2pct'] for v in unseen.values()))}", NM, src(lay)],
        [f"Biased applicant mix, worst set ({worst})", "BAF, months 6 to 7, onboarding gate", f"ROC-AUC {num(get(baf, 'base_test_months_6_7', 'roc_auc'))} to {num(var[worst])}", NM, src(baf)],
        ["Scam messages from another author, Hinglish", f"external set, {num(get(me, 'hinglish_subset', 'scam'))} scams", f"recall at caution or above {pct(get(me, 'hinglish_subset', 'caution_or_above', 'recall'))}", NM, src(me)],
        *[[s, NM, NM, NM, "none"] for s in ("Missing input fields other than the format", "Noisy or wrong input data", "Late or wrong labels", "Attack by someone who can query the score")]]
    if any(v["outcome"] != "fail" for v in get(fix, "arms").values()):
        raise Missing(f"{fix}: a fix passed, rewrite the open weaknesses")
    arms = [[{"T": "72 hour counts", "T-pair": "72 hour pair sum", "N": "new payee inputs", "T2": "72 hour receipts"}[a], v["target"].replace("_", " "), num(v["R1"]["delta"]), ci(v["R1"]["delta_ci95"]), f"{'control' if v['R1']['delta_vs'] == 'C' else 'served'}", v["outcome"]] for a, v in get(fix, "arms").items()]
    drops = [[d, num(v["current_pr"]), num(v["candidate_pr"]), num(v["current_roc"]), num(v["candidate_roc"])] for d, v in get(ph, "validation").items()
             if "current_pr" in v and (v["candidate_pr"] < v["current_pr"] or v["candidate_roc"] < v["current_roc"])]
    return f"""## 2. Robustness (R-01)

**Open weaknesses: {" and ".join(weak)}, and on the demo window a 6 hour delay, a change to
Cheque, and a split to new payees.** No tested fix passed its rule, so nothing was changed for them.

### Worst known attack results

The served kind of score (format-free score with the pair sum) on the HI-Small demo window: {num(split("base", "laundering_payments"))} bad payments, exploratory, any part
caught. These are the worst known attack results. They measure the block band. The verify band still catches more. Confidence intervals are {NM}. Source: {src(su)}.

{table(["Attack", "Block recall", "Verify recall"], hard)}

### Pre-registered attacks on the served score

Split: {get(ev, "split")}. An attack is a weakness when AP falls by more than {num(get(ev, "margin"))}. The column "same workload" keeps the number of
block alerts at the clean {num(get(ev, "clean_block_alerts"))}. Confidence intervals for these drops are {NM}. Source: {src(ev)}.

{table(["Attack", "AP", "AP drop", "Block recall", "Block alerts", "Block recall, same workload", "Status"], rows)}

### Other shifts

Each row has its own split and measure, so rows cannot be compared.

{table(["Shift", "Split", "Effect", "95% interval (whole days resampled)", "Source"], shifts)}

### Fixes that were tried

Every fix adds a longer memory or a sign of a new payee. "72 hour counts" (T) and "72 hour receipts" (T2) add inputs. "72 hour pair sum" (T-pair)
only makes the pair window longer. "New payee inputs" (N) add two inputs. What the attacks change in the inputs: {src(gap)}.
Change in recall at a fixed number of alerts, on the attack each fix was made for ({get(fix, "split")}). Source: {src(fix)}.

{table(["Fix", "Attack", "Change in recall", "95% interval", "Compared with", "Outcome"], arms)}

### Regressions that came with the served model

The served format-free model replaced an earlier one because its mean result was better. On these datasets the validation result became worse.
The adoption rule had no limit per dataset. Source: {src(ph)}.

{table(["Dataset", "AP before", "AP now", "ROC-AUC before", "ROC-AUC now"], drops)}
"""


# ---------------------------------------------------------------- R-02

def layers():
    hv, l3, half, full, sd, co, fo, sq = RO + "hardened_eval_served.json", RO + "l3_eval.json", RE + "l2_halves_check.json", RE + "full_eval_HI.json", RO + "structuring_defence.json", RE + "coordination_eval.json", RE + "fusion_oof.json", RE + "sequence_blend_check.json"
    v = get(half, "HI", "validation")
    no_sum, with_sum = get(hv, "validation", "hardened"), get(RO + "evasion_validation.json", "attacks", "clean")
    if (no_sum["rows"], no_sum["positives"]) != (with_sum["rows"], with_sum["laundering_payments"]):
        raise Missing("the pair sum files no longer score the same validation part")
    worst = lambda arm: num(min(get(hv, "validation_attack", arm).values()))
    level = lambda k: get(full, "levels", k, "verify_or_more")
    shipped = "window 7 d, flag level 2, k 3"
    c0, c1 = (get(co, "fusion", "HI", k, "val") for k in ("without_rule", shipped))
    r0, r1 = (get(fo, "variants", k) for k in ("B rules + negation (default ctx-1.1)", "D + out-of-fold intent model"))
    sb = lambda agg: get(sd, "scales", SERVED_SUM, "variants", "split4", agg, "block")
    val = "HI-Small validation"
    ab, mm = RE + "context_ablation.json", RE + "message_model_eval.json"
    good = lambda k: get(ab, "variants", k, "probes", "legit_escalated")
    alone = get(mm, "served_decision", "india", "caution_or_high")
    rows = [
        ["L1 gate (XGBoost)", "HI-Small test, cascade only", f"with: AP {num(get(full, 'live_model_pr_auc'))}; without: AP {num(get(full, 'l2_average_pr_auc_all_rows'))}", f"L2 is skipped for {pct(1 - get(full, 'l1_pass_rate'))} of payments; keeps {pct(get(full, 'l1_laundering_kept'))} of laundering", "trees; the reason shown comes from L2", f"no accuracy gain; it saves the L2 work, but the time with and without it is {NM}", src(full)],
        ["L2 second half (LightGBM)", val + ", cascade only", f"with: AP {num(v['average_served'])}; XGBoost alone: AP {num(v['xgboost_alone'])}. On test: {num(get(half, 'HI', 'test', 'average_served'))} against {num(get(half, 'HI', 'test', 'xgboost_alone'))}", NM, "weak: this half is not explained", "keep: small gain on validation", src(half)],
        ["Format-free second opinion (XGBoost)", val + ", without the pair sum", f"with: AP {num(get(hv, 'validation', 'hardened', 'pr_auc'))}; without: AP {num(get(hv, 'validation', 'served', 'pr_auc'))}. Under the worst format attack: {worst('hardened')} against {worst('served')}", NM, "good: input contributions (TreeSHAP)", "keep: it reduces the AP loss under a format change. Block recall on the demo window stays very low (section 2)", src(hv)],
        ["24 hour payer to payee sum", f"{val} for clean AP; demo window, exploratory, for the split", f"clean AP with: {num(with_sum['pr_auc'])}; without: {num(no_sum['pr_auc'])}. Split in 4, block recall with: {pct(sb('pair_aggregated')['laundering_recall_any_part'])}; without: {pct(sb('per_payment')['laundering_recall_any_part'])}", NM, "good: names the pair and the sum", f"it costs {num(no_sum['pr_auc'] - with_sum['pr_auc'])} of clean AP on validation. The gain on split payments is shown only on the demo window, which was also used to choose it", src(sd, hv, RO + "evasion_validation.json")],
        ["Context rules (payment and graph checks)", "HI-Small test, on top of the cascade only", f"verify or more, recall with: {pct(level('combined_final')['recall'])}; without: {pct(level('payment_model')['recall'])}. They add {num(get(full, 'raised_by_context', 'flagged'))} alerts and {num(get(full, 'raised_by_context', 'laundering_caught'))} caught payment", NM, "very good: plain rules", "no gain on payment data; their purpose is scams with messages, which this data does not have", src(full)],
        ["Message model", f"made-up messages, out of fold; rules ctx-1.1, the code has {rules_now()}", f"scams at verify or more with: {pct(r1['scam_verify_or_more'])}; without: {pct(r0['scam_verify_or_more'])}. Good messages: {pct(r1['legit_verify_or_more'])} against {pct(r0['legit_verify_or_more'])}. On our own probes, good cases escalated: {good('D + negation + model')} against {good('B + negation')}. Model alone, cross-validation: recall {pct(alone['recall'])}, precision {pct(alone['precision'])}", NM, "medium: word weights", "keep: large gain, but on made-up text, and it raises more false alarms", src(fo, ab, mm)],
        ["Flagged sender network rule", val, f"with: recall {pct(c1['recall'])}, {num(c1['flagged'])} alerts; without: recall {pct(c0['recall'])}, {num(c0['flagged'])} alerts", NM, "very good: one count", "off by default: more alerts, no gain. " + old_model_note(), src(co)]]
    tried = []
    for name, f, part, old, new in (("Third L2 model", "l3_eval.json", "validation", "current", "mean3"), ("Stacked models with L3", "l3_stack_eval.json", "validation_second_half", "current", "stack_with_l3"),
                                    ("MIDAS burst score", "midas_eval.json", "validation_second_half", "mean3_ctrl", "mean3_midas"), ("Fan-out inputs", "fanout_eval.json", "validation_second_half", "mean3_ctrl", "mean3_fanout"),
                                    ("New burst, collection and structuring inputs", "new_features_eval.json", "validation_second_half", "mean3_ctrl", "mean3_new")):
        if get(RO + f, "decision", "adopt"):
            raise Missing(f"{f}: adopted, so it is not a rejected layer")
        cells = [" / ".join(num(get(RO + f, part, arm, k)) for k in ("pr_auc", "attack_worst")) for arm in (old, new)]
        tried.append([name, *cells, "not adopted: a check of its rule failed", src(RO + f)])
    ac, am = RO + "account_aggregation.json", RO + "aml_hardening.json"
    if get(ac, "decision", "adopt") or get(am, "decision", "adopt"):
        raise Missing("a rejected layer was adopted")
    tried.append(["Sum over all payments of a payer", *(f"{num(get(ac, 'validation_pr_auc', k))} / {NM}{t}" for k, t in (("pair_served", " (from an earlier run)"), ("payer", ""))), "not adopted: far more false alerts", src(ac)])
    tried.append(["Second opinion trained on laundering data only", *(f"{num(get(am, 'validation', 'hismall', k, 'pr_auc'))} / {a}" for k, a in (("served", num(min(get(RO + "pooled_hardening.json", "validation", "hismall_attack", "candidate").values()))), ("candidate", num(get(am, "decision", "candidate_worst_attack_pr_auc"))))), "not adopted: a check of its rule failed", src(am, RO + "pooled_hardening.json")])
    for name, b in get(sq, "blends").items():
        tried.append([name.replace("served L2 + ", "Sequence model, "), f"{num(get(sq, 'served_l2', 'validation'))} / {NM}", f"{num(b['validation'])} / {NM}", "passed" if b["passes_rule"] else "not adopted: no gain", src(sq)])
    e2e, lay, mo = RE + "e2e_bench.json", RE + "layered_engine.json", RE + "motif_reasons.json"
    one = get(e2e, "results", "memory", "POST /api/v2/payment", 0)
    lat = [[k, *map(num, p)] for k, p in get(lay, "latency_ms_single_row").items()]
    return f"""## 3. Layers with and without (R-02)

The splits differ per row. Only rows on validation can support a decision. Cost per layer in the Rust server is {NM}.

{table(["Layer", "Split", "Result", "Cost", "Can a person understand it?", "What the evidence says", "Source"], rows)}

### Cost

* Whole request in the Rust server, one client: median {num(one["latency_ms"]["p50"])} ms, 99th percentile {num(one["latency_ms"]["p99"])} ms ({num(one["requests"])} requests, all parts on one machine). Source: {src(e2e)}.
* The pattern reasons (fan-in, fan-out and others) take {num(get(mo, "motif_pass_mean_us"))} microseconds on average per flagged payment and never change the score. Source: {src(mo)}.
* The next table is a Python measurement of research models of the same kinds, not of the served files. Source: {src(lay)}.

{table(["Model kind", "Median ms per payment", "99th percentile ms"], lat)}

### Layers that were tried and not added

AP on clean data and AP under the worst format attack, on HI-Small validation (the second half for all but the third L2 model, the payer sum, the second opinion and the sequence models).
The first group of rows used the served score of its time. "Without" is the same model without the new part; for the stack, the third model, the payer sum and the second opinion it is the served score.
Sequence models used alone scored below XGBoost on test: {src(RE + "model_comparison_sequence.json")}. Unsupervised detectors add few catches: {src(RE + "postanalysis.json")}.

{table(["Layer", "Without: AP / attacked AP", "With: AP / attacked AP", "Decision", "Source"], tried)}
"""


# ---------------------------------------------------------------- R-04

def products():
    reg, sa, pc, pr, ch, co, ba, ty, sc = RO + "payment_baseline.json", RO + "sanctions_eval_v2.json", RO + "payee_check_eval_v2.json", RO + "pramaan_eval.json", RE + "challenge_results.json", RE + "coordination_eval.json", RE + "balabit_eval.json", RO + "keyrecs_eval.json", RE + "scenario_suite.json"
    if not get(sa, "adopted") or get(pc, "adopted"):
        raise Missing("the served sanctions or payee check version changed: rewrite section 4")
    data = lambda *ks: "; ".join(f"{get(reg, 'other_datasets', k, 'source')} (labels: {get(reg, 'other_datasets', k, 'labels')})" for k in ks)
    s, p = get(sa, "v2", "fresh_test"), get(pc, "fresh_test", "v1")
    typo = get(sa, "v2", "fresh_test_recall_by_variant")
    low = min(typo, key=typo.get)
    pram, st = get(pr, "without_behaviour", "pramaan"), get(pr, "without_behaviour", "pramaan", "stopped_by_scenario")
    weak = min(st, key=st.get)
    c = get(co, "fusion", "HI", "window 7 d, flag level 2, k 3")
    if not get(ty, "not_worse") or not get("service/models/typing_verifier.json", "trained_on").startswith("KeyRecs"):
        raise Missing("the served typing model changed: rewrite its block in section 4")
    cs, kr = get(ch, "summary"), ("keyrecs_people", get(ty, "chosen"))
    back, three = (get(ty, *kr, "with_holds", f"{n}_sample_session_2") for n in (1, 3))
    pairs, cmu, phone = get(ty, *kr, "pairs_only", "1_sample_session_2"), get(ty, "cmu_people", "chosen", "with_holds", "1_sample_session_5_to_8"), RO + "hmog_eval.json"
    few = get(ty, "enrolled_with_3_samples", "keyrecs_people", get(ty, "chosen"), "with_holds", "1_sample_session_2")
    few_cmu = get(ty, "enrolled_with_3_samples", "cmu_people", "chosen", "with_holds", "1_sample_session_5_to_8")
    women, men = (get(ty, "false_alarms_by_group", get(ty, "chosen"), g, "false_alarm_rate") for g in ("gender_female", "gender_male"))
    rules, ho = rules_now(), RE + "holdout_eval.json"
    fresh = get(ho, "A_message_holdout", "by_setting", "worst")
    blocks = [
        ("Sanctions screening", "yes, made-up names", data("name_matching_cases") + ". The list is the bundled `service/models/sanctions_sdn.csv`, not a live feed", f"{src(sa)}, v2, {get(sa, 'date')}, fresh test",
         f"recall {pct(s['recall'])}, precision {pct(s['precision'])}, {num(s['positives'])} true pairs and {num(s['negatives'])} false pairs",
         f"misses {num(s['fn'])} names; weakest variant is {low} ({pct(typo[low])}). Real names, other alphabets and an up to date list: {NM}", "Shows a possible match to an analyst. It does not clear or refuse a customer"),
        ("Payee check", "yes, made-up names", data("name_matching_cases"), f"{src(pc)}, v1 is served because v2 failed its rule, {get(pc, 'date')}, fresh test",
         f"same person gets match or close match {pct(p['same_match_or_close'])}; precision of match {pct(p['match_precision'])}",
         f"{num(p['different_labelled_match'])} different people were called a match; {pct(p['different_close_match_share'])} of different people get close match. Real bank names: {NM}", "Warns the payer before a payment. The payer decides"),
        ("Account-takeover check", "yes, simulated logins", data("pramaan_sessions"), f"{src(pr)}, model `{get('service/models/auth_config.json', 'version')}`, the case without behaviour data",
         f"stops {pct(pram['attack_requests_stopped'])} of attack requests, challenges {pct(pram['genuine_challenged'])} of good requests",
         f"weakest attack is {weak} ({pct(st[weak])}); good requests refused {pct(pram['genuine_refused'])}. The simulator belongs to the same project as the model. Real logins: {NM}", "Allows a login, asks for a stronger step or refuses it. It does not decide on a payment"),
        ("Challenge (message and context rules)", "yes, cases written by us", data("challenge_probes"), f"{src(ch)}, rules {cs['ruleset']}; the code now has {rules}",
         f"scams escalated {cs['scams_escalated']}, good cases wrongly escalated {cs['legitimate_wrongly_escalated']}. On {num(get(ho, 'A_message_holdout', 'messages'))} new made-up messages ({src(ho)}, rules {get(ho, 'ruleset')}, no message model) with the worst payment setting: {pct(fresh['scam_escalated'])} of scams escalated, {pct(fresh['scam_verify_or_more'])} at verify or more",
         "very few cases, and the rules were changed after reading them, so this is development data. " + ("The file is older than the served rules" if cs["ruleset"] != rules else ""), "Asks the payer a question and shows an analyst why"),
        ("Coordination (flagged sender rule)", "yes, IBM simulator", f"{get(reg, 'datasets', 'hismall', 'source')} (labels: {get(reg, 'datasets', 'hismall', 'labels')})", f"{src(co)}, 7 days, 3 flagged senders, HI-Small test",
         f"adds {num(c['added_flags_test'])} alerts and {num(c['added_laundering_test'])} caught payment",
         "almost all added alerts are false, so the rule is off by default. " + old_model_note() + ". Real mule networks: " + NM, "A hint for an analyst. Alone it can ask for verification, never hold"),
        ("Session: mouse", "no, real people", data("balabit_mouse"), f"{src(ba)}, public labelled sessions",
         f"median ROC-AUC {num(get(ba, 'summary', 'first_20_actions', 'median_user_auc'))} and equal error rate {pct(get(ba, 'summary', 'first_20_actions', 'median_user_eer'))} after 20 actions",
         f"only {len(get(ba, 'per_user'))} users, desktop only. Phone touch and bank sessions: {NM}", "A supporting signal. It never blocks alone"),
        ("Session: typing", "no, real people", data("keyrecs"), f"{src(ty)}, {get(ty, 'chosen')}, {get(ty, 'people')} people, each scored by a model that was not trained on them",
         f"enrolled with {get(ty, 'enrol_samples')} samples of {get(ty, 'sample_keystrokes')} keystrokes, then a second session soon after: ROC-AUC {num(back['roc_auc'])} from one sample with key hold times, finds {pct(back['impostors_caught'])} of other typists at {pct(back['false_alarm_rate'])} false alarms; {num(three['roc_auc'])} from three samples. After 3 enrolment samples, where a profile becomes ready, it finds {pct(few['impostors_caught'])}. Without hold times: ROC-AUC {num(pairs['roc_auc'])} from one, on the {pct(pairs['can_be_scored'])} of samples that can be scored. On the CMU password, typed by other people on other days: {num(cmu['roc_auc'])}, {pct(cmu['impostors_caught'])} found at {pct(cmu['false_alarm_rate'])} false alarms, {pct(few_cmu['false_alarm_rate'])} after 3 enrolment samples",
         f"the threshold was set on the same {get(ty, 'people')} people for about 5% false alarms. Women get more false alarms than men: {pct(women)} against {pct(men)}. Not tested on phones; the model served before was much weaker there ({src(phone)}). Typing in a bank app: {NM}", "A supporting signal. It never holds a payment alone"),
        ("Session: whole flow", "yes, cases written by us", data("challenge_probes"), src(sc),
         f"scam payments stopped {get(sc, 'summary', 'scam_payments_stopped')}, false alarms {get(sc, 'summary', 'genuine_false_alarms')}", "shows that the parts work together. It is not a detection rate", "A test of the mechanics only")]
    body = "\n\n".join(f"### {n}\n\n* Simulated data: {sim}.\n* Data: {d}.\n* Evaluation: {e}.\n* Result: {r}.\n* Known errors: {k.rstrip().rstrip('.')}.\n* Intended use: {u}." for n, sim, d, e, r, k, u in blocks)
    return f"""## 4. Product layers (R-04)

Data source and label type come from the registry {src(reg)}. None of these layers was tested on data from a bank.
None of them approves, blocks or releases a payment, or closes a case. A HIGH result of the context rules gives "Hold for analyst": the payment waits, and a person decides.

{body}
"""


def build():
    return f"""# Model evidence

Generated by `research/build_evidence.py` from committed result files; do not edit by hand. The build runs no model.
"{NM.capitalize()}" means that no committed file holds the value. Test and validation results are named in each table; do not mix them.
See also the [model card](MODEL_CARD.md) and the [roadmap](PRE_DOMAIN_ROADMAP.md).

{transfer()}
{robustness()}
{layers()}
{products()}"""


def main():
    try:
        text = build()
    except Missing as e:
        sys.exit(f"build_evidence: {e}")
    if sys.argv[1:] == ["--check"]:
        if not DOC.exists() or DOC.read_text(encoding="utf-8") != text:
            sys.exit("docs/MODEL_EVIDENCE.md is stale: run python3 -I research/build_evidence.py")
    elif sys.argv[1:]:
        sys.exit(__doc__)
    else:
        DOC.write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
