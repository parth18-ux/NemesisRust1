"""Tests of build_evidence.py. Run: python3 -I research/test_build_evidence.py"""

from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_evidence import DOC, Missing, build, get, left_out_verdict, num, table  # noqa: E402


class Evidence(unittest.TestCase):
    def test_missing_file_key_or_index_stops_the_build(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "a.json").write_text('{"x": {"y": [1]}}')
            (root / "bad.json").write_text("{")
            self.assertEqual(get("a.json", "x", "y", 0, root=root), 1)
            for file, keys in (("none.json", ()), ("bad.json", ()), ("a.json", ("x", "z")), ("a.json", ("x", "y", 1)), ("a.json", ("x", "y", 0, "q"))):
                with self.subTest(file=file, keys=keys), self.assertRaisesRegex(Missing, file):
                    get(file, *keys, root=root)

    def test_only_real_numbers_are_printed(self):
        for v in (None, True, "0.5", float("nan")):
            with self.subTest(v=v), self.assertRaises(Missing):
                num(v)
        self.assertEqual([num(v) for v in (1517, 0.72, 0.00067, 0, 0.0, -0.0004)], ["1,517", "0.72", "0.00067", "0", "0", "-0.0004"])

    def test_a_model_no_better_than_chance_fails(self):
        self.assertEqual(left_out_verdict(0.01, 0.9, 0.01), "**fails**")
        self.assertEqual(left_out_verdict(0.02, 0.5, 0.01), "**fails**")
        self.assertEqual(left_out_verdict(0.02, 0.6, 0.01), "AP 2.0 times the base rate")

    def test_a_row_must_fit_its_table(self):
        with self.assertRaises(Missing):
            table(["a", "b"], [["1"]])

    def test_the_committed_document_is_current(self):
        self.assertEqual(DOC.read_text(encoding="utf-8"), build())


if __name__ == "__main__":
    unittest.main()
