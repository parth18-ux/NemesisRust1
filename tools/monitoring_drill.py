"""Monitoring drill (roadmap ML-05, P-05, G-01, G-02): does tools/watch.py report real faults, and nothing else?

    VERCEL_GIT_COMMIT_SHA=$(git rev-parse HEAD) cargo build --release -p rusetect-server --bin rusetect-server
    python3 -B tools/monitoring_drill.py

Two release servers share one local Redis. The watcher runs as an operator runs it, once every INTERVAL seconds.
1. Normal: signed payments go to both servers; the watcher must print nothing.
2. Drift: server b alone gets payments whose amounts are 100 times too high (a sender that sends cents as whole units).
3. Redis is killed while no request comes in; server b is stopped; server b starts with one changed model file; the head
   of server a's audit chain is changed in Redis, so its next entries wait in memory.
After each fault the watcher must name it, on the right server, with the number of the right RUNBOOK section, and nothing else. After
the repair it must be silent again. The drill makes the repairs; the watcher only reads.

Payments are synthetic: amount, currency and format of a payment drawn from service/models/demo_stream.csv.gz, between
accounts and banks that were never seen before, all at one time of day. So the scores keep the same mix from the first
payment to the last, which the demo stream itself does not. The drift reference is measured on the first REFERENCE of
them (docs/PILOT_ONBOARDING.md section 9 asks a new user for the same). This tests the alarm, not the thresholds.
Output: results/monitoring_drill.json. Exit code 1 when a check fails.
"""

import bisect
from collections import Counter
from itertools import count, islice
import json
import os
from pathlib import Path
import platform
import random
import subprocess
import sys
import tempfile
import threading
import time

from model_rollback_rehearsal import activate, make_release, make_root
from pilot_rehearsal import ROOT, fixture, get, sender
from recovery_rehearsal import WEBHOOK, act, check, secrets_for_run
from standalone_restore import app, call, check_profile, free_port, redis, redis_version, require, rust_profile, store
import watch

OUT = Path(ROOT) / "results" / "monitoring_drill.json"
BINARY = Path(ROOT) / "target/release/rusetect-server"
INTERVAL = 1  # seconds between two runs of the watcher; an operator uses a minute
REFERENCE, NORMAL, WINDOW, SLICE = 8000, 16000, 4000, 400
HEADS = "restore:audit:heads"


def payments():
    """Webhook bodies without end, the same ones in every run."""
    with tempfile.NamedTemporaryFile() as f:
        fixture(-1, f.name)  # every row of the demo stream
        pool = [json.loads(line) for line in f.read().splitlines()]
    rng = random.Random(0)
    for i in count():
        yield {**rng.choice(pool), "event_id": f"drill-{i}", "timestamp": "2022-09-01 12:00",
               "from_bank": f"B{i}", "from_account": f"P{i}", "to_bank": f"C{i}", "to_account": f"Q{i}"}


def reference(rows):
    """A drift reference measured on scored payments, in the shape of research/drift_reference.py (score and bands only:
    with Redis the server watches nothing else)."""
    risk = sorted(r["risk"] for r in rows)
    edges = sorted({risk[(len(risk) * i - 1) // 10] for i in range(1, 10)} - {risk[0]})
    bins = Counter(bisect.bisect_right(edges, x) for x in risk)
    actions = Counter(r["action"] for r in rows)
    return {"split": f"monitoring drill: the first {len(rows)} payments", "features": {},
            "bands": {b: actions[b] / len(rows) for b in ("verify", "hold", "block")},
            "score": {"edges": edges, "shares": [bins[i] / len(risk) for i in range(len(edges) + 1)]}}


class Drill:
    def __init__(self, scratch, commit):
        self.d, self.commit, self.rows, self.faults = scratch, commit, [], {}
        self.people, self.keys = secrets_for_run()
        self.keys |= {"RUSETECT_DRIFT_WINDOW": str(WINDOW)}
        self.port, self.ports = free_port(), {"a": free_port(), "b": free_port()}
        self.base = {name: f"http://127.0.0.1:{port}" for name, port in self.ports.items()}
        self.up = {}
        (scratch / "store").mkdir()

    def start(self, name):
        """Redis, or server `name` from its own root."""
        if name == "redis":
            self.up[name] = store(self.port, self.d / "store", "yes")
        else:
            folder = self.d / name
            self.up[name] = app(str(BINARY), self.port, folder, {**self.keys, "RUSETECT_ROOT": str(folder / "root")}, self.ports[name])
        return self.up[name].__enter__()

    def stop(self, name):
        self.up.pop(name).__exit__(None, None, None)

    def short(self, text):
        """The addresses in `text` as "server a" and "server b"."""
        for name, base in self.base.items():
            text = text.replace(base, f"server {name}")
        return text

    def watch(self, *arguments, state="watch.json"):
        """One run of the watcher: (exit code, findings)."""
        r = subprocess.run([sys.executable, "-I", f"{ROOT}/tools/watch.py", *(arguments or self.base.values()), "--state", str(self.d / state)],
                           env={"PATH": os.environ["PATH"], "RUSETECT_WATCH_KEY": self.people["viewer"]}, capture_output=True, text=True)
        require(r.returncode in (0, 1, 2) and not r.stderr, f"the watcher failed: {r.stderr[-400:]}")
        require(self.people["viewer"] not in r.stdout, "the watcher printed its key")
        return r.returncode, [json.loads(line) for line in r.stdout.splitlines()]

    def send(self, name, events):
        path, log = self.d / f"{name}.jsonl", self.d / f"{name}.log"
        path.write_text("".join(json.dumps(e) + "\n" for e in events))
        summary = sender(str(path), self.base[name] + WEBHOOK, {**os.environ, **self.keys, "NO_PROXY": "127.0.0.1"}, str(log))
        require(summary["accepted"] == len(events), f"payments were not accepted: {summary}")
        return [json.loads(line) for line in log.read_text().splitlines()]

    def runs(self, until, before_each, limit):
        """Run the watcher until it exits with `until`: seconds since the start, findings by run, exit codes."""
        began, seen, codes = time.monotonic(), [], []
        while len(codes) < limit:
            before_each()
            code, lines = self.watch()
            seen.append(lines)
            codes.append(code)
            if code == until:
                break
            time.sleep(INTERVAL)
        return round(time.monotonic() - began, 1), seen, codes

    def fault(self, name, begin, end, expected, during=lambda: None, after=lambda: None):
        """`expected`: {(check, server, number of the RUNBOOK section)}. Returns the row of this fault in the result."""
        print(f"-- {name}", flush=True)
        require(self.watch()[0] == 0, f"{name}: the watcher was not silent before the fault")
        began = time.monotonic()
        begin()
        placed = time.monotonic() - began
        seconds, seen, codes = self.runs(2, during, 60)
        # what else shows once every finding has lasted
        for _ in range(3):
            time.sleep(INTERVAL)
            seen.append(self.watch()[1])
        full = [f for f in seen[-1] if f["severity"] == "alert"]
        place = lambda f: (f["check"], self.short(f["server"]), f["runbook"].split(".")[0])
        found = {place(f) for lines in seen for f in lines}
        first = lambda f: next(i for i, lines in enumerate(seen, 1) if any(place(g) == place(f) and g["severity"] == "alert" for g in lines))
        check(self.rows, f"{name}: the watcher alerts (exit code 2)", codes[-1] == 2, codes)
        check(self.rows, f"{name}: it names the fault, where it is and the RUNBOOK section, and nothing else",
              found == expected == {place(f) for f in full}, sorted(found))
        check(self.rows, f"{name}: a finding that has not lasted yet only warns",
              all(f["severity"] == "warn" for lines in seen for f in lines if f["seen"] < f["needed"]))
        end()
        back, _, again = self.runs(0, after, 120)
        check(self.rows, f"{name}: silent again after the repair (exit code 0)", again[-1] == 0, again)
        self.faults[name] = {
            "fault_to_alert_s": round(placed + seconds, 1), "runs_to_alert": len(codes), "exit_codes": codes, "repair_to_ok_s": back, "runs_to_ok": len(again),
            "findings": [{"check": f["check"], "server": self.short(f["server"]), "problem": self.short(f["problem"]),
                          "runbook": f["runbook"], "alert_after_runs": first(f)} for f in full]}
        return self.faults[name]

    def run(self):
        stream = payments()
        for name in self.base:
            (self.d / name).mkdir()
            root = make_root(str(self.d / name))
            for release, label in (("approved", None), ("changed", "drill")):
                make_release(str(self.d / name), release, label)
            activate(root, str(self.d / name / "releases" / "approved"))
        try:
            self.redis = self.start("redis")
            self.start("a")
            require(call(self.base["a"], "/api/health")["commit"] == self.commit, "build the server with VERCEL_GIT_COMMIT_SHA set to this commit")
            profile = json.dumps(reference(self.send("a", list(islice(stream, REFERENCE)))))
            self.stop("a")
            for name in self.base:
                for release in (self.d / name / "releases").iterdir():
                    (release / "drift_reference.json").unlink()
                    (release / "drift_reference.json").write_text(profile)
                self.start(name)
            self.drills(stream)
        finally:
            for name in reversed(list(self.up)):
                self.stop(name)

    def drills(self, stream):
        normal = list(islice(stream, NORMAL))
        a, b = self.base["a"], self.base["b"]
        print("-- normal traffic", flush=True)
        senders = [threading.Thread(target=self.send, args=(name, normal[i::2])) for i, name in enumerate(self.base)]
        for t in senders:
            t.start()
        quiet = []
        while any(t.is_alive() for t in senders):
            quiet.append(self.watch())
            time.sleep(INTERVAL)
        quiet += [self.watch() for _ in range(3)]
        drift = {n: call(base, "/api/v2/drift", key=self.people["viewer"]) for n, base in self.base.items()}
        check(self.rows, "normal traffic: the watcher prints nothing", all(q == (0, []) for q in quiet), [q for q in quiet if q != (0, [])])
        check(self.rows, "normal traffic: both drift windows were full", all(d["window"]["size"] == WINDOW for d in drift.values()))
        self.normal = {"payments": len(normal), "watcher_runs": len(quiet), "score_psi": {n: d["score_psi"] for n, d in drift.items()}}

        sent = Counter()

        def shifted():
            self.send("b", [{**p, "amount_paid": p["amount_paid"] * 100} for p in islice(stream, SLICE)])
            sent["shifted"] += SLICE

        def usual():
            self.send("b", list(islice(stream, SLICE)))
            sent["normal"] += SLICE

        row = self.fault("drift on one server", lambda: None, lambda: None, {("drift", "server b", "7")}, shifted, usual)
        row |= {"shifted_payments_until_alert": sent["shifted"], "normal_payments_until_ok": sent["normal"]}

        def kill_redis():
            self.redis.kill()
            self.redis.wait()
            time.sleep(3)
            ready.append(get(a, "/api/health")[1]["ready"])

        def redis_again():
            self.stop("redis")
            self.redis = self.start("redis")

        ready = []
        row = self.fault("Redis killed on a quiet server", kill_redis, redis_again, {("store", "server a", "1"), ("store", "server b", "1")})
        row["health_alone_still_said_ready"] = ready[0]
        check(self.rows, "Redis killed on a quiet server: /api/health alone does not show it", ready[0])

        self.fault("server stopped", lambda: self.stop("b"), lambda: self.start("b"), {("server", "server b", "0")})

        good = self.d / "good.json"
        good.write_text(json.dumps(call(a, "/api/health")))

        def models(release):
            self.stop("b")
            activate(str(self.d / "b" / "root"), str(self.d / "b" / "releases" / release))
            self.start("b")

        def changed():
            models("changed")
            alone.append(self.watch(b, "--expected", str(good), state="alone.json")[1])

        alone = []
        self.fault("a model file differs on one server", changed, lambda: models("approved"), {("models", "all servers", "10")})
        check(self.rows, "a model file differs on one server: with --expected one server is enough to see it",
              [f["check"] for f in alone[0]] == ["models"], [f["check"] for f in alone[0]])

        alerts = iter(call(a, "/api/v2/alerts?limit=2", key=self.people["viewer"])["alerts"])
        case = lambda: act(a, self.people["analyst"], "/api/v2/investigations", {"title": "Monitoring drill", "alert_ids": [next(alerts)["alert_id"]]})
        case()
        chain = call(a, "/api/v2/audit?limit=1", key=self.people["viewer"])["entries"][-1]["chain"]
        head = redis(self.port, "HGET", HEADS, chain)

        def change_head():
            redis(self.port, "HSET", HEADS, chain, json.dumps({**json.loads(head), "hash": "0" * 64}))
            case()

        self.fault("audit entries cannot be stored", change_head, lambda: redis(self.port, "HSET", HEADS, chain, head),
                   {("audit_unsaved", "server a", "5"), ("audit_chain", "server a", "5"), ("audit_chain", "server b", "5")})
        entries = call(a, "/api/v2/audit", key=self.people["viewer"])["entries"]
        check(self.rows, "audit entries cannot be stored: the entry that waited is stored after the repair",
              sum(e.get("chain") == chain and e["type"] == entries[-1]["type"] for e in entries) == 2)


def main():
    OUT.unlink(missing_ok=True)  # a run that does not reach its end leaves no older result behind
    for name in ("VERCEL_GIT_COMMIT_SHA", "GITHUB_SHA"):
        os.environ.pop(name, None)
    check_profile(rust_profile(BINARY), False)
    git = lambda *a: subprocess.check_output(["git", "-C", ROOT, *a], text=True).strip()
    commit = git("rev-parse", "HEAD")
    with tempfile.TemporaryDirectory(prefix="rusetect-monitoring-") as directory:
        drill = Drill(Path(directory), commit)
        drill.run()
    failed = [c["check"] for c in drill.rows if not c["pass"]]
    OUT.write_text(json.dumps({
        "script": "tools/monitoring_drill.py", "pass": not failed, "failed_checks": failed, "commit": commit,
        "uncommitted_changes": bool(git("status", "--porcelain", "--", "crates", "Cargo.lock", "service", "tools")),
        "machine": {"system": platform.platform(), "cpus": os.cpu_count(), "store": redis_version()},
        "limits": [
            "one machine, two servers, local Redis, synthetic payments: not Vercel, not Upstash, no network between the parts",
            "the watcher ran every watcher_interval_s; with a longer interval the time to an alert grows, the number of runs does not",
            "the drift reference was measured on earlier payments of the same synthetic mix and the drift window is far below the default: this shows that the alarm works, not how fast real drift is found",
            "fault_to_alert_s counts from the start of the fault: with the 3 s the drill leaves a dead Redis alone, and with the restart of a server on another model file; repair_to_ok_s counts from the end of the repair",
            "messages (RUSETECT_WATCH_URL) are not part of this drill; tools/test_watch.py sends them to a local receiver without TLS. No person was in the loop",
        ],
        "watcher_interval_s": INTERVAL, "drift_window": WINDOW, "drift_reference_payments": REFERENCE,
        "runs_needed_before_an_alert": {name: needed for name, (_, needed, _) in watch.RULES.items()},
        "normal_traffic": drill.normal, "faults": drill.faults, "checks": drill.rows,
    }, indent=1) + "\n")
    print("passed" if not failed else f"{len(failed)} checks failed", OUT)
    raise SystemExit(bool(failed))


if __name__ == "__main__":
    main()
