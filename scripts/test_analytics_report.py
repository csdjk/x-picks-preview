"""Private report persistence and rendering, using synthetic test evidence."""
import copy
import json
import tempfile
import unittest
from unittest.mock import patch
from datetime import timedelta
from pathlib import Path

from analytics_report import atomic_write, build_report, markdown_report, save_report, load_report, load_reports, PROJECT
from test_analytics_model import NOW, collection


class AnalyticsReportTests(unittest.TestCase):
    def report(self, ident="fixture-report"):
        return build_report(collection(), ident, now=NOW)

    def test_report_contains_nulls_and_measurement_definitions(self):
        report = self.report()
        self.assertEqual(report["privacy"], "local_only")
        self.assertEqual(report["status"], "baseline")
        values = {m["key"]: m["value"] for m in report["metrics"]}
        self.assertIsNone(values["views"])
        self.assertEqual(values["bookmarks"], 0)
        body = markdown_report(report)
        self.assertIn("未读取", body)
        self.assertIn("后台曝光量", body)
        self.assertIn("0", body)

    def test_save_is_idempotent_and_immutable(self):
        with tempfile.TemporaryDirectory() as directory:
            report = self.report()
            paths = save_report(directory, report)
            self.assertEqual(save_report(directory, report), paths)
            self.assertEqual(load_report(directory, report["id"]), report)
            changed = copy.deepcopy(report)
            changed["summary"] = "changed"
            with self.assertRaises(ValueError):
                save_report(directory, changed)
            self.assertEqual(load_report(directory, report["id"])["summary"], report["summary"])

    def test_reports_do_not_expire_with_five_day_selection_history(self):
        with tempfile.TemporaryDirectory() as directory:
            old = self.report("old")
            old["created_at"] = (NOW-timedelta(days=90)).isoformat()
            recent = self.report("recent")
            save_report(directory, old)
            save_report(directory, recent)
            self.assertEqual([r["id"] for r in load_reports(directory)], ["recent", "old"])
            self.assertEqual(len(load_reports(directory, limit=1)), 1)

    def test_repository_and_traversal_destinations_rejected(self):
        with self.assertRaises(ValueError):
            save_report(PROJECT/"site"/"data", self.report())
        with tempfile.TemporaryDirectory() as directory:
            report = self.report()
            report["id"] = "../outside"
            with self.assertRaises(ValueError):
                save_report(directory, report)
            with self.assertRaises(ValueError):
                load_report(directory, "../outside")

    def test_missing_markdown_can_be_recreated_without_mutating_json(self):
        with tempfile.TemporaryDirectory() as directory:
            report = self.report()
            paths = save_report(directory, report)
            before = Path(paths["json"]).read_bytes()
            Path(paths["markdown"]).unlink()
            save_report(directory, report)
            self.assertTrue(Path(paths["markdown"]).is_file())
            self.assertEqual(Path(paths["json"]).read_bytes(), before)

    def test_ai_text_is_separate_and_has_validated_post_links(self):
        report = self.report()
        ident = report["posts"][0]["id"]
        report["ai_analysis"] = {
            "version": 1, "status": "ready", "summary": "这是一条待验证的观察。",
            "observations": [{"text": "保持来源。", "post_ids": [ident]}],
            "hypotheses": [{"text": "小样本假设。", "next_step": "再观察新帖子。", "post_ids": [ident]}],
            "copy_suggestions": [{"post_id": ident, "copy": "先看效果！\n\n<script>alert(1)</script>",
                                  "rationale": "仅调整表达。"}],
        }
        body = markdown_report(report)
        self.assertIn("## AI 解读", body)
        self.assertIn("对应原帖", body)
        self.assertIn("> 先看效果！\n> \n> &lt;script&gt;", body)
        self.assertNotIn("<script>", body)
        self.assertIn("原帖 1", body)

    def test_partial_ai_keeps_valid_analysis_and_only_discloses_rejection_counts(self):
        report = self.report()
        ident = report["posts"][0]["id"]
        report["ai_analysis"] = {
            "status": "ready", "partial": True, "summary": "已保留核验通过的观察。",
            "warning": "部分文案建议含未经核实的链接，已隔离。",
            "observations": [{"text": "这条合法观察仍可查看。", "post_ids": [ident]}],
            "hypotheses": [], "copy_suggestions": [],
            "excluded_items": {"observations": 0, "hypotheses": 1, "copy_suggestions": 2,
                               "rejected_text": "secret discarded content",
                               "rejected_url": "https://unverified.example/private"},
        }
        body = markdown_report(report)
        self.assertIn("部分文案建议含未经核实的链接，已隔离。", body)
        self.assertIn("核验未通过并已隔离：待验证判断 1 条、文案建议 2 条。", body)
        self.assertIn("这条合法观察仍可查看。", body)
        self.assertIn(report["posts"][0]["url"], body)
        self.assertNotIn("secret discarded content", body)
        self.assertNotIn("unverified.example", body)

    def test_failed_analysis_can_still_be_archived(self):
        report = self.report("failed")
        report.update(status="blocked", summary="登录状态待处理。", posts=[], metrics=[], rankings=[], highlights=[],
                      hypotheses=[], strategy_changes=[], ai_analysis={"status":"unavailable", "warning":"没有可用帖子正文。"})
        with tempfile.TemporaryDirectory() as directory:
            save_report(directory, report)
            self.assertEqual(load_report(directory, "failed")["status"], "blocked")
            self.assertIn("没有可用帖子正文", markdown_report(report))

    def test_serialization_failure_leaves_no_committed_report(self):
        report = self.report()
        report["strategy_changes"] = [{"dimension": "scope", "value": "game",
                                      "previous_weight": 1, "new_weight": 1.05}]
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(KeyError):
                save_report(directory, report)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_markdown_storage_failure_leaves_no_json(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch("analytics_report.atomic_write", side_effect=OSError("synthetic full disk")):
                with self.assertRaises(OSError):
                    save_report(directory, self.report())
            self.assertEqual(load_reports(directory), [])
            self.assertFalse((Path(directory)/"fixture-report.json").exists())

    def test_json_storage_failure_is_retryable_as_failure_report(self):
        with tempfile.TemporaryDirectory() as directory:
            def fail_json(path, body):
                if path.suffix == ".json":
                    raise OSError("synthetic JSON storage failure")
                atomic_write(path, body)
            with patch("analytics_report.atomic_write", side_effect=fail_json):
                with self.assertRaises(OSError):
                    save_report(directory, self.report())
            self.assertEqual(load_reports(directory), [])
            self.assertTrue((Path(directory)/"fixture-report.md").exists())
            failed = self.report()
            failed.update(status="failed", summary="Synthetic failure")
            save_report(directory, failed)
            self.assertEqual(load_report(directory, failed["id"])["status"], "failed")
            self.assertIn("Synthetic failure", (Path(directory)/"fixture-report.md").read_text(encoding="utf-8"))

    def test_failed_atomic_rename_cleans_staged_file(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch("analytics_report.os.replace", side_effect=OSError("synthetic rename failure")):
                with self.assertRaises(OSError):
                    atomic_write(Path(directory)/"fixture.json", b"{}")
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_markdown_uses_applied_strategy_state(self):
        report = self.report()
        report["strategy_changes"] = [{"dimension":"scope", "value":"game",
            "previous_weight":1.0, "new_weight":1.05, "reason":"Synthetic independent evidence",
            "expires_at":NOW.isoformat(), "applied":True}]
        self.assertIn("已应用", markdown_report(report))

    def test_malformed_archive_does_not_break_listing(self):
        with tempfile.TemporaryDirectory() as directory:
            save_report(directory, self.report())
            (Path(directory)/"bad.json").write_text("{broken", encoding="utf-8")
            self.assertEqual(len(load_reports(directory)), 1)


if __name__ == "__main__":
    unittest.main()
