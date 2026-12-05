"""Model rollback rehearsal (roadmap ML-05): serve model A, swap to model B, roll back to A, and check at every step that
the server reports the sha256 of the files it was pointed at (GET /api/health `models_sha256`). Refuses to go on at the
first mismatch. No promotion: nothing in service/models is written; every release lives in a temporary folder.

    cargo build --release -p rusetect-server --bin rusetect-server
    python3 -I tools/model_rollback_rehearsal.py

Release layout (the procedure in docs/RUNBOOK.md section 10): a server root whose `service/models` is a symlink to one
release folder; a swap repoints the symlink atomically and restarts the server.
Model A: the served files in service/models, checked first against the pins in research/out/payment_baseline.json.
Model B: there is no second approved model, so B is a copy of A whose cascade_config.json carries one extra key
("rehearsal_model": "B"). Scores are unchanged; only the hash differs. This rehearses the swap mechanics, not a new model.
The server runs with analyst keys and throwaway secrets generated for this run only (never printed or written to disk).
Output: results/model_rollback_rehearsal.json.
"""
import base64, hashlib, json, os, secrets, socket, subprocess, sys, tempfile, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(os.environ.get("CARGO_TARGET_DIR") or os.path.join(ROOT, "target"), "release", "rusetect-server")
OUT = os.path.join(ROOT, "results", "model_rollback_rehearsal.json")
BASELINE = os.path.join(ROOT, "research", "out", "payment_baseline.json")


class Refused(Exception):
    pass


def hashes(root, files):
    return {f: hashlib.sha256(open(os.path.join(root, f), "rb").read()).hexdigest() for f in files}


def check(step, served, expected):
    """Raise Refused unless the served hashes equal the expected ones file by file."""
    bad = sorted(f for f in expected.keys() | served.keys() if served.get(f) != expected.get(f))
    if bad:
        raise Refused(f"{step}: hash mismatch on {', '.join(bad)}")


def make_root(d):
    """A server root in d: the repository's top level and service/ linked in, service/models a symlink to a release."""
    root = os.path.join(d, "root")
    os.makedirs(os.path.join(root, "service"))
    for name in os.listdir(ROOT):
        if name != "service":
            os.symlink(os.path.join(ROOT, name), os.path.join(root, name))
    for name in os.listdir(os.path.join(ROOT, "service")):
        if name != "models":
            os.symlink(os.path.join(ROOT, "service", name), os.path.join(root, "service", name))
    return root


def make_release(d, name, label=None):
    """A release folder of links to every service/models file; with a label, cascade_config.json is a real copy marked with it."""
    rel, src = os.path.join(d, "releases", name), os.path.join(ROOT, "service", "models")
    os.makedirs(rel)
    for f in os.listdir(src):
        os.symlink(os.path.join(src, f), os.path.join(rel, f))
    if label:
        cfg = json.load(open(os.path.join(src, "cascade_config.json")))
        cfg["rehearsal_model"] = label
        os.remove(os.path.join(rel, "cascade_config.json"))
        with open(os.path.join(rel, "cascade_config.json"), "w") as f:
            json.dump(cfg, f)
    return rel


def activate(root, rel):
    """Point root/service/models at rel atomically (a new symlink renamed over the old one)."""
    tmp = os.path.join(root, "service", ".models.next")
    os.symlink(rel, tmp)
    os.replace(tmp, os.path.join(root, "service", "models"))


def health(base):
    with urllib.request.urlopen(base + "/api/health", timeout=10) as r:
        return json.load(r)


def serve(root):
    """Start the release server on root, wait until ready, return its health and stop it."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if k not in ("REDIS_URL", "KV_URL", "RUSETECT_DEMO", "RUSETECT_WEBHOOK_SECRET_PREVIOUS")}
    env.update(HOST="127.0.0.1", PORT=str(port), RUSETECT_ROOT=root,
               RUSETECT_ANALYST_KEYS=json.dumps({secrets.token_hex(24): {"analyst": "rehearsal", "role": "viewer"}}),
               RUSETECT_SIGNING_KEY=base64.b64encode(secrets.token_bytes(32)).decode(),
               RUSETECT_CONSORTIUM_SECRET=secrets.token_hex(32), RUSETECT_HASH_SALT=secrets.token_hex(16))
    t0 = time.monotonic()
    srv = subprocess.Popen([BIN], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(600):
            try:
                h = health(base)
                if h["ready"]:
                    return h, round(time.monotonic() - t0, 2)
            except OSError:
                pass
            if srv.poll() is not None:
                raise Refused(f"server exited with {srv.returncode}")
            time.sleep(0.5)
        raise Refused("server did not become ready")
    finally:
        srv.terminate()
        srv.wait(timeout=30)


def rehearse(d):
    pins = json.load(open(BASELINE))["artifacts"]
    files = sorted(pins)
    steps = []

    def step(name, rel, expected):
        activate(root, rel)
        h, secs = serve(root)
        served = h.get("models_sha256") or {}
        steps.append({"step": name, "release": os.path.basename(rel), "engine_loaded": h["engine_loaded"],
                      "ready_after_s": secs, "cascade_config_sha256": served.get("service/models/cascade_config.json")})
        check(name, served, expected)
        steps[-1]["hash_check"] = "match"
        return served

    root = make_root(d)
    a, b = make_release(d, "A"), make_release(d, "B", label="B")
    want_a = hashes(ROOT, files)
    check("model A against research/out/payment_baseline.json", want_a, {f: pins[f]["sha256"] for f in files})
    want_b = {f: hashlib.sha256(open(os.path.join(b, os.path.basename(f)), "rb").read()).hexdigest() for f in files}  # files are service/models/*
    if want_a == want_b:
        raise Refused("model B is not distinguishable from model A")
    first = step("serve A", a, want_a)
    step("swap to B", b, want_b)
    check("rolled-back A against the first A", step("roll back to A", a, want_a), first)
    return steps, sorted(f for f in files if want_a[f] != want_b[f])


def main():
    if not os.path.exists(BIN):
        sys.exit("build first: cargo build --release -p rusetect-server --bin rusetect-server")
    res = {"what": "Model rollback rehearsal: release server served model A, swapped to model B, rolled back to A; "
                   "each step's /api/health models_sha256 checked against the files the release folder holds",
           "script": "tools/model_rollback_rehearsal.py",
           "model_b": "copy of A with \"rehearsal_model\": \"B\" added to cascade_config.json (no second approved model exists)",
           "promotion": "none: service/models is never written; releases live in a temporary folder"}
    with tempfile.TemporaryDirectory() as d:
        try:
            res["steps"], res["files_differing_a_b"] = rehearse(d)
            res["status"] = "passed"
        except Refused as e:
            res["status"], res["refused"] = "refused", str(e)
    with open(OUT, "w") as f:
        json.dump(res, f, indent=1)
        f.write("\n")
    print(json.dumps(res, indent=1))
    sys.exit(res["status"] != "passed")


if __name__ == "__main__":
    main()
