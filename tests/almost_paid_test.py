"""scripts/almost_paid.py: exclude HEAD and x402lint; report times in UTC.

Run: python3 tests/almost_paid_test.py
"""
import datetime as dt
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
import almost_paid as ap  # noqa: E402

T0 = 1_791_400_000


def R(**k):
    return {"client": "c:a", "ua": "node", "ref": "", "reason": "", "access": "free", "endpoint": "https://t.real/x",
            "task": "", "free_used": 1, "ts": T0, "shape": "", **k}


class AlmostPaidFilters(unittest.TestCase):
    def test_selftest_still_passes(self):
        ap.selftest()

    def test_head_payment_failed_is_not_almost_paid_or_signed_failed(self):
        rows = [
            R(client="h:buyer", access="payment-failed", shape="POST|application/json|",
              wallet="0x" + "a" * 40, fail_reason="insufficient_funds", ts=T0 + 10),
            R(client="h:scan", access="payment-failed", shape="HEAD|application/json|",
              ua="curl", wallet="0x" + "b" * 40, fail_reason="payment not valid: invalid_payload", ts=T0 + 10),
        ]
        rep = ap.analyse(rows, now_ts=T0 + 10_000)
        t = rep["totals"]
        self.assertEqual(t["almost_paid_sessions"], 1)
        self.assertEqual(t["with_signed_failed_payment"], 1)
        self.assertEqual(t["almost_paid_callers"], 1)
        self.assertEqual(rep["excluded_rows_by_tag"].get("head"), 1)
        self.assertNotIn("head", json.dumps(rep["sessions"]))

    def test_x402lint_ua_family_excluded_from_sessions_and_signed_failed(self):
        rows = [
            R(client="c:real", ts=T0, ua="node"),
            R(client="c:real", access="payment-required", ua="node", shape="GET||url", ts=T0 + 30),
            R(client="c:lint", ts=T0, ua="x402lint/0.3"),
            R(client="c:lint", access="payment-required", ua="x402lint/0.3", shape="GET||url", ts=T0 + 30),
            R(client="h:lintfail", access="payment-failed", ua="x402-lint", shape="GET||url",
              wallet="0x" + "c" * 40, fail_reason="payment not valid: invalid_payload", ts=T0 + 40),
        ]
        rep = ap.analyse(rows, now_ts=T0 + 10_000)
        t = rep["totals"]
        self.assertEqual(t["almost_paid_sessions"], 1)
        self.assertEqual(t["with_signed_failed_payment"], 0)
        self.assertEqual(t["almost_paid_callers"], 1)
        self.assertEqual(t["after_free_answer"], 1)
        self.assertGreaterEqual(rep["excluded_rows_by_tag"].get("x402lint"), 3)
        blob = json.dumps(rep["sessions"])
        self.assertNotIn("x402lint", blob)
        self.assertNotIn("x402-lint", blob)

    def test_ua_family_and_method_helpers(self):
        self.assertEqual(ap.ua_family("x402lint/0.3 foo"), "x402lint")
        self.assertEqual(ap.ua_family("Mozilla/5.0 (Windows NT 10.0)"), "Mozilla")
        self.assertTrue(ap.is_x402lint_ua("X402Lint"))
        self.assertTrue(ap.is_x402lint_ua("x402_lint/1"))
        self.assertFalse(ap.is_x402lint_ua("Mozilla/5.0"))
        self.assertEqual(ap.request_method({"shape": "HEAD|application/json|url"}), "HEAD")
        self.assertEqual(ap.request_method({"shape": "GET||"}), "GET")
        self.assertEqual(ap.request_method({"shape": "sfm:navigate|al:1|chua:1"}), "")
        self.assertEqual(ap.request_method({"method": "HEAD"}), "HEAD")

    def test_times_are_utc_not_pt(self):
        # 2026-10-10 22:54 UTC is 15:54 in America/Vancouver (PDT). The report must say UTC, not PT.
        ts = int(dt.datetime(2026, 10, 10, 22, 54, tzinfo=dt.timezone.utc).timestamp())
        self.assertEqual(ap.utc_label(ts), "2026-10-10 22:54 UTC")
        self.assertNotIn("PT", ap.utc_label(ts))
        rows = [R(client="c:a", ts=ts - 60), R(client="c:a", access="payment-required", ts=ts, shape="GET||url")]
        rep = ap.analyse(rows, now_ts=ts + 10_000)
        self.assertIn("per_day_utc", rep)
        self.assertNotIn("per_day_pt", rep)
        self.assertEqual(list(rep["per_day_utc"]), ["2026-10-10"])
        sess = [s for s in rep["sessions"] if s["status"] == "almost_paid"]
        self.assertEqual(sess[0]["first_402_utc"], "2026-10-10 22:54 UTC")
        self.assertTrue(all("first_402_pt" not in s for s in rep["sessions"]))
        # a date-only start is midnight UTC, not Vancouver midnight (07:00 UTC that day)
        self.assertEqual(ap.parse_start("2026-10-05"), dt.datetime(2026, 10, 5, 0, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(ap.parse_start("2026-10-05T07:00:00"), dt.datetime(2026, 10, 5, 7, 0, tzinfo=dt.timezone.utc))


if __name__ == "__main__":
    unittest.main()
