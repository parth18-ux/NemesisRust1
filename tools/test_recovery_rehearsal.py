"""Self-test of the helpers of tools/recovery_rehearsal.py that judge an answer, without a server."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from recovery_rehearsal import changed, safe_answers


class Helpers(unittest.TestCase):
    def test_changed_names_what_is_gone_new_and_different(self):
        self.assertEqual(changed({"a": 1, "b": 2, "c": 3}, {"b": 2, "c": 4, "d": 5}),
                         {"missing": ["a"], "new": ["d"], "different": ["c"]})
        self.assertFalse(any(changed({"a": 1}, {"a": 1}).values()))

    def test_safe_answers_are_found_at_any_depth(self):
        self.assertEqual(safe_answers({"x": {"decision": "Approve"}, "rows": [{"band": "hold"}, {"band": "safe"}]}),
                         ["x.decision=Approve", "rows[].band=safe"])
        self.assertEqual(safe_answers({"detail": "not approved", "flagged": False, "risk": None}), [])


if __name__ == "__main__":
    unittest.main()
