"""Account-takeover model trained without HMOG: our own simulated customers and attacks, and a comparison with the served model.

    (after cargo build --release -p rusetect --example takeover_replay; set RUSETECT_BIN to the folder of the built examples if it is not target/release/examples)
    python3 -I research/takeover_train.py <work folder> [--rba <rba-dataset.zip>]     # writes <work folder>/model; copy its two files to service/models

Why. The auth_xgb.json served until 31 December 2026 came from PRAMAAN's authors, who trained it on their simulator and on HMOG, whose terms allow
non-commercial research only. RuseTect is to be sold. We found no public login data with takeover labels that suits training: RBA (CC BY 4.0) has 141
takeovers, no payments, and asks not to be used in productive systems. So this uses no outside data at all: every number below is our assumption.

DESIGN (written before the first model was trained; later changes are recorded at the end).
Simulation. A bank app in India. Customers have a home city, one or two phones, usual hours, usual amounts and payees; they travel, change
phones (often with the SIM), use VPNs, share mobile-network IP addresses, pay new payees and sometimes take calls while paying. Five attacks, named as
in research/pramaan/compare.py: ato_new_device, sim_swap, bot, remote_access, coerced. Attackers often hide a signal: a home
connection, the right city, a small first payment. The deviations the caller may send: typing_dev separates owner and stranger as well as our typing
check does on a second session (ROC-AUC 0.92, research/out/keyrecs_eval.json); bio_dev, for a touch model that we do not ship, is assumed weaker (0.85).
Each is present in a part of the requests only. A coerced customer types with their own hands.
Inputs. The 27 of crates/rusetect/src/account_takeover.rs, computed by that code (examples/takeover_replay.rs).
Model. XGBoost, depth 4, every input may only raise the risk, trained on one population, stopped early on a second.
Tests, neither used to train or choose:
  same      a third population from the same settings
  harder    other settings: attackers hide twice as often, customers travel, change phones and use VPNs more, deviations are less often sent
  each also on a population of its own that sends no typing or touch deviation
  rba       real login statistics (Wiefling et al.), logins only: all logins of the takeover victims and of 1% of the other users. Test only
Reported only: the older identity rule (new device or fresh SIM) on the same requests.
Both models then run inside the full check with the challenge pass rates of compare.py, on the same requests and the same luck.
The simulated tests favour the new model, because it learned from the same simulator, where attacks are easy to tell apart; RBA favours neither.
Every request counts, so the follow-ups of an attacker who was already stopped once count too.
NOT WORSE means all of:
  T1  in all four simulated tests: share of attack requests stopped at most 0.01 below the served model, and share of genuine requests challenged at most
      0.005 above it
  T2  on RBA: ROC-AUC at most 0.01 below the served model
Result: research/out/takeover_train.json
"""
import json, os, subprocess, sys, zipfile, zlib
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.metrics import average_precision_score, roc_auc_score

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(os.environ.get("RUSETECT_BIN", os.path.join(ROOT, "target", "release", "examples")), "takeover_replay")
SERVED = "5bb0986"  # the last commit with the model this one replaces
DAY, START = 86400.0, 1_788_000_000.0
CITIES = {"Mumbai": (19.08, 72.88), "Delhi": (28.61, 77.21), "Bengaluru": (12.97, 77.59), "Hyderabad": (17.39, 78.49), "Chennai": (13.08, 80.27), "Kolkata": (22.57, 88.36),
          "Pune": (18.52, 73.86), "Jaipur": (26.91, 75.79), "Lucknow": (26.85, 80.95), "Patna": (25.59, 85.14), "Indore": (22.72, 75.86), "Kochi": (9.93, 76.27),
          "Surat": (21.17, 72.83), "Guwahati": (26.14, 91.74), "Bhopal": (23.26, 77.41), "Nagpur": (21.15, 79.09)}
EFFICACY = {"sms_otp": {"ato_new_device": 0.50, "sim_swap": 0.00, "bot": 0.90, "remote_access": 0.20, "coerced": 0.05},
            "passkey": {"ato_new_device": 0.95, "sim_swap": 0.95, "bot": 0.99, "remote_access": 0.40, "coerced": 0.10},
            "bank_callback": {"ato_new_device": 0.90, "sim_swap": 0.30, "bot": 0.99, "remote_access": 0.85, "coerced": 0.60},
            "cool_off": {"ato_new_device": 0.60, "sim_swap": 0.50, "bot": 0.90, "remote_access": 0.60, "coerced": 0.50}}  # as in compare.py
GENUINE_PASS = {"sms_otp": 0.97, "passkey": 0.98, "bank_callback": 0.90, "cool_off": 0.85}
BASE = {"users": 4000, "days": 60, "hide": 0.25, "travel": 0.06, "new_phone": 0.10, "vpn": 0.03, "typing": 0.5, "touch": 0.4, "attacks": 0.12}
HARDER = BASE | {"hide": 0.5, "travel": 0.12, "new_phone": 0.2, "vpn": 0.08, "typing": 0.3, "touch": 0.2}
TYPING_GAP, TOUCH_GAP = 1.99, 1.47  # distance of owner and stranger in standard deviations: ROC-AUC 0.92 and 0.85


def simulate(cfg, seed, deviations=True):
    """Requests in time order, each with its label, whether it completes in training, and the luck of every challenge."""
    r = np.random.default_rng(seed)
    names, events = list(CITIES), []
    P = lambda p: r.random() < p
    home_ip = lambda: f"{r.choice([49, 59, 103, 106, 117, 122, 157, 182])}.{r.integers(1, 255)}.{r.integers(1, 255)}.{r.integers(1, 255)}"
    cgnat = {c: [home_ip() for _ in range(40)] for c in names}  # mobile networks: many customers behind one address
    hosting = lambda: str(r.choice(["34.80", "139.59", "159.89", "104.131"])) + f".{r.integers(1, 255)}.{r.integers(1, 255)}"
    anonymiser = lambda: f"185.220.{r.integers(100, 104)}.{r.integers(1, 255)}"
    mules = [f"mule-{i}" for i in range(max(20, cfg["users"] // 40))]
    crew_phones = [f"crew-{seed}-{i}" for i in range(max(10, cfg["users"] // 60))]

    def deviation(stranger, gap, share):
        return round(float(r.normal(gap / 4 if stranger else -gap / 4, 0.5)), 3) if deviations and P(share) else None

    def add(t, who, scenario, city, ip, phone, amount, payee, risk, seconds, touches, stranger, device=(), **behaviour):
        lat, lon = CITIES[city]
        b = {"time_to_submit_s": round(float(seconds), 1), "input_events": int(touches), **behaviour}
        for k, v in (("typing_dev", deviation(stranger, TYPING_GAP, cfg["typing"])), ("bio_dev", deviation(stranger, TOUCH_GAP, cfg["touch"]))):
            if v is not None:
                b[k] = v
        req = {"user_id": who, "ts": round(float(t), 1), "device": {"device_id": phone, **dict(device)},
               "network": {"ip": ip, "city": city, "lat": round(lat + r.normal(0, 0.05), 3), "lon": round(lon + r.normal(0, 0.05), 3)}, "behaviour": b}
        if amount:
            req["transaction"] = {"amount": round(float(amount), 2), "payee_id": payee} | ({"payee_risk": round(float(risk), 3)} if P(0.6) else {})
        u = r.random()
        passes = {c: bool(u >= EFFICACY[c][scenario]) if scenario else bool(u < GENUINE_PASS[c]) for c in EFFICACY}
        events.append({"request": req, "attack": scenario is not None, "scenario": scenario or "", "completes": bool(P(0.3) if scenario else P(0.995)), "passes": passes})

    for i in range(cfg["users"]):
        who, home = f"u{seed}-{i}", str(r.choice(names))
        ip, mu, sd = home_ip(), r.normal(6.3, 0.9), r.uniform(0.5, 1.2)
        hours = np.exp(-0.5 * (np.minimum(np.abs(np.arange(24) - (h := r.uniform(8, 22))), 24 - np.abs(np.arange(24) - h)) / r.uniform(2, 5)) ** 2) + 0.01
        payees, phones = [f"p{r.integers(cfg['users'] * 3)}" for _ in range(r.integers(3, 25))], [f"ph{seed}-{i}-0"]
        if P(0.15):
            phones.append(f"ph{seed}-{i}-1")
        change = START + r.uniform(5, cfg["days"]) * DAY if P(cfg["new_phone"]) else None
        sim_at = change if change and P(0.35) else START + r.uniform(0, cfg["days"]) * DAY if P(0.03) else None
        trip = (START + r.uniform(3, cfg["days"]) * DAY, str(r.choice(names)), r.uniform(1, 8)) if P(cfg["travel"]) else None
        rooted, vpn_user = P(0.02), P(cfg["vpn"])
        n = 5 + r.poisson(r.gamma(2.0, 9.0))
        days = np.sort(r.uniform(0, cfg["days"], n)).astype(int)
        times = np.sort(START - 19800 + days * DAY + r.choice(24, n, p=hours / hours.sum()) * 3600 + r.uniform(0, 3600, n))
        used = [t for t in times]

        def sim_hours(t):
            return {"sim_change_hours": round((t - sim_at) / 3600, 1)} if sim_at and 0 <= t - sim_at < 30 * DAY else {}

        def where(t):
            return trip[1] if trip and trip[0] <= t < trip[0] + trip[2] * DAY else home

        def address(city, t):
            return (anonymiser() if P(0.5) else hosting()) if vpn_user and P(0.4) else ip if city == home and P(0.55) else str(r.choice(cgnat[city]))

        for t in times:
            if change and t >= change and len(phones) < 4 and f"ph{seed}-{i}-new" not in phones:
                phones = [f"ph{seed}-{i}-new"] + phones[1:]
            city, pay = where(t), P(0.65)
            known = P(0.88)
            payee = str(r.choice(payees)) if known else f"p{r.integers(cfg['users'] * 3)}"
            if not known and P(0.5):
                payees.append(payee)
            amount = np.exp(r.normal(mu, sd)) * (r.uniform(3, 20) if P(0.02) else 1) if pay else 0
            dev = {"platform": "android", **sim_hours(t)} | ({"is_rooted": True} if rooted else {}) | ({"remote_access_app": True} if P(0.004) else {}) | ({"screen_share_active": True} if P(0.004) else {})
            add(t, who, None, city, address(city, t), phones[0] if P(0.85) else phones[-1], amount, payee, r.beta(1, 14), r.lognormal(2.7, 0.7), 3 + r.poisson(22) if P(0.97) else r.integers(0, 5), False, dev,
                **({"unknown_call_active": True} if P(0.015) else {}))

        if not P(cfg["attacks"]):
            continue
        # one attack on this customer, after some history
        t = float(r.choice(used[3:])) + r.uniform(0.2, 30) * 3600
        kind = str(r.choice(["ato_new_device", "sim_swap", "bot", "remote_access", "coerced"], p=[0.3, 0.15, 0.2, 0.15, 0.2]))
        hides = lambda: P(cfg["hide"])
        mule, big = str(r.choice(mules)), lambda: np.exp(mu + sd * r.uniform(0.2, 3.5))
        risk = lambda: r.beta(3, 3) if P(0.6) else r.beta(1, 8)
        if kind in ("ato_new_device", "sim_swap"):
            city = home if hides() else str(r.choice(names))
            net = home_ip() if hides() else [home_ip, hosting, anonymiser, lambda: str(r.choice(cgnat[city]))][r.choice(4, p=[0.35, 0.2, 0.15, 0.3])]()
            phone = str(r.choice(crew_phones)) if P(0.6) else f"x{seed}-{i}"
            dev = {"platform": "android"} | ({"sim_change_hours": round(float(r.exponential(14)) + 0.3, 1)} if kind == "sim_swap" else sim_hours(t)) | ({"is_rooted": True} if P(0.15) else {}) | ({"is_emulator": True} if P(0.1) else {})
            for j in range(1 + r.integers(1, 5)):
                pay = j > 0 or P(0.3)
                add(t, who, kind, city, net, phone, (big() if not (hides() and j < 2) else np.exp(r.normal(mu, sd))) if pay else 0, mule, risk(), r.lognormal(2.2, 0.7), 2 + r.poisson(14), True, dev)
                t += r.exponential(420) + 20
        elif kind == "bot":
            net = home_ip() if hides() else hosting() if P(0.65) else anonymiser()
            dev = {"platform": "android"} | ({"is_emulator": True} if not hides() else {}) | ({"is_rooted": True} if P(0.3) else {})
            phone, city, t0 = f"bot{seed}-{r.integers(max(2, cfg['users'] // 150))}", str(r.choice(names)), t - (t % (2 * 3600))
            for j in range(r.integers(1, 5)):
                pay = P(0.4)
                add(t0 + r.uniform(0, 2400), who, kind, city, net if hides() else f"34.80.{seed % 200}.{int(t0 // 7200) % 250}", phone, big() if pay else 0, mule, risk(), r.uniform(0.2, 3.5), r.integers(0, 5), True, dev)
        else:
            city, share = where(t), kind == "remote_access"
            for j in range(r.integers(1, 4)):
                dev = {"platform": "android", **sim_hours(t)} | ({"remote_access_app": True} if share and not hides() else {}) | ({"screen_share_active": True} if P(0.75 if share else 0.35) else {})
                add(t, who, kind, city, address(city, t), phones[0], big(), mule if P(0.8) else f"p{r.integers(cfg['users'] * 3)}", risk(), r.lognormal(3.1, 0.8), 2 + r.poisson(9 if share else 18), share and P(0.6), dev,
                    **({"unknown_call_active": True} if P(0.55 if share else 0.75) and not (hides() and P(0.5)) else {}))
                t += r.exponential(900) + 60
    events.sort(key=lambda e: e["request"]["ts"])
    return events


def replay(mode, events, folder, name, models, core=0):
    src, dst = os.path.join(folder, f"{name}.jsonl"), os.path.join(folder, f"{name}.{mode}{core}.csv")
    if events is not None:
        with open(src, "w") as f:
            f.writelines(json.dumps(e, separators=(",", ":")) + "\n" for e in events)
    # one core each: with more, the model code starts threads for every single request, which is many times slower
    subprocess.run([BIN, mode, src, dst, models], check=True, preexec_fn=lambda: os.sched_setaffinity(0, {core % os.cpu_count()}))
    return pd.read_csv(dst, keep_default_na=True, dtype={"scenario": str, "challenge": str})


def summary(d):
    a, y = d[d.attack == 1], d.attack.to_numpy()
    g = d[d.attack == 0]
    return {"roc_auc": round(float(roc_auc_score(y, d.risk)), 4), "pr_auc": round(float(average_precision_score(y, d.risk)), 4),
            "attack_requests_stopped": round(float(a.stopped.mean()), 4), "genuine_challenged": round(float((g.decision != "allow").mean()), 4),
            "genuine_refused": round(float(g.stopped.mean()), 4), "stopped_by_scenario": {k: round(float(v), 3) for k, v in a.groupby("scenario").stopped.mean().items()}}


def identity_rule(d, events):
    """RuseTect's older identity rule on the same requests and luck, as in research/pramaan/compare.py; what is a new device comes from the new model's run."""
    fresh = np.array([e["request"]["device"].get("sim_change_hours", 1e9) <= 72 for e in events])
    new = (d.device_new == 1).to_numpy()
    kind = np.where(new & fresh, "bank_callback", np.where(new | fresh, "sms_otp", ""))
    stopped = np.array([bool(k) and not e["passes"][k] for k, e in zip(kind, events)])
    out = summary(d.assign(risk=0, decision=np.where(kind == "", "allow", "challenge"), stopped=stopped))
    return {k: v for k, v in out.items() if not k.endswith("_auc")}


def rba(path, folder):
    """All logins of takeover victims and of 1% of the other users, in time order, as requests without a payment."""
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.endswith(".csv"))
        cols = ["Login Timestamp", "User ID", "IP Address", "Country", "City", "Browser Name and Version", "OS Name and Version", "Device Type", "Login Successful", "Is Account Takeover"]

        def read(keep):
            with z.open(name) as f:
                return pd.concat([c[keep(c)] for c in pd.read_csv(f, usecols=cols, chunksize=1_000_000, dtype=str)])
        sample = read(lambda c: (c["Is Account Takeover"] == "True") | c["User ID"].map(lambda u: zlib.crc32(u.encode()) % 100 == 0))
        victims = set(sample["User ID"][sample["Is Account Takeover"] == "True"])
        rest = read(lambda c: c["User ID"].isin(victims))
    d = pd.concat([sample[~sample["User ID"].isin(victims)], rest])
    d["t"] = pd.to_datetime(d["Login Timestamp"], format="ISO8601").astype("datetime64[ns]").astype("int64") / 1e9
    d = d.sort_values("t", kind="stable")
    ev = []
    for r in d.itertuples(index=False):
        t, who, ip, country, city, browser, system, kind, ok, y = r.t, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8] == "True", r[9] == "True"
        req = {"user_id": who, "ts": t, "device": {"device_id": f"{system}|{str(browser).split(' ')[0]}|{kind}"}, "network": {"ip": ip, "city": f"{country}/{city}"}}
        ev.append({"request": req, "attack": y, "scenario": "takeover" if y else "", "completes": ok, "passes": {}})
    out = {"logins": len(ev), "takeovers": sum(e["attack"] for e in ev), "takeover_victims": len(victims)}
    f = replay("features", ev, folder, "rba", os.path.join(folder, "served"))
    return out, f


def main(folder, rba_path):
    os.makedirs(os.path.join(folder, "model"), exist_ok=True)
    old = os.path.join(folder, "served")
    os.makedirs(old, exist_ok=True)
    for n in ("auth_xgb.json", "auth_config.json"):
        open(os.path.join(old, n), "wb").write(subprocess.check_output(["git", "-C", ROOT, "show", f"{SERVED}:service/models/{n}"]))
    F = json.load(open(os.path.join(old, "auth_config.json")))
    names, old_prior = F["features"], F["fit_prior"]
    logit = lambda p: np.log(p / (1 - p))
    train, valid = (replay("features", simulate(BASE, s), folder, n, old) for s, n in ((1, "train"), (2, "valid")))
    y, prior = train.attack.to_numpy(), float(train.attack.mean())
    D = lambda d: xgb.DMatrix(d[names].to_numpy(np.float32), d.attack.to_numpy(), missing=np.nan)
    params = {"objective": "binary:logistic", "max_depth": 4, "eta": 0.05, "subsample": 0.8, "colsample_bytree": 0.6, "min_child_weight": 5, "tree_method": "hist",
              "monotone_constraints": "(" + ",".join("1" for _ in names) + ")", "eval_metric": "logloss", "seed": 0, "nthread": 2, "base_score": prior}
    b = xgb.train(params, D(train), 600, [(D(valid), "valid")], early_stopping_rounds=30, verbose_eval=False)
    b = b[: b.best_iteration + 1]
    new = os.path.join(folder, "model")
    b.save_model(os.path.join(new, "auth_xgb.json"))
    json.dump({"source": "RuseTect, research/takeover_train.py", "features": names, "fit_prior": prior, "real_prior": F["real_prior"], "version": "takeover-own-1",
               "trained_on": "our own simulation (research/takeover_train.py), no outside data"}, open(os.path.join(new, "auth_config.json"), "w"), indent=1)
    gain = b.get_score(importance_type="total_gain")
    R = {"trees": b.num_boosted_rounds(), "train": {"requests": len(train), "attack_requests": int(y.sum()), "attack_share": round(prior, 5)}, "real_prior": F["real_prior"],
         "served_model": F["version"], "served_trained_on": F["trained_on"], "top_inputs": [names[int(k[1:])] for k, _ in sorted(gain.items(), key=lambda kv: -kv[1])[:10]], "tests": {}}
    pool, jobs, streams = ThreadPoolExecutor(4), {}, {}
    for test, cfg, seed in (("same", BASE, 3), ("harder", HARDER, 4)):
        for kind in ("with_deviations", "without_deviations"):
            ev, n = simulate(cfg, seed, deviations=kind == "with_deviations"), f"{test}_{kind}"
            with open(os.path.join(folder, f"{n}.jsonl"), "w") as f:
                f.writelines(json.dumps(e, separators=(",", ":")) + "\n" for e in ev)
            R["tests"][n], streams[n] = {"requests": len(ev), "attack_requests": sum(e["attack"] for e in ev)}, ev
            for which, models in (("served", old), ("new", new)):
                jobs[n, which] = pool.submit(replay, "decide", None, folder, n, models, len(jobs))
    for (n, which), job in jobs.items():
        R["tests"][n][which] = summary(job.result())
        if which == "new":
            R["tests"][n]["identity_rule"] = identity_rule(job.result(), streams.pop(n))
    print(json.dumps(R["tests"], indent=1), flush=True)
    T = R["tests"].values()
    checks = {"T1": bool(all(t["new"]["attack_requests_stopped"] >= t["served"]["attack_requests_stopped"] - 0.01 and
                             t["new"]["genuine_challenged"] <= t["served"]["genuine_challenged"] + 0.005 for t in T))}
    if rba_path:
        out, f = rba(rba_path, folder)
        y, X = f.attack.to_numpy(), xgb.DMatrix(f[names].to_numpy(np.float32), missing=np.nan)
        served = xgb.Booster(); served.load_model(os.path.join(old, "auth_xgb.json"))
        a = {"new": b.predict(X), "served": served.predict(xgb.DMatrix(f[names].to_numpy(np.float32), missing=np.nan, feature_names=served.feature_names))}
        for k, s in a.items():
            out[k] = {"roc_auc": round(float(roc_auc_score(y, s)), 4), "takeovers_caught_at_1pct_false_alarms": round(float((s[y == 1] > np.quantile(s[y == 0], 0.99)).mean()), 4)}
        rng = np.random.default_rng(5)
        ip, ineg, diffs = np.where(y == 1)[0], np.where(y == 0)[0], []
        for _ in range(200):
            ix = np.r_[rng.choice(ip, len(ip)), rng.choice(ineg, 50_000)]
            diffs.append(roc_auc_score(y[ix], a["new"][ix]) - roc_auc_score(y[ix], a["served"][ix]))
        out["roc_auc_change_95"] = [round(float(v), 4) for v in np.percentile(diffs, [2.5, 97.5])]
        R["rba"] = out
        checks["T2"] = out["new"]["roc_auc"] >= out["served"]["roc_auc"] - 0.01
    R["note"] = "our own simulated customers and attacks with assumed challenge success; harder: attackers hide twice as often as in training"
    R["checks"], R["not_worse"] = checks, bool(all(checks.values()) and "T2" in checks)
    json.dump(R, open(os.path.join(ROOT, "research", "out", "takeover_train.json"), "w"), indent=1)
    print(json.dumps({k: v for k, v in R.items() if k != "tests"}, indent=1))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[sys.argv.index("--rba") + 1] if "--rba" in sys.argv else None)
