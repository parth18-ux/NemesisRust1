"""Recovery rehearsal (roadmap P-02, P-04, P-05, G-04): deployment and rollback, the alert index cutover, and a Redis failover.

    git worktree add --detach /tmp/recovery-old ece4dab
    (cd /tmp/recovery-old && VERCEL_GIT_COMMIT_SHA=$(git rev-parse HEAD) CARGO_TARGET_DIR=/tmp/recovery-old-target \\
        cargo build --release -p rusetect-server --bin rusetect-server)
    VERCEL_GIT_COMMIT_SHA=$(git rev-parse HEAD) cargo build --release -p rusetect-server --bin rusetect-server --bin rusetect-pilot
    python3 -B tools/recovery_rehearsal.py --old-binary /tmp/recovery-old-target/release/rusetect-server
    git worktree remove /tmp/recovery-old && rm -r /tmp/recovery-old-target

A. deployment: the older build, the current one, the older one again (the rollback), then the current one again, on one store.
B. index cutover: the current build with RUSETECT_ALERT_INDEX off, on, off, on.
   A and B send signed payments and make analyst actions in every step, and after every switch compare what the server
   answers with what it answered before the switch.
C. failover: a Redis primary with a replica under steady signed traffic. The primary is killed, the replica promoted and
   the server started again on it. Run twice: with the replication link up, and with the link cut shortly before the
   kill, which makes sure that acknowledged events are missing on the replica.
   Then a store that is not dead but takes no writes: hung (stopped with a signal), full, and a read-only replica. The
   routes that decide are asked first, so no failed webhook tells the server about it.
Each server runs from the files inside its binary, as on Vercel, and must report the commit it was built from. Services are
local, on free ports, with throwaway secrets, in a temporary folder, and are stopped by this script.
Output: results/recovery_rehearsal.json. Exit code 1 when a check fails.
"""

import argparse
import base64
from collections import Counter
import json
import os
from pathlib import Path
import platform
import secrets
import signal
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pilot_sender
from pilot_rehearsal import ROOT, fixture, get, get_all, sender
from standalone_restore import app, call, check_profile, counts, free_port, ready, redis, redis_version, require, rust_profile, store, verify

OUT = Path(ROOT) / "results" / "recovery_rehearsal.json"
WEBHOOK = "/api/v2/events/payment"
STEP = 400  # payments sent in each step of drills A and B
RATE, SENDERS = 100, 4  # drill C: payments a second, and requests at once
FIELDS = ("action", "final_decision", "risk", "alert_id")
SAFE_WORDS = {"approve", "approved", "allow", "allowed", "safe", "clear", "released", "ok"}


def changed(before, after):
    """What a switch did to records by id: the ids gone, new, and different."""
    return {"missing": sorted(before.keys() - after.keys()), "new": sorted(after.keys() - before.keys()),
            "different": sorted(k for k in before.keys() & after.keys() if before[k] != after[k])}


def safe_answers(body, path=""):
    """The places in a JSON answer that call something approved or safe, as "path=value"."""
    if isinstance(body, dict):
        return [hit for key, value in body.items() for hit in safe_answers(value, f"{path}.{key}" if path else key)]
    if isinstance(body, list):
        return [hit for value in body for hit in safe_answers(value, path + "[]")]
    return [f"{path}={body}"] if isinstance(body, str) and body.lower() in SAFE_WORDS else []


def check(rows, name, passed, seen=None):
    rows.append({"check": name, "pass": bool(passed), **({} if seen is None else {"seen": seen})})
    print("ok  " if passed else "FAIL", name, "" if passed or seen is None else json.dumps(seen)[:600], flush=True)


def secrets_for_run():
    people = {name: secrets.token_hex(24) for name in ("viewer", "analyst", "supervisor")}
    return people, {
        "RUSETECT_ANALYST_KEYS": json.dumps({key: {"analyst": f"drill-{name}", "role": name} for name, key in people.items()}),
        "RUSETECT_SIGNING_KEY": base64.b64encode(secrets.token_bytes(32)).decode(),
        "RUSETECT_CONSORTIUM_SECRET": secrets.token_hex(32),
        "RUSETECT_HASH_SALT": secrets.token_hex(32),
        "RUSETECT_WEBHOOK_SECRET": secrets.token_hex(32),
    }


def server(binary, port, directory, keys):
    """app() on the files inside the binary: the root it is given is empty, so it unpacks them to its own TMPDIR."""
    directory.mkdir()
    return app(str(binary), port, directory, {**keys, "RUSETECT_ROOT": str(directory), "TMPDIR": str(directory)})


def act(base, key, path, body, expected=200):
    return call(base, path, key=key, body=body, nonce=secrets.token_hex(12), expected=expected)


def records(base, key):
    """Every alert (with its analyst actions) and every case, by id, as the API answers them."""
    alerts = get_all(base, "/api/v2/alerts", key, "alerts", "offset")["alerts"]
    cases = call(base, "/api/v2/investigations?limit=500", key=key)["investigations"]
    return {**{a["alert_id"]: a for a in alerts}, **{c["case_id"]: c for c in cases}}


def account_payments(port):
    """Payments counted in the account history of all payers: more than were scored means one was scored twice."""
    names = redis(port, "--scan", "--pattern", "restore:a:*").splitlines()
    script = "local n = 0 for _, k in ipairs(KEYS) do n = n + tonumber(redis.call('HGET', k, 'out_n') or 0) end return n"
    return sum(int(redis(port, "EVAL", script, str(len(names[i:i + 500])), *names[i:i + 500])) for i in range(0, len(names), 500))


def ledger_ids(port):
    return Counter(json.loads(row)["event_id"] for row in redis(port, "LRANGE", "restore:live:ledger", "0", "-1").splitlines())


def switches(steps, lines, scratch):
    """Drills A and B: one store, one server after the other. `steps` is a list of (name, binary, commit, alert index)."""
    rows, out = [], []
    people, keys = secrets_for_run()
    data = scratch / "store"
    data.mkdir(parents=True)
    port = free_port()
    answered, known, packs, sent = {}, {}, {}, scratch / "sent.jsonl"
    sent.touch()
    stored_audit, seen_by_index = 0, None

    def send(path, base, env):
        log = scratch / "log.jsonl"
        summary = sender(str(path), base + WEBHOOK, env, str(log))
        return summary, {r["event_id"]: [r.get(f) for f in FIELDS] for r in map(json.loads, log.read_text().splitlines())}

    with store(port, data, "yes"):
        for i, (name, binary, commit, index) in enumerate(steps):
            step = f"{i + 1}. {name}"
            began = time.monotonic()
            with server(binary, port, scratch / str(i), {**keys, "RUSETECT_ALERT_INDEX": index}) as (base, env):
                row = {"step": step, "ready_after_s": round(time.monotonic() - began, 2)}
                check(rows, f"{step}: the server reports the commit it was built from", call(base, "/api/health")["commit"] == commit)
                if known:
                    diff = changed(known, records(base, people["viewer"]))
                    check(rows, f"{step}: every alert, case and analyst action reads as before the switch", not any(diff.values()), diff)
                    before = counts(port)
                    summary, again = send(sent, base, env)
                    check(rows, f"{step}: every earlier payment sent again is a replay with the same answer",
                          summary["replayed"] == len(answered) and again == answered, {**summary, "changed": len(changed(answered, again)["different"])})
                    after = counts(port)
                    check(rows, f"{step}: the replays wrote nothing", after == before, {"before": before, "after": after})
                    for alert_id, pack in packs.items():
                        verify(base, alert_id, pack)
                    # an evidence pack made now: how many audit entries of the earlier reviews this build can show
                    row["audit_entries_in_new_packs_of_earlier_alerts"] = {
                        a: len(call(base, f"/api/v2/alerts/{a}/evidence", key=people["viewer"])["audit_entries"]) for a in packs}
                part = scratch / "part.jsonl"
                part.write_text("".join(lines[i * STEP:(i + 1) * STEP]))
                summary, new = send(part, base, env)
                check(rows, f"{step}: every new payment is accepted once", summary["accepted"] == STEP and not summary["failed"], summary)
                with sent.open("a") as f:
                    f.write(part.read_text())
                answered.update(new)
                mine = [a for *_, a in new.values() if a]
                require(len(mine) >= 2, f"{step} raised fewer than two alerts; increase STEP")
                review = act(base, people["analyst"], f"/api/v2/alerts/{mine[0]}/review", {"action": "hold", "note": f"drill step {i + 1}"})
                case = act(base, people["analyst"], "/api/v2/investigations", {"title": f"Drill step {i + 1}", "alert_ids": [mine[1]]})
                known_before, known = known, records(base, people["viewer"])
                opened = set(mine) | {case["case_id"]}
                check(rows, f"{step}: the lists show the new alerts, the review and the case, and nothing else changed",
                      changed(known_before, known) == {"missing": [], "new": sorted(opened), "different": []}
                      and review["status"] == known[mine[0]]["status"] == "held" and known[mine[1]]["case_id"] == case["case_id"])
                packs[mine[0]] = call(base, f"/api/v2/alerts/{mine[0]}/evidence", key=people["viewer"])
                audit = get_all(base, "/api/v2/audit", people["viewer"], "entries", "before")
                n = counts(port)
                total = (i + 1) * STEP
                check(rows, f"{step}: no payment lost or scored twice (sequence, ledger and account history)",
                      n["sequence"] == n["ledger"] == account_payments(port) == total and set(ledger_ids(port).values()) == {1}, n)
                check(rows, f"{step}: the audit chain that this build reads is valid", audit["chain_valid"] is True, audit["chain_valid"])
                row.update(alert_index=index == "1", alerts=n["alerts"], cases=sum(k.startswith("INV-") for k in known),
                           audit_entries_this_build_shows=len(audit["entries"]), audit_entries_in_store=n["audit_entries"],
                           audit_entries_written_to_store=n["audit_entries"] - stored_audit)
                stored_audit = n["audit_entries"]
            out.append(row)
    return {"payments_per_step": STEP, "steps": out, "checks": rows}


class Traffic:
    """Steady signed payments. Every attempt is kept: payment number, start and end time, what was answered."""

    def __init__(self, lines, secret):
        self.lines, self.secret, self.rows = lines, secret, []
        self.lock, self.stopped = threading.Lock(), threading.Event()

    def start(self, base):
        self.threads = [threading.Thread(target=self.work, args=(base,)) for _ in range(SENDERS)]
        self.next, self.began = 0, time.monotonic()
        for t in self.threads:
            t.start()

    def work(self, base):
        while True:
            with self.lock:
                i, self.next = self.next, self.next + 1
            wait = self.began + i / RATE - time.monotonic()
            if i >= len(self.lines) or self.stopped.wait(max(wait, 0)):
                return
            t = time.monotonic()
            r = pilot_sender.send(base + WEBHOOK, self.secret, json.loads(self.lines[i]), attempts=1)
            self.rows.append((i, t, time.monotonic(), r))

    def stop(self):
        self.stopped.set()
        for t in self.threads:
            t.join()


def routes(alert_id, second_alert, case_id, people, payment, login, challenge):
    """The routes a bank or an analyst uses while the store is down: (method and path, key, body). The payee, sanctions and
    consortium checks work without the store at any time: they read no payment, alert or case."""
    a, v, s = people["analyst"], people["viewer"], people["supervisor"]
    pay = {k: x for k, x in payment.items() if k != "event_id"}
    gets = ["/api/v2/live", "/api/v2/alerts", "/api/v2/alerts/summary", f"/api/v2/alerts/{alert_id}/evidence",
            f"/api/v2/alerts/{alert_id}/str", "/api/v2/investigations", f"/api/v2/investigations/{case_id}",
            f"/api/v2/investigations/{case_id}/narrative", "/api/v2/dashboard", "/api/v2/transactions",
            f"/api/v2/transactions/{payment['event_id']}", f"/api/v2/graph?account={payment['from_account']}", "/api/v2/campaigns", "/api/v2/cases", "/api/v2/audit"]
    return [("GET " + p, v, None) for p in gets] + [
        (f"POST /api/v2/alerts/{alert_id}/review", a, {"action": "release"}),
        (f"POST /api/v2/alerts/{second_alert}/review", s, {"action": "approve_block"}),
        (f"POST /api/v2/alerts/{alert_id}/triage", a, {"priority": "high"}),
        (f"POST /api/v2/alerts/{alert_id}/reverify", a, {}),
        ("POST /api/v2/investigations", a, {"title": "Drill", "alert_ids": [second_alert]}),
        (f"POST /api/v2/investigations/{case_id}/actions", a, {"action": "comment", "text": "drill"}),
        ("POST /api/v2/payment", a, pay), ("POST /api/v2/assess", a, pay), ("POST /api/v2/payments/batch", a, [pay]),
        ("POST /api/v2/authenticate", a, login),
        ("POST /api/v2/challenge/verify", a, {"decision_id": challenge, "passed": True}),
        ("POST /api/v2/payments/confirm", a, {"account": "DRILL", "pin": "2468"}),
        ("POST /api/v2/identity/check", a, {"device_hash": "x", "enrolled_device_hashes": ["x"]}),
        ("POST /api/v2/payee/check", a, {"entered_name": "John Smith", "account_name": "John Smith"}),
        ("POST /api/v2/sanctions/screen", a, {"name": "Aldric Venthorpe"}),
        ("POST /api/v2/consortium/check", a, {"identifier": "011:DRILL"}),
        (f"POST /api/v2/alerts/{second_alert}/customer", a, {"answer": "stop"}),
    ]


def wait_for(condition, seconds, what):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if (found := condition()) is not None:
            return found
        time.sleep(0.01)
    raise RuntimeError(f"{what} did not happen in {seconds} s")


LOGIN = {"user_id": "drill-user", "ts": 1.767e9, "device": {"device_id": "phone-a", "platform": "android"},
         "network": {"ip": "49.229.31.106", "city": "Mumbai", "lat": 19.07, "lon": 72.87},
         "behaviour": {"time_to_submit_s": 20, "input_events": 30}, "transaction": {"amount": 600.0, "payee_id": "grocer"}}
DECIDE = ("/payment", "/assess", "/batch", "/confirm", "/authenticate", "/verify", "/identity/check", "/reverify")


def know_a_customer(base, analyst):
    """A login that would be allowed next time, a PIN that would confirm a payment, and an open challenge (returned)."""
    seen = call(base, "/api/v2/authenticate", key=analyst, body=LOGIN)
    call(base, "/api/v2/challenge/verify", key=analyst, body={"decision_id": seen["decision_id"], "passed": True})
    call(base, "/api/v2/duress/register", key=analyst,
         body={"account": "DRILL", "normal_pin": "2468", "duress_pin": "8642", "trusted_contacts": ["son"]})
    return call(base, "/api/v2/authenticate", key=analyst, body={**LOGIN, "user_id": "drill-user-2"})["decision_id"]


def ask(base, asked, names):
    """What each route answers. `names`: the ids in the paths, and what to write in their place."""
    out = []
    for route, key, body in asked:
        t = time.monotonic()
        status, answer = request(base, route.split()[1], key, body)
        for found, name in names.items():
            route = route.replace(found, "{" + name + "}")
        out.append({"route": route.split("?")[0], "status": status, "seconds": round(time.monotonic() - t, 2),
                    "calls_safe": safe_answers(answer) if status == 200 else []})
    return out


def no_writes(binary, lines, scratch):
    """Drill C, a store that is up but takes no writes. No payment event is sent between the fault and the questions."""
    rows, out = [], {}
    people, keys = secrets_for_run()
    analyst, secret = people["analyst"], keys["RUSETECT_WEBHOOK_SECRET"].encode()
    (scratch / "store").mkdir(parents=True)
    port = free_port()
    with store(port, scratch / "store", "yes") as child, server(binary, port, scratch / "app", keys) as (base, _):
        send = lambda line: pilot_sender.send(base + WEBHOOK, secret, json.loads(line), attempts=1)
        alerts = [a for line in lines[:STEP] if (a := send(line)["alert_id"])]
        case = act(base, analyst, "/api/v2/investigations", {"title": "Drill", "alert_ids": [alerts[0]]})["case_id"]
        payment = json.loads(lines[-1])
        names = {case: "case_id", alerts[0]: "alert_id", alerts[1]: "alert_id", payment["event_id"]: "event_id"}
        challenge = know_a_customer(base, analyst)
        faults = {
            "hung": (lambda: child.send_signal(signal.SIGSTOP), lambda: child.send_signal(signal.SIGCONT)),
            "full": (lambda: redis(port, "CONFIG", "SET", "maxmemory", "1"), lambda: redis(port, "CONFIG", "SET", "maxmemory", "0")),
            "read_only_replica": (lambda: redis(port, "REPLICAOF", "127.0.0.1", str(free_port())), lambda: redis(port, "REPLICAOF", "NO", "ONE")),
        }
        for i, (fault, (begin, end)) in enumerate(faults.items()):
            asked = routes(alerts[0], alerts[1], case, people, payment, {**LOGIN, "ts": LOGIN["ts"] + 86400 * (i + 1)}, challenge)
            asked = [a for a in asked if a[0].startswith("POST")]
            decide = [a for a in asked if a[0].endswith(DECIDE)]
            pay = [a for a in decide if a[0].endswith("/payment")]
            check(rows, f"{fault}: before it, the payment asked about is called safe", ask(base, pay, names)[0]["calls_safe"])
            begin()
            try:
                answers = ask(base, decide, names)
                health = get(base, "/api/health")[1]["ready"]
                answers += ask(base, [a for a in asked if a not in decide], names)
                event = send(lines[STEP + i])
            finally:
                end()
            began = time.monotonic()
            wait_for(lambda: True if ask(base, pay, names)[0]["status"] == 200 else None, 30, "a decision after the fault")
            back = time.monotonic() - began
            check(rows, f"{fault}: every route that decides answers 503", all(a["status"] == 503 for a in answers[:len(decide)]),
                  [a for a in answers[:len(decide)] if a["status"] != 503])
            check(rows, f"{fault}: no route calls anything approved or safe", not any(a["calls_safe"] for a in answers),
                  [a for a in answers if a["calls_safe"]])
            check(rows, f"{fault}: a payment event gets no decision, and is accepted once the store takes writes again",
                  "action" not in event and pilot_sender.send(base + WEBHOOK, secret, json.loads(lines[STEP + i]))["status"] == 200)
            out[fault] = {"ready_after_the_deciding_routes_were_refused": health, "webhook_status": event["status"],
                          "fault_over_to_first_decision_s": round(back, 2), "answers": answers}
    return {**out, "checks": rows}


def failover(binary, lines, cut, scratch):
    """Drill C. `cut`: the replication link is cut before the kill, so the last acknowledged writes are only on the primary."""
    rows = []
    people, keys = secrets_for_run()
    analyst, viewer = people["analyst"], people["viewer"]
    for name in ("primary", "replica"):
        (scratch / name).mkdir(parents=True)
    primary, replica = free_port(), free_port()
    traffic = Traffic(lines, keys["RUSETECT_WEBHOOK_SECRET"].encode())
    acknowledged = lambda: {i: r for i, _, _, r in list(traffic.rows) if r["status"] == 200}
    event_id = [json.loads(line)["event_id"] for line in lines]
    with store(replica, scratch / "replica", "yes") as second, store(primary, scratch / "primary", "yes") as first:
        redis(replica, "REPLICAOF", "127.0.0.1", str(primary))
        ready(second, lambda: "master_link_status:up" in redis(replica, "INFO", "replication"), "the replica")
        with server(binary, primary, scratch / "before", keys) as (base, _):
            health = []

            def watch():
                while not traffic.stopped.wait(0.01):
                    health.append((time.monotonic(), get(base, "/api/health")[1]["ready"]))

            challenge = know_a_customer(base, analyst)
            watcher = threading.Thread(target=watch)
            try:
                traffic.start(base)
                watcher.start()
                time.sleep(4)
                alerts = [a for _, r in sorted(acknowledged().items()) if (a := r["alert_id"])]
                require(len(alerts) >= 3, "the traffic raised fewer than three alerts")
                case = act(base, analyst, "/api/v2/investigations", {"title": "Drill", "alert_ids": [alerts[0]]})
                time.sleep(0.5)
                if cut:
                    redis(replica, "REPLICAOF", "127.0.0.1", str(free_port()))  # nothing listens there
                time.sleep(1.5)
                act(base, analyst, f"/api/v2/alerts/{alerts[1]}/review", {"action": "hold", "note": "just before the kill"})
                audit_before = counts(primary)["audit_entries"]
                first.kill()
                killed = time.monotonic()
                first.wait()
                not_ready = wait_for(lambda: next((t for t, ok in health if t > killed and not ok), None), 15, "ready: false")
                probed = ask(base, routes(alerts[0], alerts[2], case["case_id"], people, json.loads(lines[-1]),
                                          {**LOGIN, "ts": LOGIN["ts"] + 86400}, challenge),
                             {case["case_id"]: "case_id", alerts[0]: "alert_id", alerts[2]: "alert_id", event_id[-1]: "event_id"})
                time.sleep(2)
                unsaved = get(base, "/api/health")[1]["audit"]["unsaved"]
            finally:
                traffic.stop()
                watcher.join()
            # the operator's part starts here
            began = time.monotonic()
            redis(replica, "REPLICAOF", "NO", "ONE")
        stopped = time.monotonic()
        acked = acknowledged()
        stored = {i: redis(replica, "GET", f"restore:live:ev:{event_id[i]}") for i, *_ in traffic.rows}
        lost = sorted(i for i in acked if not stored[i].startswith("{"))
        audit_kept = counts(replica)["audit_entries"]
        looked = time.monotonic() - stopped  # the drill's own reading of the replica, not part of a recovery
        with server(binary, replica, scratch / "after", keys) as (base, env):
            url, secret = base + WEBHOOK, traffic.secret
            started = time.monotonic()
            resend = lambda numbers: {i: pilot_sender.send(url, secret, json.loads(lines[i])) for i in numbers}
            fresh = max(i for i, *_ in traffic.rows) + 1  # a payment never sent before
            require(pilot_sender.send(url, secret, json.loads(lines[fresh]))["status"] == 200, "no payment is accepted after the failover")
            accepted = time.monotonic()
            review_kept = any(x["note"] == "just before the kill" for x in
                              (records(base, viewer).get(alerts[1]) or {"actions": []})["actions"])
            queue = resend(sorted(i for i, *_ in traffic.rows if i not in acked))
            again = resend(sorted(acked))
            same = lambda i: all(again[i][f] == acked[i][f] for f in FIELDS)
            every = sorted([fresh, *(i for i, *_ in traffic.rows)])
            before = counts(replica)
            third = resend(every)
            n = counts(replica)
            ledger = ledger_ids(replica)
            now = records(base, viewer)
            audit = get_all(base, "/api/v2/audit", viewer, "entries", "before")
            during = [r for _, t, _, r in traffic.rows if t > killed]
            check(rows, "no payment sent during the outage was answered with a decision",
                  during and not any("action" in r for r in during), Counter(str(r["status"]) for r in during))
            check(rows, "no route called anything approved or safe during the outage", not any(p["calls_safe"] for p in probed),
                  [p for p in probed if p["calls_safe"]])
            check(rows, "no analyst action was accepted during the outage",
                  all(p["status"] == 503 for p in probed if p["route"].endswith(("/review", "/triage", "/investigations", "/actions", "/reverify"))),
                  [p for p in probed if p["status"] != 503])
            check(rows, "the payments the sender had no answer for are accepted after the failover",
                  all(r["status"] == 200 for r in queue.values()))
            check(rows, "sent again, a payment the replica had is a replay with the same answer",
                  all(again[i]["replayed"] and same(i) for i in acked if i not in lost))
            check(rows, "every payment is in the ledger once and in the account history once",
                  ledger == Counter(event_id[i] for i in every) and account_payments(replica) == len(every),
                  {"payments": len(every), "ledger": sum(ledger.values()), "account_history": account_payments(replica)})
            check(rows, "sending everything a third time writes nothing", all(r["replayed"] for r in third.values()) and n == before)
            check(rows, "the audit chain is valid after the failover", audit["chain_valid"] is True, audit["chain_valid"])
            if cut:
                check(rows, "the cut link did lose acknowledged payments", lost)
                check(rows, "sent again, a payment the replica had lost is scored once more and stored",
                      all(again[i]["status"] == 200 and not again[i]["replayed"] for i in lost))
            # with no traffic: does /api/health notice a dead store on its own?
            second.kill()
            second.wait()
            time.sleep(5)
            idle_ready = get(base, "/api/health")[1]["ready"]
            get(base, "/api/v2/live", viewer)
            after_read = get(base, "/api/health")[1]["ready"]
    owner = {r["alert_id"]: event_id[i] for i, r in acked.items() if r["alert_id"]}
    return {
        "replication_link": "cut 1.5 s before the kill" if cut else "up until the kill",
        "times_s": {
            "kill_to_ready_false": round(not_ready - killed, 3),
            "stop_old_server": round(stopped - began, 2),
            "start_new_server_until_ready": round(started - stopped - looked, 2),
            "promotion_to_first_accepted_payment": round(accepted - began - looked, 2),
        },
        "payments": {
            "acknowledged_before_the_failover": len(acked), "acknowledged_and_missing_on_the_replica": len(lost),
            "missing_with_a_claim_left_on_the_replica": sum(stored[i].startswith("pending") for i in lost),
            "refused_during_the_outage": sum("action" not in r for r in during),
            "missing_and_given_another_risk_when_sent_again": sum(again[i]["risk"] != acked[i]["risk"] for i in lost),
            "missing_and_given_another_action_when_sent_again": sum(again[i]["action"] != acked[i]["action"] for i in lost),
            "missing_and_given_another_alert_number_when_sent_again": sum(again[i]["alert_id"] != acked[i]["alert_id"] for i in lost),
            "most_attempts_for_one_payment_after_the_failover": max(r["attempts"] for r in [*queue.values(), *again.values()]),
        },
        "alert_numbers_now_used_for_another_payment": sum(a in now and now[a]["event_id"] != e for a, e in owner.items()),
        "analyst_review_just_before_the_kill_is_on_the_replica": review_kept,
        "audit_entries": {"on_the_primary_at_the_kill": audit_before, "on_the_replica_when_promoted": audit_kept,
                          "waiting_in_the_old_server_when_it_was_stopped": unsaved},
        "answers_during_the_outage": probed,
        "webhook_answers_during_the_outage": Counter(str(r["status"]) for r in during),
        "server_without_traffic": {"ready_5_s_after_its_store_was_killed": idle_ready, "ready_after_one_read": after_read},
        "checks": rows,
    }


def request(base, path, key, body):
    """Any status is an answer here."""
    if body is None:
        return get(base, path, key)
    data = json.dumps(body).encode()
    req = Request(base + path, data=data, headers={"Content-Type": "application/json", "X-Analyst-Key": key, "X-Nonce": secrets.token_hex(12)})
    try:
        with urlopen(req, timeout=30) as r:
            return r.status, json.load(r)
    except HTTPError as e:
        with e:
            return e.code, None


def built_from(binary, scratch):
    """The commit a binary was built from: asked without the variables that would answer for it at run time."""
    _, keys = secrets_for_run()
    scratch.mkdir()
    data = scratch / "store"
    data.mkdir()
    port = free_port()
    with store(port, data, "no"), server(binary, port, scratch / "app", keys) as (base, _):
        commit = call(base, "/api/health")["commit"]
    require(commit != "unknown", f"{binary} does not know its commit; build it with VERCEL_GIT_COMMIT_SHA set")
    return commit


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--old-binary", type=Path, required=True)
    parser.add_argument("--binary", type=Path, default=Path(ROOT) / "target/release/rusetect-server")
    args = parser.parse_args()
    OUT.unlink(missing_ok=True)  # a run that does not reach its end leaves no older result behind
    for name in ("VERCEL_GIT_COMMIT_SHA", "GITHUB_SHA"):
        os.environ.pop(name, None)
    old, new = args.old_binary.resolve(), args.binary.resolve()
    for binary in (old, new):
        check_profile(rust_profile(binary), False)
    git = lambda *a: subprocess.check_output(["git", "-C", ROOT, *a], text=True).strip()
    with tempfile.TemporaryDirectory(prefix="rusetect-recovery-") as directory:
        d = Path(directory)
        old_commit, new_commit = built_from(old, d / "old"), built_from(new, d / "new")
        require(old_commit != new_commit, "both binaries were built from the same commit")
        fixture(4 * STEP, d / "payments.jsonl")
        lines = (d / "payments.jsonl").read_text().splitlines(keepends=True)
        older, current = ("older build", old, old_commit, "0"), ("current build", new, new_commit, "0")
        off, on = ("index off", new, new_commit, "0"), ("index on", new, new_commit, "1")
        drills = {
            "deployment_and_rollback": lambda: switches([older, current, older, current], lines, d / "a"),
            "alert_index_cutover": lambda: switches([off, on, off, on], lines, d / "b"),
            "failover_link_up": lambda: failover(new, lines, False, d / "c1"),
            "failover_link_cut": lambda: failover(new, lines, True, d / "c2"),
            "store_takes_no_writes": lambda: no_writes(new, lines, d / "c3"),
        }
        results = {}
        for name, drill in drills.items():
            print(f"-- {name}", flush=True)
            try:
                results[name] = drill()
            except Exception as e:  # any fault of a drill is a failed drill, and the others still run
                results[name] = {"checks": [{"check": "the drill ran to its end", "pass": False, "seen": repr(e)}]}
                print("FAIL", repr(e))
    failed = [f"{name}: {c['check']}" for name, r in results.items() for c in r["checks"] if not c["pass"]]
    result = {
        "script": "tools/recovery_rehearsal.py", "pass": not failed, "failed_checks": failed,
        "older_build": {"commit": old_commit, "subject": git("log", "-1", "--format=%s", old_commit)},
        # the server or the drill had changes that no commit holds
        "current_build": {"commit": new_commit, "uncommitted_changes": bool(git("status", "--porcelain", "--", "crates", "Cargo.lock", "service", "tools"))},
        "machine": {"system": platform.platform(), "cpus": os.cpu_count(), "store": redis_version()},
        "limits": [
            "one machine, demo payments, local Redis: not Vercel, not Upstash, no network between the parts",
            "one server at a time: a rolling deployment with both builds running at once was not rehearsed",
            "the times leave out how long people take to notice the outage and to decide; they are not an RPO or RTO",
            "the replica was promoted by hand; no Sentinel or managed failover",
        ],
        "drill_c_load": {"payments_per_second": RATE, "requests_at_once": SENDERS},
        "drills": results,
    }
    OUT.write_text(json.dumps(result, indent=1) + "\n")
    print("passed" if not failed else f"{len(failed)} checks failed", OUT)
    raise SystemExit(bool(failed))


if __name__ == "__main__":
    main()
