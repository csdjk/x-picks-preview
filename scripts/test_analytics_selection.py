"""Offline integration of bounded analytics preferences with existing selection gates."""
import copy
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import ExitStack
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

import batch
import feedback_rules
import regenerate
import test_analytics_model as fixtures
import test_batch_platforms as batch_fixtures
import test_regenerate as regeneration_fixtures
from analytics_report import build_report
from analytics_service import Analytics, selection_context
from visual_review import rank


class AnalyticsSelectionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.moment = fixtures.NOW-timedelta(days=3)
        self.service = Analytics(self.root/"analytics", clock=lambda: self.moment,
                                 launcher=lambda *_: 123, liveness=lambda _: False)
        self.addCleanup(self.service.close)
        baseline_job = self.service.start()
        baseline = build_report(fixtures.collection(fixtures.cohort(1, now=self.moment), now=self.moment),
                                baseline_job["report_id"], now=self.moment)
        self.service.finish(baseline_job["id"], baseline)
        self.moment = fixtures.NOW
        job = self.service.start()
        report = build_report(fixtures.collection(fixtures.cohort(1000, now=self.moment), now=self.moment),
                              job["report_id"], previous_reports=self.service.previous_reports(),
                              policy=self.service.policy(), now=self.moment)
        self.service.finish(job["id"], report)
        self.context = selection_context(self.service.root, at=self.moment)
        self.assertEqual(self.context["weights"]["scope"], {"ai": .95, "game": 1.05})
        self.rules = {**feedback_rules.build_rules([], self.moment), "analytics": self.context}
        self.clock = patch("analytics_service.now", side_effect=lambda: self.moment)
        self.clock.start()
        self.addCleanup(self.clock.stop)

        # Reuse the real media/source audit fixture, then validate both synthetic
        # independent selections through the production manifest gates.
        factory = batch_fixtures.PlatformBatchTests()
        factory.setUp()
        self.addCleanup(factory.doCleanups)
        original = factory.build()[0]
        self.document = copy.deepcopy(original)
        self.document["items"] = []
        for scope, score in (("game", 80.5), ("ai", 81.0)):
            entry = copy.deepcopy(original["items"][0])
            old = entry["url"]
            new = "https://github.com/fixture/" + scope + "-demo"
            entry.update(id=scope+"-selection", scope=scope, score=score, url=new, publish_url=new)
            entry["body"] = entry["body"].replace(old, new)
            entry["xhs"]["body"] = entry["xhs"]["body"].replace(old, new)
            entry["sources"][0]["url"] = new
            entry["repository"].update(url=new, domain=scope)
            self.document["items"].append(entry)
        batch.validate_manifest(self.document)

    def ordered(self, rules):
        values = [(entry, feedback_rules.priority(entry, rules)) for entry in self.document["items"]]
        return [entry["id"] for entry, score in sorted(
            [(entry, score) for entry, score in values if score is not None],
            key=lambda pair: rank(pair[0], pair[1]), reverse=True)]

    def test_learned_preference_changes_order_only_after_gates_without_changing_scores(self):
        before = copy.deepcopy(self.document)
        plain = {**self.rules, "analytics": {}}
        self.assertEqual(self.ordered(plain), ["ai-selection", "game-selection"])
        self.assertEqual(self.ordered(self.rules), ["game-selection", "ai-selection"])
        self.assertEqual(self.document, before)
        batch.validate_manifest(self.document)
        self.assertEqual([entry["score"] for entry in self.document["items"]], [80.5, 81.0])

    def test_explicit_owner_exclusion_wins_over_learned_and_positive_preferences(self):
        rules = copy.deepcopy(self.rules)
        rules["excluded"] = ["game-selection"]
        rules["topic_preferences"] = [{"scope":"game", "topic":feedback_rules.topic_key(
            self.document["items"][0]["topic"]), "priority_delta":5}]
        self.assertIsNone(feedback_rules.priority(self.document["items"][0], rules))
        self.assertEqual(self.ordered(rules), ["ai-selection"])

    def test_learned_boost_cannot_promote_a_below_threshold_score_through_validation(self):
        self.document["items"][0]["score"] = 79.5
        self.assertGreaterEqual(feedback_rules.priority(self.document["items"][0], self.rules), 80)
        with self.assertRaisesRegex(ValueError, "质量分"):
            batch.validate_manifest(self.document)
        self.assertEqual(self.document["items"][0]["score"], 79.5)

    def test_expiry_removes_boost_even_from_an_already_exported_context(self):
        self.moment += timedelta(days=14, seconds=1)
        self.assertEqual(self.ordered(self.rules), ["ai-selection", "game-selection"])
        fresh = selection_context(self.service.root, at=self.moment)
        self.assertEqual(fresh["weights"], {})
        self.assertEqual(fresh["entries"], [])
        for entry in self.document["items"]:
            self.assertEqual(feedback_rules.priority(entry, self.rules), entry["score"])

    def test_regenerator_snapshot_and_research_context_use_identical_private_free_preferences(self):
        harness = regeneration_fixtures.RegenerationTests()
        harness.setUp()
        self.addCleanup(harness.doCleanups)
        actual_research = regenerate.research
        harness.pipeline()
        workspace = self.root/"source-workspace"
        workspace.mkdir()
        sqlite3.connect(workspace/"发布记录.sqlite3").close()
        skill = self.root/"fixture-skill"
        (skill/"scripts").mkdir(parents=True)
        (skill/"SKILL.md").write_text("# Synthetic offline fixture\n", encoding="utf-8")
        for filename in ("discover.py", "pool.py", "noon.py", "schedule.py"):
            (skill/"scripts"/filename).write_text("# Synthetic offline fixture\n", encoding="utf-8")

        def no_external_research(work, *_):
            (work/"selection.json").write_text("{}", encoding="utf-8")

        with ExitStack() as stack:
            stack.enter_context(patch("analytics_service.selection_context", return_value=copy.deepcopy(self.context)))
            stack.enter_context(patch("selection_python.research_python", return_value=Path(sys.executable)))
            # The analytics fixture must not start the real host browser collector.
            stack.enter_context(patch("host_research.acquire_host_evidence", return_value=None))
            stack.enter_context(patch.object(regenerate, "WORKSPACE", workspace))
            stack.enter_context(patch.object(regenerate, "SKILL", skill))
            stack.enter_context(patch("regenerate.shutil.which", return_value=None))
            run = stack.enter_context(patch("regenerate.run_codex", side_effect=no_external_research))
            harness.generate.side_effect = actual_research
            harness.service.start(harness.stamp)
            state = regeneration_fixtures.wait(harness.service, {"ready", "failed"})
            self.assertEqual(state["state"], "ready", state)
            regeneration_fixtures.RegenerationTests.join_workers()
            work = harness.generate.call_args.args[0]
            stored = json.loads((work.parent/"rules.json").read_text(encoding="utf-8"))
            researched = json.loads((work/"feedback-rules.json").read_text(encoding="utf-8"))
            isolated = json.loads((work/"analytics-context.json").read_text(encoding="utf-8"))
            self.assertEqual(stored["analytics"], self.context)
            self.assertEqual(researched["analytics"], stored["analytics"])
            self.assertEqual(isolated, stored["analytics"])
            self.assertEqual(set(isolated), {"version", "revision", "weights", "entries"})
            self.assertTrue(all(set(entry) == {"dimension","value","new_weight","expires_at"}
                                for entry in isolated["entries"]))
            self.assertNotIn("fixture_dev", json.dumps(isolated))
            self.assertNotIn("https://x.com/", json.dumps(isolated))
            run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
