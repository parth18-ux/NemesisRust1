"""The rules of tools/watch.py, without a server."""

import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import watch

RUNBOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "RUNBOOK.md")
KEY = "a-secret-key"
A, B = "https://a", "https://b"


def server(live=200, chain=True, audit_page=200, reasons=("score PSI 0.300 >= 0.25",), **health):
    health = {"engine_loaded": True, "ready": True, "audit": {"unsaved": 0}, "drift": "ok", "commit": "c1",
              "models_sha256": {"m.json": "1"}, **health}
    return {"/api/v2/live": (live, {}), "/api/health": (200, health), "/api/v2/audit?limit=1": (audit_page, {"chain_valid": chain}),
            "/api/v2/drift": (200, {"reasons": list(reasons), "traffic": "live_and_api", "window": {"size": 2000}})}


def names(answers):
    def get(url, key, timeout):
        answer = answers[url.removeprefix(A)]
        if isinstance(answer, Exception):
            raise answer
        return answer
    return [(name, severity) for name, _, severity in watch.look(A, KEY, get)[0]]


class Look(unittest.TestCase):
    def test_each_fault_has_its_finding(self):
        for want, answers in [
            ([], server()),
            ([("store", None)], server(live=503)),  # health still says ready: a quiet server whose Redis died
            ([("store", None)], server(ready=False)),
            ([("store", None)], server(audit_page=503)),
            ([("engine", None)], server(live=503, engine_loaded=False, ready=False)),
            ([("key", None)], server(live=401)),
            ([("limited", None)], server(live=429)),
            ([("limited", None)], server() | {"/api/health": (429, None)}),
            ([("limited", None)], server(audit_page=429)),
            ([("drift", "alert"), ("server", None)], server(drift="alert") | {"/api/v2/audit?limit=1": TimeoutError()}),
            ([("audit_chain", None)], server(chain=False)),
            ([("audit_unchecked", None)], server(chain=None)),
            ([("audit_unsaved", None)], server(audit={"unsaved": 2})),
            ([("drift", "warn")], server(drift="warn")),
            ([("drift", "alert")], server(drift="alert")),
            ([("drift_missing", None)], server(drift="unavailable")),
            ([("server", None)], server() | {"/api/health": (500, None)}),
            ([("server", None)], server() | {"/api/health": (200, {"some": "page"})}),
            ([("server", None)], server() | {"/api/v2/live": ConnectionRefusedError()}),
        ]:
            with self.subTest(want=want), mock.patch.object(watch.time, "sleep"):
                self.assertEqual(names(answers), want)

    def test_an_audit_entry_that_is_stored_a_moment_later_is_no_finding(self):
        answers, unsaved = server(), iter((2, 1, 0))

        def get(url, key, timeout):
            status, body = answers[url.removeprefix(A)]
            return status, {**body, "audit": {"unsaved": next(unsaved)}} if url.endswith("health") else body

        with mock.patch.object(watch.time, "sleep"):
            self.assertEqual(watch.look(A, KEY, get)[0], [])

    def test_a_server_that_answers_one_byte_at_a_time_is_given_up(self):
        class Drip(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                try:
                    for _ in range(40):
                        self.wfile.write(b" ")
                        time.sleep(0.1)
                except OSError:  # the watcher hung up
                    pass

            def log_message(self, *args):
                pass

        drip = HTTPServer(("127.0.0.1", 0), Drip)
        threading.Thread(target=drip.serve_forever, daemon=True).start()
        self.addCleanup(drip.server_close)
        self.addCleanup(drip.shutdown)
        start = time.monotonic()
        with mock.patch.object(watch, "SERVER_LIMIT", 0.5):
            found = watch.look(f"http://127.0.0.1:{drip.server_port}", KEY)[0]
        self.assertEqual([name for name, *_ in found], ["server"])
        self.assertLess(time.monotonic() - start, 2)


class Compare(unittest.TestCase):
    def test_servers_against_each_other_and_against_the_expected_file(self):
        one = {"commit": "c1", "models_sha256": {"m.json": "1", "n.json": "1"}}
        two = {"commit": "c2", "models_sha256": {"m.json": "2", "n.json": "1"}}
        found = lambda *a: [name for name, *_ in watch.compare(*a)]
        self.assertEqual(found({A: one, B: one}, None), [])
        self.assertEqual(found({A: one, B: two}, None), ["commit", "models"])
        self.assertIn("https://b: m.json", watch.compare({A: one, B: two}, None)[1][1])
        self.assertEqual(found({A: two}, one), ["commit", "models"])
        self.assertEqual(found({A: two}, {"commit": "c2"}), [])
        self.assertEqual(found({}, None), [])


class Judge(unittest.TestCase):
    def test_a_blip_is_a_warning_until_it_lasts_and_the_count_starts_again(self):
        found, seen, severities = [(A, "store", "x", None)], {}, []
        for now in (found, found, [], found):
            lines, seen = watch.judge(now, seen, set())
            severities.append(watch.worst(lines))
        self.assertEqual(severities, ["warn", "alert", "ok", "warn"])

    def test_drift_that_grows_from_warn_to_alert_keeps_its_count(self):
        seen = {}
        for severity in ("warn", "warn", "alert"):
            lines, seen = watch.judge([(A, "drift", "x", severity)], seen, set())
        self.assertEqual(watch.worst(lines), "alert")

    def test_every_runbook_section_exists(self):
        with open(RUNBOOK, encoding="utf-8") as f:
            headings = [line.replace("`", "") for line in f if line.startswith("##")]
        for *_, section in [*watch.RULES.values(), ("0. Run the watcher",)]:
            number, title = section.split(". ", 1)
            self.assertTrue(any(h.startswith(f"## {number}. ") for h in headings) and any(title in h for h in headings), section)


class Run(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.state = os.path.join(self.dir.name, "state.json")
        received = self.received = []

        class Receiver(BaseHTTPRequestHandler):
            def do_POST(self):
                received.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        hook = HTTPServer(("127.0.0.1", 0), Receiver)
        threading.Thread(target=hook.serve_forever, daemon=True).start()
        self.addCleanup(hook.server_close)
        self.addCleanup(hook.shutdown)
        self.url = f"http://127.0.0.1:{hook.server_port}/hook-secret"

    def turn(self, answers, state=None, url=None):
        """One run; `answers`: by server, as server() makes them, or None for a server that is down. Returns the exit code."""
        def get(address, key, timeout):
            name = address[:len(A)]
            if answers[name] is None:
                raise ConnectionRefusedError
            return answers[name][address[len(A):]]

        out, look = io.StringIO(), watch.look
        with mock.patch.object(watch, "look", lambda s, k: look(s, k, get)), mock.patch.object(watch.time, "sleep"), redirect_stdout(out):
            code = watch.run(list(answers), state or self.state, None, KEY, url or self.url)
        self.assertNotIn(KEY, out.getvalue())
        self.assertNotIn("hook-secret", out.getvalue())
        self.lines = [json.loads(line) for line in out.getvalue().splitlines()]
        return code

    def statuses(self):
        return [body["status"] for body in self.received]

    def test_a_message_goes_out_once_for_each_change_and_again_when_it_failed(self):
        down, up = {A: server(live=503)}, {A: server()}
        self.assertEqual([self.turn(x) for x in (up, down, up, down)], [0, 1, 0, 1])
        self.assertEqual(self.statuses(), [])  # two blips
        self.assertEqual(self.turn(down, url="http://127.0.0.1:9/hook-secret"), 2)
        self.assertIn("message", [f["check"] for f in self.lines])
        self.assertEqual([self.turn(x) for x in (down, down, up, up)], [2, 2, 0, 0])
        self.assertEqual(self.statuses(), ["alert", "ok"])

    def test_a_finding_that_cannot_be_checked_is_not_over(self):
        for name, bad, unable in [
            ("audit_chain", {A: server(chain=False)}, {A: None}),
            ("audit_chain", {A: server(chain=False)}, {A: server(live=401)}),
            ("audit_chain", {A: server(chain=False)}, {A: server(live=429)}),
            ("audit_chain", {A: server(chain=False)}, {A: server(live=503)}),
            ("audit_chain", {A: server(chain=False)}, {A: server(chain=None)}),
            ("store", {A: server(live=503)}, {A: server(live=401)}),
            ("drift", {A: server(drift="alert")}, {A: None}),
            ("models", {A: server(), B: server(models_sha256={"m.json": "2"})}, {A: server(), B: None}),
        ]:
            with self.subTest(name=name, unable=unable):
                if os.path.exists(self.state):
                    os.remove(self.state)
                self.received.clear()
                for _ in range(3):
                    self.assertGreater(self.turn(bad), 0)
                self.assertEqual(self.turn(unable), 2)
                self.assertIn((name, "alert"), [(f["check"], f["severity"]) for f in self.lines])
                self.assertNotIn("ok", self.statuses())
                self.assertEqual(self.turn({s: server() for s in bad}), 0)
                self.assertEqual(self.statuses()[-1], "ok")

    def test_a_damaged_state_file_starts_the_counts_again(self):
        for text in ("{", "[]", '{"seen": {"store https://a": "x"}, "told": []}',
                     '{"seen": {"store https://a": ["x", "", "alert"]}, "told": []}', '{"seen": {"old https://a": [1, "", "alert"]}, "told": []}'):
            with self.subTest(text=text):
                with open(self.state, "w") as f:
                    f.write(text)
                self.assertEqual([self.turn({A: server(live=503)}) for _ in range(2)], [1, 2])

    def main(self, *arguments, **env):
        """main() with the local receiver in place of an https address. Returns (exit code, output)."""
        out, post = io.StringIO(), watch.post
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(sys, "argv", ["watch.py", A, *arguments]), \
                mock.patch.object(watch, "post", lambda url, body: post(self.url, body)), \
                mock.patch.object(watch, "look", lambda *_: self.fail("checked without a state")), redirect_stdout(out):
            return watch.main(), out.getvalue()

    def test_a_watcher_that_cannot_work_says_so_before_it_checks_anything(self):
        env = {"RUSETECT_WATCH_KEY": KEY, "RUSETECT_WATCH_URL": "https://hook"}
        for arguments in (["--state", os.path.join(self.dir.name, "none", "state.json")],
                          ["--state", self.state, "--expected", os.path.join(self.dir.name, "none.json")]):
            self.received.clear()
            code, out = self.main(*arguments, **env)
            self.assertEqual((code, self.statuses()), (2, ["alert"]))
            self.assertIn("FileNotFoundError", self.received[0]["text"])
            self.assertIn("the watcher itself failed", out)

    def test_a_key_is_needed_and_messages_go_over_https_only(self):
        for env in ({}, {"RUSETECT_WATCH_KEY": KEY, "RUSETECT_WATCH_URL": "http://hook"}):
            with mock.patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit) as stop:
                self.main("--state", self.state, **env)
            self.assertEqual(stop.exception.code, 2)

    def test_the_env_file_in_the_runbook_keeps_an_address_with_an_ampersand(self):
        with open(RUNBOOK, encoding="utf-8") as f:
            line = next(line.strip() for line in f if line.strip().startswith("RUSETECT_WATCH_URL="))
        address = "https://hook/?a=1&b=2"
        script = line.replace("<https address>", address) + '\nprintf %s "$RUSETECT_WATCH_URL"'
        self.assertEqual(subprocess.run(["sh", "-c", script], capture_output=True, text=True).stdout, address)


if __name__ == "__main__":
    unittest.main()
