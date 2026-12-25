"""Reproduce the denial-of-service findings of docs/SECURITY_REVIEW.md (section 14) against a LOCAL server.

    export RUSETECT_ANALYST_KEYS='{"local-test-key-0001":{"analyst":"local","role":"supervisor"}}' RUSETECT_WEBHOOK_SECRET=local-test-secret-1
    export RUSETECT_SIGNING_KEY=$(openssl rand -base64 32) RUSETECT_CONSORTIUM_SECRET=$(openssl rand -hex 16) RUSETECT_HASH_SALT=$(openssl rand -hex 16)
    RUSETECT_RATE_LIMIT=1000000 ./target/release/rusetect-server --port 8012 &
    python3 -I tools/security_repro.py --base http://localhost:8012 --pid $! --label after

Run it once in memory mode and once with REDIS_URL set to an empty local Redis (labels ending in _redis): payment events take
another path there. Analyst keys are needed because the demo mode refuses the batch upload and the webhook; the script reads the key and the
webhook secret from the same variables. The labels before_2bbb062 and after were run when the demo still took a batch,
without the webhook probe. Never point it at a deployment you do not own: the last probe hung the server before the fix.
Results are merged into results/security_repro.json under --label.
"""
import argparse
import hashlib
import hmac
import http.client
import json
import multiprocessing
import os
import statistics
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

MIB2 = 2 * 1024 * 1024
KEY = next(iter(json.loads(os.environ["RUSETECT_ANALYST_KEYS"])))
SECRET = os.environ["RUSETECT_WEBHOOK_SECRET"].encode()


def post(base, path, data, timeout, headers={}):
    req = urllib.request.Request(base + path, data=data, headers={"content-type": "application/json", "x-analyst-key": KEY, **headers})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code, body = r.status, r.read()
    except urllib.error.HTTPError as e:
        code, body = e.code, e.read()
    except (TimeoutError, OSError):
        return {"status": "no answer", "seconds": round(time.time() - t, 2)}
    return {"status": code, "answer_bytes": len(body), "seconds": round(time.time() - t, 2)}


def signed_event(i, ledgered=False):
    """A payment event and its headers. A ledgered one is not simply allowed: a first payment from a new device after a SIM change."""
    e = {"event_id": f"repro-{i}-{time.time_ns()}", "timestamp": "2022-09-09 10:00", "from_bank": "070", "from_account": f"EV{i}",
         "to_bank": "011", "to_account": f"EW{i}", "amount_paid": 90.0, "payment_currency": "US Dollar", "payment_format": "ACH"}
    if ledgered:
        e["auth"] = {"user_id": e["event_id"], "ts": 1.767e9, "device": {"device_id": e["event_id"], "sim_change_hours": 1.0},
                     "network": {"ip": "49.229.31.106", "city": "Mumbai"}, "transaction": {"amount": 60000.0, "payee_id": "payee"}}
    body, ts = json.dumps(e).encode(), str(int(time.time()))
    sig = "v1=" + hmac.new(SECRET, ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    return body, {"content-type": "application/json", "x-rusetect-timestamp": ts, "x-rusetect-signature": sig}


def start_batches(base, batch, n):
    answers = []
    jobs = [threading.Thread(target=lambda: answers.append(post(base, "/api/v2/payments/batch", batch, 900))) for _ in range(n)]
    for j in jobs:
        j.start()
    return jobs, answers


def senders(base, ledgered, threads, stop, results):
    """One process of `threads` senders: each sends an event as soon as its last one is answered, on one connection."""
    counts = [{} for _ in range(threads)]

    def send(k):
        con, i = http.client.HTTPConnection(urllib.parse.urlsplit(base).netloc, timeout=300), 0
        while not stop.is_set():
            con.request("POST", "/api/v2/events/payment", *signed_event(f"{os.getpid()}-{k}-{i}", ledgered))
            r = con.getresponse()
            body = r.read()
            what = json.loads(body)["action"] if r.status == 200 else str(r.status)
            counts[k][what] = counts[k].get(what, 0) + 1
            i += 1

    jobs = [threading.Thread(target=send, args=(k,)) for k in range(threads)]
    for j in jobs:
        j.start()
    for j in jobs:
        j.join()
    results.put(counts)


def events_per_second(base, ledgered, wait):
    """50 concurrent senders until wait() returns: events answered in a second, and the answers by action or error status."""
    stop, results = multiprocessing.Event(), multiprocessing.Queue()
    procs = [multiprocessing.Process(target=senders, args=(base, ledgered, 10, stop, results)) for _ in range(5)]
    t = time.perf_counter()
    for p in procs:
        p.start()
    wait()
    stop.set()
    took = time.perf_counter() - t
    answers = {}
    for _ in procs:
        for c in results.get():
            for k, n in c.items():
                answers[k] = answers.get(k, 0) + n
    for p in procs:
        p.join()
    return {"events_per_second": round(sum(answers.values()) / took), "answers": answers}


def concurrent_senders(base, batch):
    """What 50 senders get alone, and while one batch runs. Load generator and server share this machine's CPUs."""
    out = {}
    for name, ledgered in [("allowed", False), ("ledgered", True)]:
        out[name] = {"alone": events_per_second(base, ledgered, lambda: time.sleep(5))}
        jobs, answers = start_batches(base, batch, 1)
        out[name]["during_batch"] = {**events_per_second(base, ledgered, jobs[0].join), "batch": answers[0]}
    return out


def webhook_during_batches(base, batch, n):
    """n batches at once, and meanwhile one signed payment event after another."""
    jobs, batches = start_batches(base, batch, n)
    time.sleep(0.5)
    waits, statuses = [], {}
    while any(j.is_alive() for j in jobs):
        body, headers = signed_event(len(waits))
        t = time.perf_counter()
        r = post(base, "/api/v2/events/payment", body, 300, headers)
        waits.append(time.perf_counter() - t)
        statuses[str(r["status"])] = statuses.get(str(r["status"]), 0) + 1
    return {"batches": batches, "events_by_status": statuses, "event_median_seconds": round(statistics.median(waits), 4),
            "event_slowest_seconds": round(max(waits), 4)}


def peak_rss_mb(pid):
    if not pid:
        return None
    for line in open(f"/proc/{pid}/status"):
        if line.startswith("VmHWM:"):
            return round(int(line.split()[1]) / 1024)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://localhost:8012")
    ap.add_argument("--pid", type=int)
    ap.add_argument("--label", required=True)
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "results", "security_repro.json"))
    a = ap.parse_args()
    with urllib.request.urlopen(a.base + "/api/health") as h:
        out = {"store": json.load(h)["store"]["kind"], "peak_rss_mb_at_start": peak_rss_mb(a.pid)}
    n = (MIB2 - 10) // 3
    out["batch_2mib_of_empty_items"] = post(a.base, "/api/v2/payments/batch", ("[" + ",".join(["{}"] * n) + "]").encode(), 120)
    out["peak_rss_mb_after_batch"] = peak_rss_mb(a.pid)
    contacts = '{"account":"x","normal_pin":"1234","duress_pin":"9999","trusted_contacts":[' + ",".join(["1"] * ((MIB2 - 100) // 2)) + "]}"
    out["duress_2mib_of_bad_contacts"] = post(a.base, "/api/v2/duress/register", contacts.encode(), 120)
    pays = lambda n: [{"timestamp": "2022-09-%02d %02d:%02d" % (1 + i // 1440 % 28, i // 60 % 24, i % 60), "from_bank": str(1 + i % 997),
             "from_account": "%09X" % (i * 7919), "to_bank": str(1 + i * 31 % 997), "to_account": "%09X" % (i * 104729 + 1),
             "amount_paid": 100.0 + i, "payment_currency": "US Dollar", "receiving_currency": "US Dollar", "payment_format": "ACH"}
            for i in range(n)]
    batch = json.dumps(pays(8000), separators=(",", ":")).encode()
    # with Redis the first event of a process also loads its scoring engine: keep that out of the times below
    body, headers = signed_event("first")
    out["first_event"] = post(a.base, "/api/v2/events/payment", body, 60, headers)
    out["batch_8000_valid_payments_state_lock"] = post(a.base, "/api/v2/payments/batch", batch, 120)
    out["webhook_during_4_batches_of_8000"] = webhook_during_batches(a.base, batch, 4)
    out["webhook_50_senders"] = concurrent_senders(a.base, batch)
    out["peak_rss_mb_before_16_batches"] = peak_rss_mb(a.pid)
    full = json.dumps(pays(9200), separators=(",", ":")).encode()
    jobs, answers = start_batches(a.base, full, 16)
    for j in jobs:
        j.join()
    out["batches_16_at_once"] = {"bytes_each": len(full), "answers": answers}
    out["peak_rss_mb_after_16_batches"] = peak_rss_mb(a.pid)
    # last: before the fix this request never ended and held the state lock, so every later request waited
    out["message_a_dot_x2300"] = post(a.base, "/api/v2/message", json.dumps({"text": "a." * 2300}).encode(), 30)
    out["health_after"] = post(a.base, "/api/health", None, 10) if out["message_a_dot_x2300"]["status"] == 200 else "not tried: server hung"
    try:
        res = json.load(open(a.out))
    except FileNotFoundError:
        res = {}
    res[a.label] = out
    with open(a.out, "w") as f:
        json.dump(res, f, indent=1)
        f.write("\n")
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
