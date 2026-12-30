"""Check RuseTect servers once, say what is wrong, and exit. Run it every minute (cron, a systemd timer, any monitor).

    RUSETECT_WATCH_KEY=<viewer key> python3 -I tools/watch.py https://server-a https://server-b --state /var/lib/rusetect/watch.json

Give the address of each instance, not only the load balancer: an address that several instances share shows one of them.
Output: one JSON line for each finding, nothing when all is well. `runbook` is the section of docs/RUNBOOK.md to open.
Exit code: 0 ok, 1 warn, 2 alert. A finding that a normal blip can cause counts as `warn` until it was there in `needed`
runs in a row (RULES says which and why); the counts are in the state file. A finding that a run cannot check stays.

    --expected FILE   a saved answer of /api/health from a good deployment: `commit` and `models_sha256` must equal it.
                      Without it the servers are compared with each other.
    RUSETECT_WATCH_KEY  an API key with the role viewer. Never an argument, never printed.
    RUSETECT_WATCH_URL  optional, https only: gets a JSON POST {"status", "text"} when the lasting findings change.

It only reads. It changes no model, threshold, payment or case.
"""

import argparse
import contextlib
import http.client
import json
import os
import signal
import time
import urllib.error
import urllib.request

SERVER_LIMIT, POST_LIMIT = 20, 10  # seconds for all requests to one server, and for the message
LEVEL = {"ok": 0, "warn": 1, "alert": 2}
# finding: (severity, runs in a row before it counts in full, RUNBOOK section)
RULES = {
    "server": ("alert", 2, "0. A server does not answer"),  # one lost request, or a restart, is normal
    "store": ("alert", 2, "1. Redis down"),  # a dropped Redis connection is made again by the next request
    "key": ("alert", 1, "4. Secret and key rotation"),
    "engine": ("alert", 1, "10. Model swap and rollback"),
    "limited": ("warn", 3, "8. A high-volume sender gets 429"),  # other requests from this address may share the count
    "audit_unsaved": ("alert", 3, "5. Audit log in backup and restore"),  # Redis may have been away for a moment
    "audit_chain": ("alert", 1, "5. Audit log in backup and restore"),  # an entry changed or gone is never normal
    "audit_unchecked": ("warn", 3, "5. Audit log in backup and restore"),  # a long log takes a few reads after a restart
    "drift": ("alert", 3, "7. Drift alert"),  # the status can move to and fro near a threshold
    "drift_missing": ("warn", 1, "7. Drift alert"),
    "commit": ("warn", 3, "5. Deploy rollback"),  # instances differ while a deployment is under way
    "models": ("alert", 3, "10. Model swap and rollback"),  # the same
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The key and the findings go to the address that was given and to no other."""

    def redirect_request(self, *args):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


class Limited(Exception):
    pass


@contextlib.contextmanager
def deadline(seconds):
    """TimeoutError after `seconds` in all. The timeout of a socket starts again with every byte, so a slow answer could last for ever."""
    def stop(*_):
        raise TimeoutError
    before = signal.signal(signal.SIGALRM, stop)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, before)


def get(url, key, timeout):
    """(status, JSON body). The body of a refused request is not read: it can hold the store's own error text."""
    try:
        with deadline(timeout), OPENER.open(urllib.request.Request(url, headers={"X-Analyst-Key": key}), timeout=timeout) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        with e:
            return e.code, None


def look(server, key, get=get):
    """One server: its findings as (name, text, severity or None for the one in RULES), its /api/health or None, and the
    names of the checks that this run could not make."""
    out, health, blind, end = [], None, set(RULES) - {"server"}, time.monotonic() + SERVER_LIMIT

    def ask(path):
        if (left := end - time.monotonic()) <= 0:
            raise TimeoutError
        status, body = get(server + path, key, left)
        if status == 429:
            raise Limited
        return status, body

    try:
        # the store read comes first: /api/health repeats what the last Redis command saw, however long ago that was
        read, _ = ask("/api/v2/live")
        status, now = ask("/api/health")
        if status != 200:
            return [("server", f"/api/health answers {status}", None)], None, blind
        now["commit"], now["models_sha256"].items()  # compare() needs both
        health = now
        blind -= {"limited", "engine"}
        if not health["engine_loaded"]:
            out.append(("engine", "the models are not loaded, so nothing is scored", None))
        elif read in (401, 403):
            blind -= {"key"}
            out.append(("key", f"the watcher's API key is refused ({read}), so the store and the audit log are not checked", None))
        elif read != 200 or not health["ready"]:
            blind -= {"key", "store"}
            out.append(("store", f"the store does not work: a read answers {read}, ready is {json.dumps(health['ready'])}", None))
        if health["drift"] in ("warn", "alert"):
            status, drift = ask("/api/v2/drift")
            why = f"{'; '.join(drift['reasons'])} ({drift['traffic']}, {drift['window']['size']} payments)" if status == 200 else "reasons not readable"
            out.append(("drift", f"drift on this instance is {health['drift']}: {why}", health["drift"]))
        elif health["drift"] != "ok":
            out.append(("drift_missing", "drift is not measured: the reference file is missing or unreadable", None))
        blind -= {"drift", "drift_missing"}
        for _ in range(2):  # under traffic a new entry often waits for a moment, so only entries that stay count
            if now["audit"]["unsaved"]:
                time.sleep(1)
                now = ask("/api/health")[1]
        if (n := now["audit"]["unsaved"]) > 0:
            out.append(("audit_unsaved", f"audit entries that wait in memory: {n}; a restart now loses them", None))
        blind -= {"audit_unsaved"}
        if health["engine_loaded"] and read == 200 and health["ready"]:
            status, audit = ask("/api/v2/audit?limit=1")
            blind -= {"key", "store"}
            if status != 200:
                out.append(("store", f"the audit log cannot be read ({status})", None))
            else:
                valid = audit["chain_valid"]
                blind -= {"audit_chain", "audit_unchecked"} if valid is not None else {"audit_unchecked"}
                if valid is False:
                    out.append(("audit_chain", "the audit log fails its check: an entry was changed or is missing, or an earlier public key is not set", None))
                elif valid is None:
                    out.append(("audit_unchecked", "the audit log is not checked to its end yet", None))
    except Limited:
        out.append(("limited", "the watcher is over the request limit, so not everything is checked", None))
    except (OSError, http.client.HTTPException) as e:
        out.append(("server", f"no answer ({type(e).__name__})", None))
    except (ValueError, KeyError, TypeError, AttributeError):
        out.append(("server", "the answer is not that of a RuseTect server", None))
    return out, health, blind


def compare(healths, expected):
    """Commit and model files of every server against `expected`, or against the first server that answered."""
    name, want = ("the expected file", expected) if expected else next(iter(healths.items()), (None, {}))
    out = []
    if odd := [f"{s} runs {h['commit']}" for s, h in healths.items() if "commit" in want and h["commit"] != want["commit"]]:
        out.append(("commit", f"{'; '.join(odd)}; {name} has {want['commit']}", None))
    odd = []
    for s, h in healths.items() if "models_sha256" in want else ():
        a, b = h["models_sha256"], want["models_sha256"]
        if files := sorted(f for f in a.keys() | b.keys() if a.get(f) != b.get(f)):
            odd.append(f"{s}: {', '.join(files)}")
    if odd:
        out.append(("models", f"model files differ from {name}: {'; '.join(odd)}", None))
    return out


def judge(found, old, blind):
    """`found`: (server, name, text, severity) of this run; `old`: (runs in a row, text, severity) by finding, until now;
    `blind`: the findings this run could not check, which stay as they were. Returns the lines to print and the new `old`."""
    new = {}
    for server, name, text, severity in found:
        new[f"{name} {server}"] = (old.get(f"{name} {server}", (0,))[0] + 1, text, severity or RULES[name][0])
    lines = []
    for finding, (n, text, severity) in [*new.items(), *((f, o) for f, o in old.items() if f in blind and f not in new)]:
        name, server = finding.split(" ", 1)
        _, needed, section = RULES[name]
        lines.append({"severity": severity if n >= needed else "warn", "check": name, "server": server,
                      "problem": text if finding in new else f"{text} (seen earlier, could not be checked now)",
                      "runbook": section, "seen": n, "needed": needed})
        new[finding] = (n, text, severity)
    return lines, new


def message(lines, told):
    """(what the last message must have said, the POST body or None when nothing changed). Blips are left out."""
    lasting = [f for f in lines if f["seen"] >= f["needed"]]
    now = sorted(f"{f['severity']} {f['check']} {f['server']}" for f in lasting)
    if now == told:
        return now, None
    text = "\n".join(f"{f['severity']}: {f['server']}: {f['problem']}. RUNBOOK section {f['runbook']}" for f in lasting)
    return now, {"status": worst(lasting), "text": text or "ok: every earlier finding is over"}


def worst(lines):
    return max((f["severity"] for f in lines), key=LEVEL.get, default="ok")


def post(url, body):
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with deadline(POST_LIMIT), OPENER.open(request, timeout=POST_LIMIT):
        pass


def load(path):
    """The state of the last run; none on the first run or when the file is damaged (the counts then start again)."""
    try:
        with open(path, encoding="utf-8") as f:
            state = json.load(f)
        seen = {k: (int(n), str(text), severity) for k, (n, text, severity) in state["seen"].items()}
        if any(k.split(" ", 1)[0] not in RULES or severity not in LEVEL for k, (_, _, severity) in seen.items()):
            raise ValueError
        return seen, [str(t) for t in state["told"]]
    except (FileNotFoundError, ValueError, KeyError, TypeError, AttributeError):
        return {}, []


def save(path, seen, told):
    with open(path + ".new", "w", encoding="utf-8") as f:
        json.dump({"seen": seen, "told": told}, f)
    os.replace(path + ".new", path)


def run(servers, state, expected, key, url):
    if expected:
        with open(expected, encoding="utf-8") as f:
            expected = json.load(f)
        if not expected.keys() & {"commit", "models_sha256"}:
            raise ValueError
    seen, told = load(state)
    save(state, seen, told)  # without a state no finding can last, so find out before anything else
    found, healths, blind = [], {}, set()
    for server in servers:
        problems, health, unchecked = look(server, key)
        found += [(server, *p) for p in problems]
        blind |= {f"{name} {server}" for name in unchecked}
        if health:
            healths[server] = health
    found += [("all servers", *p) for p in compare(healths, expected)]
    if len(healths) < len(servers):
        blind |= {"commit all servers", "models all servers"}
    lines, seen = judge(found, seen, blind)
    now, body = message(lines, told)
    if url and body:
        try:
            post(url, body)
        except (OSError, http.client.HTTPException) as e:
            now = told  # the next run sends it again
            lines.append({"severity": "warn", "check": "message", "server": "RUSETECT_WATCH_URL",
                          "problem": f"the message was not delivered ({type(e).__name__})", "runbook": "0. Run the watcher"})
    save(state, seen, now)
    for line in lines:
        print(json.dumps(line), flush=True)
    return LEVEL[worst(lines)]


def failed(error, url):
    """The watcher cannot work: say so on every way out. Only the type of the error, its text could hold a secret."""
    problem = f"the watcher itself failed ({type(error).__name__}), so nothing is watched"
    if url:
        try:
            post(url, {"status": "alert", "text": f"alert: {problem}. RUNBOOK section 0. Run the watcher"})
        except Exception:  # the exit code still says it
            pass
    print(json.dumps({"severity": "alert", "check": "watcher", "problem": problem, "runbook": "0. Run the watcher"}))
    return LEVEL["alert"]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("servers", nargs="+", metavar="URL")
    parser.add_argument("--state", required=True, metavar="FILE")
    parser.add_argument("--expected", metavar="FILE")
    args = parser.parse_args()
    key, url = (os.environ.get(k, "").strip() for k in ("RUSETECT_WATCH_KEY", "RUSETECT_WATCH_URL"))
    if not key:
        parser.error("set RUSETECT_WATCH_KEY to an API key with the role viewer")
    if url and not url.startswith("https://"):
        parser.error("RUSETECT_WATCH_URL must start with https://")
    if not all(s.startswith(("https://", "http://")) for s in args.servers):
        parser.error("a server address starts with https:// or http://")
    try:
        return run([s.rstrip("/") for s in dict.fromkeys(args.servers)], args.state, args.expected, key, url)
    except Exception as e:
        return failed(e, url)


if __name__ == "__main__":
    raise SystemExit(main())
