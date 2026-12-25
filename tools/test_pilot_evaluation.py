"""Regression checks for the fixed-budget pilot inputs."""

import json
import os
import sys
import subprocess
import tempfile
import unittest
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pilot_evaluate import evaluate, read_csv, read_replay
from pilot_queue import METHODS, load_events, read_policy


class PilotEvaluationInputs(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "input"

    def test_policy_requires_a_positive_integer_budget(self):
        policy = {
            "validation_end_utc_exclusive": "2026-08-01",
            "random_seed": 41,
            "thresholds": dict.fromkeys(METHODS, 0.5),
        }
        self.path.write_text(json.dumps(policy), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "reviews_per_utc_day"):
            read_policy(self.path)
        for budget in (None, True, 0, -1, 1.0, "1"):
            with self.subTest(budget=budget):
                policy["reviews_per_utc_day"] = budget
                self.path.write_text(json.dumps(policy), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "reviews_per_utc_day"):
                    read_policy(self.path)
        policy["reviews_per_utc_day"] = 1
        self.path.write_text(json.dumps(policy), encoding="utf-8")
        self.assertEqual(read_policy(self.path)[-1], 1)

    def test_queue_needs_no_column_the_server_does_not_return(self):
        head = "event_id,timestamp,review_group,served,amount_usd,velocity"
        for extra, value in (("", ""), (",cascade", ",0.9")):
            self.path.write_text(f"{head}{extra}\na,2026-01-01T10:00:00Z,first,0.7,100,2{value}\n", encoding="utf-8")
            (_, (_, _, scores)), = load_events(self.path, date(2026, 1, 1), date(2026, 1, 2))
            self.assertEqual(scores, (0.7, 100.0, 2.0))

    def test_a_payment_without_a_score_is_never_a_rusetect_review(self):
        rows = [("known", "allow", None), ("upi", "shadow_review", None)]
        self.path.write_text("".join(json.dumps({"event_id": e, "status": 200, "replayed": False, "risk": r, "action": a,
                                                 "timestamp": "2026-08-01 10:00"}) + "\n" for e, a, r in rows), encoding="utf-8")
        day, end = date(2026, 8, 1), datetime(2026, 8, 2, tzinfo=timezone.utc)
        report = evaluate(read_replay(self.path), {"known": 0.0, "upi": 1.0}, {"upi": ("case", end)}, day, end.date(), end, 2)
        self.assertEqual((report["payments"], report["payments_not_scored"]), (2, 1))
        self.assertEqual((report["rusetect"]["reviews"], report["rusetect"]["confirmed_case_recall"]), (1, 0.0))
        self.assertEqual((report["incumbent"]["reviews"], report["incumbent"]["confirmed_case_recall"]), (2, 1.0))

    def test_csv_rejects_duplicate_headers(self):
        columns = ("event_id", "served")
        self.path.write_text("event_id,served,served\ne1,0,999\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate CSV header"):
            read_csv(self.path, columns, lambda row: int(row["served"]))
        self.path.write_text("event_id,served,extra\ne1,0,999\n", encoding="utf-8-sig")
        self.assertEqual(read_csv(self.path, columns, lambda row: int(row["served"])), {"e1": 0})

    def test_csv_rejects_rows_with_extra_or_missing_fields(self):
        columns = ("event_id", "served")
        for text in ("event_id,served\ne1,0,999\n", "event_id,served,extra\ne1,0\n"):
            with self.subTest(text=text):
                self.path.write_text(text, encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "line 2: row has extra or missing fields"):
                    read_csv(self.path, columns, lambda row: int(row["served"]))


    def test_csv_reports_malformed_header_and_preserves_valid_quoting(self):
        columns = ("event_id", "served")
        self.path.write_text('event_id,"served', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, r"line 1: invalid CSV syntax"):
            read_csv(self.path, columns, lambda row: float(row["served"]))

        self.path.write_text('event_id,served\n\n"event,one","0.75"\n', encoding="utf-8-sig")
        self.assertEqual(read_csv(self.path, columns, lambda row: float(row["served"])), {"event,one": 0.75})

    def test_freeze_policy_rejects_unterminated_quoted_score(self):
        self.path.write_text(
            "event_id,timestamp,review_group,served,amount_usd,velocity\n"
            'a,2026-01-01T10:00:00Z,first,0.75,0.75,"0.75',
            encoding="utf-8",
        )
        result = subprocess.run([
            sys.executable, "-I", "-B", str(Path(__file__).with_name("pilot_freeze_policy.py")),
            str(self.path), "--start", "2026-01-01", "--end", "2026-01-04",
            "--reviews-per-day", "1", "--random-seed", "41",
        ], capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertIn(f"{self.path}, line 2: invalid CSV syntax", result.stderr)

if __name__ == "__main__":
    unittest.main()
