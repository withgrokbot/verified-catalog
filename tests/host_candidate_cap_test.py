"""scripts/weekly-crawl/crawl_probe.py: per-host candidate cap and UTC ISO-week rotation of the kept sample.

Run: python3 tests/host_candidate_cap_test.py   (stdlib only; no network; synthetic hosts)
"""
import os
import sys
import unittest

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, os.path.join(ROOT, "scripts", "weekly-crawl"))
import crawl_probe as cp  # noqa: E402


def cand(url, src="cdp-bazaar"):
    n = cp.norm_url(url)
    return {"url": url, "norm": n, "source_list": src, "also": [], "method": "GET", "listing": {}}


class CapHostCandidates(unittest.TestCase):
    def test_under_cap_keeps_all(self):
        cands = [cand(f"https://small.seller-fixture.dev/v{i}") for i in range(10)]
        kept, deferred, stats = cp.cap_host_candidates(cands, cap=10, rotate=(2026, 49))
        self.assertEqual(len(kept), 10)
        self.assertEqual(deferred, [])
        self.assertEqual(stats["capped_hosts"], 0)
        self.assertEqual(stats["deferred"], 0)
        self.assertEqual(stats["rotate"], "2026-W49")

    def test_zero_cap_keeps_all(self):
        cands = [cand(f"https://huge.seller-fixture.dev/v{i}") for i in range(20)]
        kept, deferred, stats = cp.cap_host_candidates(cands, cap=0, rotate=(2026, 49))
        self.assertEqual(len(kept), 20)
        self.assertEqual(deferred, [])
        self.assertEqual(stats["capped_hosts"], 0)

    def test_over_cap_defers_the_rest(self):
        cands = [cand(f"https://agent-data.cap-fixture.workers.dev/item/{i}") for i in range(25)]
        kept, deferred, stats = cp.cap_host_candidates(cands, cap=10, rotate=(2026, 49))
        self.assertEqual(len(kept), 10)
        self.assertEqual(len(deferred), 15)
        self.assertEqual(stats["capped_hosts"], 1)
        self.assertEqual(stats["hosts"]["agent-data.cap-fixture.workers.dev"]["listed"], 25)
        kept_urls = {c["url"] for c in kept}
        def_urls = {c["url"] for c in deferred}
        self.assertEqual(kept_urls & def_urls, set())
        self.assertEqual(kept_urls | def_urls, {c["url"] for c in cands})

    def test_hosts_are_capped_independently(self):
        a = [cand(f"https://a.seller-fixture.dev/v{i}") for i in range(8)]
        b = [cand(f"https://b.seller-fixture.dev/v{i}") for i in range(3)]
        kept, deferred, stats = cp.cap_host_candidates(a + b, cap=5, rotate=(2026, 49))
        self.assertEqual(sum(1 for c in kept if "a.seller-fixture.dev" in c["url"]), 5)
        self.assertEqual(sum(1 for c in kept if "b.seller-fixture.dev" in c["url"]), 3)
        self.assertEqual(len(deferred), 3)
        self.assertEqual(stats["capped_hosts"], 1)

    def test_sample_is_deterministic_for_a_week(self):
        cands = [cand(f"https://rot.seller-fixture.dev/v{i}") for i in range(30)]
        k1, d1, _ = cp.cap_host_candidates(cands, cap=7, rotate=(2026, 49))
        k2, d2, _ = cp.cap_host_candidates(list(reversed(cands)), cap=7, rotate=(2026, 49))
        self.assertEqual([c["url"] for c in k1], [c["url"] for c in k2])
        self.assertEqual({c["url"] for c in d1}, {c["url"] for c in d2})

    def test_sample_rotates_each_iso_week(self):
        cands = [cand(f"https://rot.seller-fixture.dev/v{i}") for i in range(30)]
        k1, _, _ = cp.cap_host_candidates(cands, cap=7, rotate=(2026, 49))
        k2, _, _ = cp.cap_host_candidates(cands, cap=7, rotate=(2026, 50))
        self.assertNotEqual({c["url"] for c in k1}, {c["url"] for c in k2})
        # both weeks still keep a 7-url sample of the same host
        self.assertEqual(len(k1), 7)
        self.assertEqual(len(k2), 7)

    def test_default_rotate_key_uses_utc_iso_week(self):
        import datetime
        from unittest import mock

        # Sunday 19:30 in UTC-5 is already Monday 00:30 UTC, a new ISO week.
        local_sunday = datetime.date(2026, 12, 27)  # 2026-W52
        utc_monday = datetime.datetime(2026, 12, 28, 0, 30, tzinfo=datetime.timezone.utc)  # 2026-W53

        class FakeDate(datetime.date):
            @classmethod
            def today(cls):
                return local_sunday

        class FakeDateTime(datetime.datetime):
            @classmethod
            def now(cls, tz=None):
                if tz is None:
                    return datetime.datetime(2026, 12, 27, 19, 30)
                return utc_monday.astimezone(tz)

        with mock.patch.object(cp.datetime, "date", FakeDate), \
             mock.patch.object(cp.datetime, "datetime", FakeDateTime):
            self.assertEqual(cp.cap_rotate_key(), "2026-W53")
            self.assertEqual(cp.cap_rotate_key((2026, 49)), "2026-W49")

    def test_deferred_receipt_shape(self):
        c = cand("https://rot.seller-fixture.dev/v1")
        rec = cp.deferred_receipt(c, cp.HOST_CAP_REASON)
        self.assertEqual(rec["verdict"], "recheck")
        self.assertEqual(rec["reason"], cp.HOST_CAP_REASON)
        self.assertEqual(rec["norm_url"], c["norm"])
        self.assertEqual(rec["check_type"], "self-checked")
        self.assertEqual(rec["id"], cp.rid(c["norm"]))

    def test_load_candidates_applies_the_cap_before_listed_alts(self):
        import json, tempfile, os
        d = tempfile.mkdtemp()
        items = [{"type": "http", "resource": f"https://many.seller-fixture.dev/v{i}",
                  "accepts": [{"scheme": "exact", "network": "eip155:8453", "asset": "0xusdc", "maxAmountRequired": "1000", "payTo": "0x" + "a1" * 20}]}
                 for i in range(12)]
        with open(os.path.join(d, "cdp_0.json"), "w") as fh: json.dump({"items": items}, fh)
        old, old_cap = cp.CRAWL, cp.HOST_CANDIDATE_CAP
        cp.CRAWL, cp.HOST_CANDIDATE_CAP = d, 5
        try:
            out = cp.load_candidates()
            self.assertEqual(len(out), 5)
            self.assertEqual(cp.LAST_HOST_CAP["deferred"], 7)
            self.assertEqual(cp.LAST_HOST_CAP["capped_hosts"], 1)
            self.assertEqual(len(cp.LAST_HOST_CAP_DEFERRED), 7)
        finally:
            cp.CRAWL, cp.HOST_CANDIDATE_CAP = old, old_cap


class CompactSiteIndex(unittest.TestCase):
    def test_drops_duplicate_wallets_keeps_first(self):
        A = {"network": "eip155:8453", "pay_to": "0x" + "AA" * 20}
        a2 = {"network": "eip155:8453", "pay_to": "0x" + "aa" * 20}
        B = {"network": "eip155:8453", "pay_to": "0x" + "bb" * 20}
        out = cp.compact_site_index({"seller-fixture.dev": [A, a2, B, A]})
        self.assertEqual(len(out["seller-fixture.dev"]), 2)
        self.assertEqual(out["seller-fixture.dev"][0]["pay_to"], A["pay_to"])
        self.assertEqual(out["seller-fixture.dev"][1]["pay_to"], B["pay_to"])


if __name__ == "__main__":
    unittest.main()
