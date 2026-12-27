"""Tests of check_splits.py and of the registry checks, on small made-up files. Run: python3 -I research/test_check_splits.py"""

import copy
import gzip
import hashlib
import json
from pathlib import Path
import random
import resource
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_splits  # noqa: E402
from check_splits import check  # noqa: E402
from verify_payment_baseline import MANIFEST, registry, verify  # noqa: E402

REAL = json.loads(MANIFEST.read_bytes())
FRESH = {"source": "made up", "labels": "made up", "licence": "own work", "split": "by time", "hashes": "not recorded",
         "label_maturity": "not recorded", "time_ordered": True, "accounts_disjoint": False, "accessed": {}}
TRAIN = ["1,2022/09/01 00:00,A,B,10.00,0", "2,2022/09/01 00:05,C,D,20.00,1"]
LATER = ["3,2022/09/01 00:05,A,E,30.00,0"]


class Splits(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)

    def file(self, name, lines, header="row,ts,fa,ta,amt_paid,y"):
        path = self.dir / name
        with (gzip.open if name.endswith(".gz") else open)(path, "wt") as out:
            out.write("\n".join([header, *lines]) + "\n")
        return path

    def run_check(self, later, part="validation", rerun=None, **record):
        files = {"train": self.file("train.csv.gz", TRAIN), part: self.file("later.csv", later)}
        return check({"fresh": {**FRESH, **record}}, "fresh", files, rerun)

    def test_a_clean_split_passes_and_counts_shared_accounts(self):
        self.assertEqual(self.run_check(LATER), ([], ["1 accounts are in both train and validation"]))

    def test_shared_accounts_fail_only_where_the_registry_forbids_them(self):
        faults, _ = self.run_check(LATER, accounts_disjoint=True)
        self.assertEqual(faults, ["1 accounts are in both train and validation, and the registry says accounts_disjoint"])

    def test_a_copied_payment_fails_even_with_another_row_number_and_label(self):
        faults, _ = self.run_check(["9,2022/09/01 00:05,C,D,20.00,0"])
        self.assertEqual(faults, ["1 payments are in both train and validation"])

    def test_an_earlier_window_fails_only_where_time_orders_the_split(self):
        early = ["3,2022/09/01 00:04,A,E,30.00,0"]
        self.assertIn("before train ends", self.run_check(early)[0][0])
        self.assertEqual(self.run_check(early, time_ordered=False)[0], [])

    def test_a_read_test_part_is_refused_before_it_is_opened(self):
        missing = {"train": self.dir / "none", "test": self.dir / "none"}
        faults, _ = check(registry(REAL), "hismall", missing)
        self.assertIn("already read by research/out/unified_train.json", faults[0])

    def test_a_declared_rerun_is_allowed_and_noted(self):
        used = {"accessed": {"test": "research/out/unified_train.json"}}
        self.assertTrue(self.run_check(LATER, "test", **used)[0])
        faults, notes = self.run_check(LATER, "test", rerun="repeat 8an", **used)
        self.assertEqual(faults, [])
        self.assertIn("declared rerun (repeat 8an)", notes[1])

    def test_a_listed_file_under_a_new_name_is_refused(self):
        digest = hashlib.sha256(self.file("later.csv", LATER).read_bytes()).hexdigest()
        evidence = self.file("evidence.txt", [digest])
        hashes = {"old.csv": {"sha256": digest, "evidence": str(evidence)}}
        self.assertIn("listed in the registry under fresh", self.run_check(LATER, "test", hashes=hashes)[0][0])
        self.assertEqual(self.run_check(LATER, hashes=hashes)[0], [])
        faults, notes = self.run_check(LATER, hashes=hashes, accessed={"test": "research/out/unified_train.json"})
        self.assertIn("the validation file", faults[0])
        self.assertEqual(notes, ["already read: test of fresh, by research/out/unified_train.json"])

    def test_the_same_payment_written_another_way_is_a_duplicate(self):
        for copy_of_first in ("9,2022-09-01 00:05:00,C,D,20.0,1", "9, 2022/09/01 00:05 , C ,D, 20,1", "9,2022/09/01 00:05,C,D,2e1,1"):
            self.assertIn("1 payments are in both", self.run_check([copy_of_first])[0][0])
        zones = [self.file(f"{i}.csv", [f"1,{time},A,B,1,0"]) for i, time in enumerate(("2022-09-01T00:05+05:30", "2022-08-31T18:35Z"))]
        self.assertIn("1 payments", check({"fresh": FRESH}, "fresh", dict(zip(("train", "test"), zones)))[0][0])
        self.assertEqual(self.run_check(["9,2022/09/01 00:05,C,0D,20,1"])[0], [])

    def test_the_same_number_at_two_banks_is_two_accounts(self):
        header = "ts,fb,fa,tb,ta,amt_paid"
        files = {"train": self.file("a.csv", ["2022/09/01,1,A,2,B,5"], header),
                 "test": self.file("b.csv", ["2022/09/02,3,A,2,B,5"], header)}
        self.assertEqual(check({"fresh": FRESH}, "fresh", files), ([], ["1 accounts are in both train and test"]))

    def test_bad_input_is_an_error(self):
        for lines, message in (([], "no rows"), (["3,2022/09/01 00:05,A"], "cells"), (["3,nan,A,E,1,0"], "not finite"),
                               (["3,soon,A,E,1,0"], "line 2"), (["3,2022/09/01 00:05, ,E,1,0"], "empty account"), (["3,2022/09/01 00:05,A,E,x,0"], "not a number")):
            with self.assertRaisesRegex(ValueError, message):
                self.run_check(lines)
        with self.assertRaisesRegex(ValueError, "not in the registry"):
            check({}, "unknown", {})
        with self.assertRaisesRegex(ValueError, "the header must have"):
            check({"fresh": FRESH}, "fresh", {"train": self.file("x.csv", ["1"], header="ts")})

    def test_different_headers_cannot_be_compared(self):
        files = {"train": self.file("a.csv", TRAIN), "test": self.file("b.csv", ["2022/09/02,A,E"], header="ts,fa,ta")}
        self.assertIn("different headers", check({"fresh": FRESH}, "fresh", files)[0][0])

    def test_the_command_exits_with_1_and_the_reason(self):
        manifest = self.dir / "registry.json"
        manifest.write_text(json.dumps({"pooled_defaults": {}, "datasets": {}, "other_datasets": {"fresh": FRESH}}))
        for later, code, text in ((LATER, 0, "accepted"), (TRAIN, 1, "REJECTED: 2 payments"), ([], 1, "no rows")):
            result = subprocess.run(
                [sys.executable, "-I", str(Path(__file__).with_name("check_splits.py")), "fresh", "--manifest", str(manifest),
                 "--train", str(self.file("t.csv", TRAIN)), "--validation", str(self.file("v.csv", later))],
                capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, code, result.stderr)
            self.assertIn(text, result.stdout + result.stderr)


    def test_times_in_two_forms_are_refused_with_the_file_named(self):
        forms = {"a number": "1661990700", "a date with a zone": "2022-09-01T00:05Z", "a date without a zone": "2022/09/01 00:05"}
        for one, first in forms.items():
            for two, second in forms.items():
                if one == two:
                    continue
                with self.assertRaisesRegex(ValueError, f"later.csv line 3: time '{second}' is {two}, but line 2 has {one}"):
                    self.run_check([f"1,{first},A,B,1,0", f"2,{second},A,B,1,0"])
                files = {part: self.file(f"{part}.csv", [f"1,{time},A,B,1,0"]) for part, time in (("train", first), ("test", second))}
                with self.assertRaisesRegex(ValueError, f"train.csv has {one} as time, but .*test.csv has {two}"):
                    check({"fresh": FRESH}, "fresh", files)

    def test_buckets_on_disk_give_the_answer_of_plain_sets(self):
        rng = random.Random(7)
        rows = {part: [(rng.randrange(12), rng.randrange(12), rng.randrange(4)) for _ in range(300)] for part in ("train", "validation", "test")}
        files = {part: self.file(f"{part}.csv", [f"2022/09/01,{a},{b},{c}" for a, b, c in some], "ts,fa,ta,amt_paid") for part, some in rows.items()}
        with mock.patch.multiple(check_splits, BUCKETS=3, BUFFER=32):
            faults, notes = check({"fresh": FRESH}, "fresh", files)
        for a, b in (("train", "validation"), ("train", "test"), ("validation", "test")):
            self.assertIn(f"{len(set(rows[a]) & set(rows[b]))} payments are in both {a} and {b}", faults)
            accounts = [{end for row in rows[part] for end in row[:2]} for part in (a, b)]
            self.assertIn(f"{len(accounts[0] & accounts[1])} accounts are in both {a} and {b}", notes)

    def test_a_full_disk_is_an_error_and_leaves_no_files(self):
        manifest = self.dir / "registry.json"
        manifest.write_text(json.dumps({"pooled_defaults": {}, "datasets": {}, "other_datasets": {"fresh": FRESH}}))
        spool = self.dir / "spool"
        spool.mkdir()
        result = subprocess.run(
            [sys.executable, "-I", check_splits.__file__, "fresh", "--manifest", str(manifest),
             "--train", str(self.file("t.csv", TRAIN)), "--validation", str(self.file("v.csv", LATER))],
            capture_output=True, text=True, check=False, env={"TMPDIR": str(spool)},
            preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_FSIZE, (8, 8)))  # one digest is 16 bytes
        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot write temporary files", result.stderr)
        self.assertNotIn("accepted", result.stdout)
        self.assertEqual(list(spool.iterdir()), [])


class Registry(unittest.TestCase):
    def test_the_verifier_rejects_a_damaged_registry(self):
        verify(REAL)
        for path, value, message in (
            (("scope",), " ", "scope"),
            (("open_checks", 0), "", "open_checks"),
            (("datasets", "ieee", "licence", "id"), 7, "licence id"),
            (("datasets", "ieee", "labels"), None, "labels"),
            (("datasets", "himed", "accessed", "test"), "research/out/gone.json", "no file"),
            (("datasets", "himed", "accessed"), {}, "must name test"),
            (("datasets", "himed", "hashes", "HI-Medium_Trans.csv", "sha256"), "0" * 64, "not found in"),
            (("other_datasets", "elliptic", "time_ordered"), "yes", "true or false"),
            (("other_datasets", "hismall"), {}, "registered twice"),
        ):
            damaged = copy.deepcopy(REAL)
            target = damaged
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            with self.subTest(path), self.assertRaisesRegex(ValueError, message):
                verify(damaged)


if __name__ == "__main__":
    unittest.main()
