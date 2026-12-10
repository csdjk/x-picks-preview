"""Recovery invariants for private analytics reports and reversible preferences."""
import copy
import json
import sqlite3
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from analytics_service import Analytics
from test_analytics_model import NOW


class AnalyticsRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.moment = NOW
        self.service = self.open_service()

    def open_service(self):
        return Analytics(self.root, clock=lambda: self.moment,
                         launcher=lambda *_: 123, liveness=lambda _: False)

    def tearDown(self):
        self.service.close()
        self.tmp.cleanup()

    def report(self, job, changes=()):
        return {
            "version": 1, "privacy": "local_only", "id": job["report_id"],
            "created_at": self.moment.isoformat(), "title": "Synthetic recovery report",
            "period": {"start": (self.moment-timedelta(days=28)).isoformat(),
                       "end": self.moment.isoformat()},
            "account": {"platform": "x", "handle": "fixture_dev"},
            "status": "baseline", "summary": "Synthetic verified report",
            "coverage": {}, "metrics": [], "highlights": [], "rankings": [],
            "hypotheses": [], "strategy_changes": copy.deepcopy(list(changes)),
            "validation": [], "sources": [], "limitations": [], "comparisons": [], "posts": [],
        }

    def complete(self, changes=()):
        job = self.service.start()
        report = self.report(job, changes)
        self.service.finish(job["id"], report)
        return job, report

    def change(self, support, *, dimension="scope", value="ai", before=1.0, after=1.05):
        return {
            "dimension": dimension, "value": value, "previous_weight": before, "new_weight": after,
            "expires_at": (self.moment+timedelta(days=14)).isoformat(),
            "supporting_report": support, "group_n": 5, "control_n": 5,
            "evidence": ["https://x.com/fixture_dev/status/123"],
            "reason": "Synthetic evidence for storage and rollback tests only",
        }

    def test_export_failure_keeps_authoritative_report_and_policy_readable(self):
        baseline, _ = self.complete()
        self.moment += timedelta(days=3)
        job = self.service.start()
        report = self.report(job, [self.change(baseline["report_id"])])
        with patch("analytics_report.save_report", side_effect=OSError("synthetic full disk")):
            self.service.finish(job["id"], report)
            self.assertEqual(self.service.status()["job"]["state"], "ready")
            self.assertEqual(self.service.report(job["report_id"])["summary"], report["summary"])
            self.assertEqual(self.service.policy()["weights"]["scope"]["ai"], 1.05)
        self.assertFalse((self.service.reports/(job["report_id"]+".json")).exists())
        reopened = self.open_service()
        try:
            restored = reopened.report(job["report_id"])
            self.assertEqual(restored["summary"], report["summary"])
            self.assertEqual(restored["strategy_changes"][0]["new_weight"], 1.05)
            exported = json.loads((reopened.reports/(job["report_id"]+".json")).read_text(encoding="utf-8"))
            self.assertEqual(exported["summary"], report["summary"])
        finally:
            reopened.close()

    def test_database_commit_failure_rolls_back_job_index_and_policy_before_export(self):
        baseline, _ = self.complete()
        self.moment += timedelta(days=3)
        job = self.service.start()
        report = self.report(job, [self.change(baseline["report_id"])])
        original_connect = sqlite3.connect

        class CommitFails:
            def __init__(self, *args, **kwargs):
                self.connection = original_connect(*args, **kwargs)

            def __getattr__(self, key):
                return getattr(self.connection, key)

            def commit(self):
                raise sqlite3.OperationalError("synthetic commit failure")

        with patch("analytics_service.sqlite3.connect", side_effect=CommitFails):
            with self.assertRaises(sqlite3.OperationalError):
                self.service.finish(job["id"], report)
        self.assertEqual(self.service.job(job["id"])["state"], "queued")
        self.assertEqual(self.service.policy()["weights"], {})
        self.assertEqual(len(self.service.report_list()["items"]), 1)
        with self.service.transaction() as db:
            self.assertIsNone(self.service.get(db, job["report_id"], "report_data"))
        self.assertFalse((self.service.reports/(job["report_id"]+".json")).exists())
        self.service.fail(job["id"], "Synthetic retryable failure")
        self.assertEqual(self.service.status()["job"]["state"], "failed")
        self.assertEqual(self.service.report(job["report_id"])["summary"], "Synthetic retryable failure")

    def test_malformed_or_stale_exports_are_rebuilt_from_database(self):
        job, report = self.complete()
        path = self.service.reports/(job["report_id"]+".json")
        markdown = path.with_suffix(".md")
        for damaged in ("{broken", json.dumps({**report, "summary": "stale export"})):
            with self.subTest(damaged=damaged[:30]):
                path.write_text(damaged, encoding="utf-8")
                markdown.write_text("stale markdown", encoding="utf-8")
                restored = self.service.report(job["report_id"])
                self.assertEqual(restored["summary"], report["summary"])
                self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["summary"], report["summary"])
                self.assertIn(report["summary"], markdown.read_text(encoding="utf-8"))

    def test_two_rollbacks_restore_each_previous_revision_and_reject_stale_action(self):
        baseline, _ = self.complete()
        self.moment += timedelta(days=3)
        first, _ = self.complete([self.change(baseline["report_id"])])
        first_revision = self.service.status()["active_strategy"]["revision"]
        self.moment += timedelta(days=3)
        second, _ = self.complete([self.change(first["report_id"], before=1.05, after=1.10)])
        second_revision = self.service.status()["active_strategy"]["revision"]
        self.service.rollback(second_revision)
        current = self.service.status()["active_strategy"]
        self.assertEqual(current["report_id"], first["report_id"])
        self.assertNotIn(current["revision"], {first_revision, second_revision})
        self.assertEqual(self.service.policy()["weights"]["scope"]["ai"], 1.05)
        self.assertFalse(self.service.report(second["report_id"])["strategy_changes"][0]["active"])
        with self.assertRaises(RuntimeError):
            self.service.rollback(first_revision)
        self.service.rollback(current["revision"])
        self.assertEqual(self.service.policy()["weights"], {})
        self.assertIsNone(self.service.status()["active_strategy"])
        self.assertEqual(set(self.service.policy()["rolled_back_reports"]),
                         {first["report_id"], second["report_id"]})

    def test_previous_dimension_remains_active_when_another_dimension_changes(self):
        baseline, _ = self.complete()
        self.moment += timedelta(days=3)
        first, _ = self.complete([self.change(baseline["report_id"])])
        self.moment += timedelta(days=3)
        second, _ = self.complete([self.change(first["report_id"], dimension="media_type", value="video")])
        self.assertEqual(self.service.policy()["weights"], {"scope": {"ai": 1.05}, "media_type": {"video": 1.05}})
        self.assertTrue(self.service.report(first["report_id"])["strategy_changes"][0]["active"])
        self.assertTrue(self.service.report(second["report_id"])["strategy_changes"][0]["active"])
        self.moment += timedelta(days=12)
        self.assertNotIn("scope", self.service.policy()["weights"])
        self.assertFalse(self.service.report(first["report_id"])["strategy_changes"][0]["active"])
        self.assertTrue(self.service.report(second["report_id"])["strategy_changes"][0]["active"])


if __name__ == "__main__":
    unittest.main()
