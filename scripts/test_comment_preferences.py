"""Synthetic owner-feedback tests: no network or social actions."""
import copy
from contextlib import closing
import json
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import comment_preferences as prefs

AT = datetime(2026, 12, 10, 14, 0, tzinfo=timezone(timedelta(hours=8)))
EVENT = "hand-contact-demo"
POST = "https://x.com/fixture_author/status/2130000000000000001"


def rules(**changes):
    result = {"as_of": AT.isoformat(), "window_days": 30, "likes": [],
              "excluded": [EVENT], "topic_preferences": [
                  {"scope": "game", "topic": "角色动画", "likes": 1, "dislikes": 3, "priority_delta": -4}]}
    result.update(changes)
    return result


def vote(value=-1):
    return {"id": EVENT, "value": value, "scope": "game", "topic": "角色动画",
            "date": AT.date().isoformat(), "updated_at": AT.isoformat()}


def ledger(workspace, events=None):
    path = workspace / "发布记录.sqlite3"
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE pick_observations(id INTEGER PRIMARY KEY,event TEXT,observed TEXT,url TEXT,status TEXT,data TEXT)")
        for event, urls in (events or {EVENT: [POST]}).items():
            for url in urls:
                db.execute("INSERT INTO pick_observations(event,url,data) VALUES (?,?,?)",
                           (event, "https://example.invalid/project",
                            json.dumps({"post": url, "work_match": {"post": url}}, ensure_ascii=False)))
        db.commit()
    return path


class PreferencesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="comments-preferences-")
        self.workspace = Path(self.temp.name)
        self.root = self.workspace / "private-comments"
        self.root.mkdir()
        self.fallback = self.workspace / "Temp" / "x-picks-feedback-rules.json"
        self.fallback.parent.mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def read(self, **kw):
        return prefs.load_preferences(root=self.root, workspace=self.workspace, at=AT, **kw)

    def write_cache(self, value=None):
        cache = {"version": 1, "rules": rules() if value is None else value, "source_map": {EVENT: [POST]}}
        (self.root / "preferences-cache.json").write_text(json.dumps(cache), encoding="utf-8")

    @patch.object(prefs, "fetch_records", return_value=[vote()])
    def test_fresh_owner_dislike_maps_to_verified_original_post(self, fetch):
        ledger(self.workspace)
        result = self.read()
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["preferences"]["excluded"], [EVENT])
        self.assertEqual(result["preferences"]["excluded_sources"], [POST])
        fetch.assert_called_once_with(self.workspace, AT)
        self.assertTrue((self.root / "preferences-cache.json").is_file())
        self.assertFalse((self.workspace / "x-picks-preview").exists())

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError("private token error"))
    def test_network_failure_keeps_valid_exclusions_and_reports_fallback(self, _):
        ledger(self.workspace)
        self.write_cache()
        before = json.loads((self.root / "preferences-cache.json").read_text())
        result = self.read()
        self.assertEqual(result["status"], "cached")
        self.assertEqual(result["preferences"]["excluded_sources"], [POST])
        self.assertEqual(result["preferences"]["topic_preferences"], before["rules"]["topic_preferences"])
        self.assertIn("沿用", result["warnings"][0])
        self.assertNotIn("private token", str(result))

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError())
    def test_latest_valid_cache_wins_but_invalid_future_cache_does_not(self, _):
        ledger(self.workspace)
        self.write_cache(rules(as_of=(AT - timedelta(days=1)).isoformat()))
        self.fallback.write_text(json.dumps(rules(as_of=AT.isoformat())), encoding="utf-8")
        regen = self.workspace / "Temp" / "x-picks-regeneration" / ("a" * 32)
        regen.mkdir(parents=True)
        (regen / "rules.json").write_text(json.dumps(rules(excluded=[], as_of=(AT+timedelta(days=5)).isoformat())), encoding="utf-8")
        result = self.read()
        self.assertEqual(result["preferences"]["as_of"], AT.isoformat())
        self.assertEqual(result["preferences"]["excluded"], [EVENT])

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError())
    def test_regeneration_rules_are_accepted_as_existing_fallback(self, _):
        ledger(self.workspace)
        regen = self.workspace / "Temp" / "x-picks-regeneration" / ("b" * 32) / "work"
        regen.mkdir(parents=True)
        (regen / "feedback-rules.json").write_text(json.dumps(rules()), encoding="utf-8")
        result = self.read()
        self.assertEqual(result["status"], "cached")
        self.assertEqual(result["preferences"]["excluded_sources"], [POST])

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError())
    def test_no_cache_is_explicitly_unavailable_not_silently_empty_rules(self, _):
        result = self.read()
        self.assertEqual(result["status"], "unavailable")
        self.assertIsNone(result["preferences"])
        self.assertIn("不生成", result["warnings"][0])
        self.assertFalse((self.root / "preferences-cache.json").exists())

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError())
    def test_corrupt_cache_does_not_replace_other_valid_cache(self, _):
        ledger(self.workspace)
        (self.root / "preferences-cache.json").write_text("{bad", encoding="utf-8")
        self.fallback.write_text(json.dumps(rules()), encoding="utf-8")
        result = self.read()
        self.assertEqual(result["status"], "cached")
        self.assertEqual(result["preferences"]["excluded_sources"], [POST])

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError())
    def test_ledger_failure_retains_verified_mapping(self, _):
        self.write_cache()
        result = self.read()
        self.assertEqual(result["preferences"]["excluded_sources"], [POST])
        self.assertIn("映射", " ".join(result["warnings"]))

    @patch.object(prefs, "fetch_records", side_effect=RuntimeError())
    def test_missing_map_and_failed_ledger_block_new_drafting_without_reset(self, _):
        self.fallback.write_text(json.dumps(rules()), encoding="utf-8")
        result = self.read()
        self.assertIsNone(result["preferences"])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(json.loads(self.fallback.read_text())["excluded"], [EVENT])

    @patch.object(prefs, "fetch_records", return_value=[vote(0)])
    def test_successful_revocation_can_remove_prior_dislike(self, _):
        self.write_cache()
        result = self.read()
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["preferences"]["excluded"], [])
        self.assertEqual(result["preferences"]["excluded_sources"], [])
        cached = json.loads((self.root / "preferences-cache.json").read_text())
        self.assertEqual(cached["rules"]["excluded"], [])

    @patch.object(prefs, "fetch_records", return_value=[vote()])
    @patch.object(prefs, "atomic_json", side_effect=OSError("read-only disk"))
    def test_write_failure_does_not_discard_retrieved_rules_or_existing_file(self, _, __):
        ledger(self.workspace)
        self.write_cache()
        before = (self.root / "preferences-cache.json").read_bytes()
        result = self.read()
        self.assertEqual(result["preferences"]["excluded_sources"], [POST])
        self.assertIn("缓存未保存", " ".join(result["warnings"]))
        self.assertEqual((self.root / "preferences-cache.json").read_bytes(), before)

    def test_invalid_cache_weights_and_ids_are_rejected(self):
        cases = [rules(excluded=["../bad"]), rules(window_days=90), rules(as_of="2026-12-10"),
                 rules(topic_preferences=[{**rules()["topic_preferences"][0], "priority_delta": 99}]),
                 rules(topic_preferences=[{**rules()["topic_preferences"][0], "likes": True}])]
        for value in cases:
            with self.subTest(value=value):
                with self.assertRaises((ValueError, TypeError, AttributeError)):
                    prefs.validate_rules(value, AT)

    def test_public_repo_cannot_be_cache_root(self):
        with patch.object(prefs, "fetch_records") as fetch:
            with self.assertRaises(ValueError):
                prefs.load_preferences(root=prefs.PROJECT / "site", workspace=self.workspace, at=AT)
        fetch.assert_not_called()


class MappingTests(unittest.TestCase):
    def test_readonly_mapping_reads_actual_post_fields_and_deduplicates(self):
        with tempfile.TemporaryDirectory(prefix="comments-ledger-") as directory:
            workspace = Path(directory)
            path = ledger(workspace, {EVENT: [POST, POST + "?s=20"]})
            before = path.read_bytes()
            mapped = prefs.map_event_sources(workspace, [EVENT])
            self.assertEqual(mapped, {EVENT: [POST]})
            self.assertEqual(path.read_bytes(), before)

    def test_untrusted_domain_or_project_homepage_never_becomes_comment_target(self):
        with tempfile.TemporaryDirectory(prefix="comments-ledger-") as directory:
            workspace = Path(directory)
            ledger(workspace, {EVENT: ["https://github.com/example/repo", POST.replace("x.com/", "x.com.evil.invalid/")]})
            self.assertEqual(prefs.map_event_sources(workspace, [EVENT]), {EVENT: []})

    def test_xhs_mapping_drops_expiring_token_and_unrelated_profile(self):
        url = "https://www.xiaohongshu.com/discovery/item/694dfda90000000020000001?xsec_token=secret"
        self.assertEqual(prefs._source(url), "https://www.xiaohongshu.com/explore/694dfda90000000020000001")
        self.assertIsNone(prefs._source("https://www.xiaohongshu.com/user/profile/694dfda90000000020000001"))


if __name__ == "__main__":
    unittest.main()
