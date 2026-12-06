"""Self-test of tools/model_rollback_rehearsal.py without a server: the hash check refuses, B differs from A only in
cascade_config.json, and a swap repoints service/models."""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_rollback_rehearsal import Refused, activate, check, hashes, make_release, make_root

CFG = "service/models/cascade_config.json"


class Rollback(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.d = directory.name

    def test_check_refuses_a_changed_or_missing_hash(self):
        check("same", {"f": "1"}, {"f": "1"})
        for served in ({"f": "2"}, {}, {"f": "1", "g": "3"}):
            with self.assertRaises(Refused):
                check("step", served, {"f": "1"})

    def test_swap_and_rollback_change_only_the_marked_file(self):
        root = make_root(self.d)
        a, b = make_release(self.d, "A"), make_release(self.d, "B", label="B")
        files = [CFG, "service/models/l2_xgb.json"]
        activate(root, a)
        on_a = hashes(root, files)
        self.assertEqual(on_a, hashes(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), files))
        activate(root, b)
        on_b = hashes(root, files)
        self.assertNotEqual(on_a[CFG], on_b[CFG])
        self.assertEqual(on_a[files[1]], on_b[files[1]])
        activate(root, a)
        self.assertEqual(hashes(root, files), on_a)


if __name__ == "__main__":
    unittest.main()
