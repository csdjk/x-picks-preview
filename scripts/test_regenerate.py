"""Offline checks for regeneration, publication recovery and duplicate works."""

import copy
import hashlib
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import regenerate as r


def manifest(prefix, when, count=50, version=7):
    items = []
    for index in range(count):
        event = f"{prefix}-{index}"
        number = int(hashlib.sha256(event.encode()).hexdigest()[:12], 16)
        items.append({"id": event, "url": f"https://example.org/works/{event}", "repository": None,
                      "showcase": {"kind": "artwork", "post": f"https://x.com/artist/status/{number}"},
                      "media": {"sha256": hashlib.sha256(event.encode()).hexdigest()}})
    if version >= 7:
        for item in items:
            item["xhs"] = {"title": "这个画面有新发现！", "body": "动作一变，效果也跟着变！", "tags": []}
            item["media"]["ai_generated"] = False
    return {"version": version, "date": when.date().isoformat(), "updated_at": when.isoformat(), "items": items}


def wait(service, states):
    end = time.monotonic() + 4
    while time.monotonic() < end:
        state = service.status()
        if state["state"] in states:
            return state
        time.sleep(.015)
    raise AssertionError(service.status())


class RegenerationTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.addCleanup(self.join_workers)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.directory = self.root / "x-picks-regeneration"
        now = datetime.now(r.BEIJING)
        self.base = manifest("first", now - timedelta(minutes=10), count=20, version=6)
        self.new = manifest("next", now)
        self.stamp = self.base["updated_at"]
        self.remote = (self.base, {"removed": [], "sha256": "a" * 64})
        self.installed = []
        self.service = r.Regenerator(self.directory, self.installed.append)

    @staticmethod
    def join_workers():
        # A terminal state is visible before the worker releases its Windows file lease.
        for thread in threading.enumerate():
            if thread.name == "x-picks-generation":
                thread.join(4)

    def mock(self, name, **kwargs):
        return self.stack.enter_context(patch(name, **kwargs))

    def pipeline(self):
        self.mock("regenerate.current_site", side_effect=lambda: self.remote)
        self.mock("regenerate.history_for", side_effect=lambda _dir, batch, *_: set().union(
            *(r.identities(item) for item in batch["items"])))
        self.mock("regenerate.feedback_rules.fetch_records", return_value=[])
        self.mock("regenerate.feedback_rules.build_rules", return_value={"excluded": []})
        def research(work, *_):
            work.mkdir(exist_ok=True)
            (work / "selection.json").write_text("{}", encoding="utf-8")
        self.generate = self.mock("regenerate.research", side_effect=research)
        def step(command, cwd, log, *args, **kwargs):
            if "build" in command:
                (cwd / "verified.zip").write_bytes(b"host rebuilt archive")
        self.steps = self.mock("regenerate.run_step", side_effect=step)
        self.mock("regenerate.validate_archive", return_value=self.new)
        def deploy(archive, **_):
            self.remote = (self.new, {"removed": [], "sha256": r.digest(archive)})
        self.deploy = self.mock("regenerate.publish_pages.deploy", side_effect=deploy)

    def test_double_click_two_instances_and_completed_replay(self):
        self.pipeline()
        entered = threading.Event()
        finish = threading.Event()
        original = self.generate.side_effect
        def slow(*args):
            entered.set()
            self.assertTrue(finish.wait(3))
            original(*args)
        self.generate.side_effect = slow
        first = self.service.start(self.stamp)
        self.assertTrue(entered.wait(2))
        other = r.Regenerator(self.directory, self.installed.append)
        self.assertEqual(other.start(self.stamp)["job_id"], first["job_id"])
        finish.set()
        result = wait(other, {"ready"})
        self.assertEqual(result["edition"], self.new["updated_at"])
        self.assertEqual(r.Regenerator(self.directory, self.installed.append).start(self.stamp), result)
        self.assertEqual(self.installed[0].parent, self.root)
        self.assertRegex(self.installed[0].name, r"^x-picks-\d{4}-\d{2}-\d{2}-manual-[a-f0-9]+\.zip$")
        self.assertEqual(self.generate.call_count, 1)
        self.assertEqual(self.deploy.call_count, 1)
        self.assertEqual(self.deploy.call_args.kwargs["expected_count"], 50)
        self.assertTrue(any("check_copy.py" in str(c) for c in self.steps.call_args_list))
        self.assertTrue(any("check_order.py" in str(c) for c in self.steps.call_args_list))

    def test_retry_after_generation_failure(self):
        self.pipeline()
        original = self.generate.side_effect
        self.generate.side_effect = RuntimeError("找不到原片")
        failed = self.service.start(self.stamp)
        self.assertIn("原片", wait(self.service, {"failed"})["message"])
        self.assertFalse(self.installed)
        self.deploy.assert_not_called()
        self.generate.side_effect = original
        self.assertNotEqual(failed["job_id"], self.service.start(self.stamp)["job_id"])
        wait(self.service, {"ready"})

    def test_older_screen_and_authoritative_batch_both_excluded(self):
        self.pipeline()
        old = manifest("older-screen", datetime.now(r.BEIJING) - timedelta(hours=2))
        self.mock("regenerate.local_editions", return_value=[(self.root / "old.zip", old)])
        self.service.start(old["updated_at"])
        self.assertEqual(wait(self.service, {"ready"})["edition"], self.new["updated_at"])
        excluded = self.generate.call_args.args[2]
        self.assertIn(("event", old["items"][0]["id"]), excluded)
        self.assertIn(("event", self.base["items"][0]["id"]), excluded)
        self.assertEqual(self.service.start(self.stamp)["state"], "ready")
        self.generate.assert_called_once()

    def test_missing_old_screen_restores_current_release_without_research(self):
        self.pipeline()
        path = self.root / "restored.zip"
        path.write_bytes(b"verified existing package")
        restore = self.mock("regenerate.restore_public_archive", return_value=path)
        self.mock("regenerate.published_manifests", return_value=[])
        old = (datetime.now(r.BEIJING) - timedelta(days=2)).isoformat()
        self.service.start(old)
        state = wait(self.service, {"ready"})
        self.assertEqual(state["edition"], self.stamp)
        self.assertEqual(self.installed[0].read_bytes(), path.read_bytes())
        restore.assert_called_once()
        self.generate.assert_not_called()
        self.deploy.assert_not_called()

    def test_public_restore_checks_release_sha_and_preserves_removals(self):
        entries = [{"id": name, "url": "", "body": "测试正文", "title": "本地测试", "topic": "AI", "scope": "ai",
                    "media": None, "original": True, "score": 84} for name in ("keep", "removed")]
        full = {**self.base, "version": 1, "items": entries}
        known = self.root / f"x-picks-{full['date']}-existing.zip"
        r.create_archive(known, full, {})
        sha = r.digest(known)
        expected = r.project_batch(full, ["removed"])
        job = self.root / "restore-test"
        job.mkdir()
        io = self.mock("regenerate.requests.get")
        restored = r.restore_public_archive(self.root, job, expected, {"sha256": sha, "removed": ["removed"]})
        self.assertEqual(r.validate_archive(restored), expected)
        io.assert_not_called()
        payload = known.read_bytes()
        known.unlink()
        response = io.return_value.__enter__.return_value
        response.iter_content.return_value = [payload]
        restored = r.restore_public_archive(self.root, job, full, {"sha256": sha, "removed": []})
        self.assertEqual(r.validate_archive(restored), full)
        response.iter_content.return_value = [payload + b"corruption"]
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            r.restore_public_archive(self.root, job, full, {"sha256": sha, "removed": []})

    def test_authoritative_edition_changes_during_research(self):
        self.pipeline()
        original = self.generate.side_effect
        def replace_site(*args):
            original(*args)
            self.remote = (manifest("concurrent", datetime.now(r.BEIJING)), self.remote[1])
        self.generate.side_effect = replace_site
        self.service.start(self.stamp)
        self.assertIn("刷新", wait(self.service, {"failed"})["message"])
        self.deploy.assert_not_called()
        self.assertFalse(self.installed)

    def test_unverified_file_and_late_removal_never_publish(self):
        self.pipeline()
        def fake_step(command, *_, **kwargs):
            if "build" in command:
                raise ValueError("候选或原片未核验")
        self.steps.side_effect = fake_step
        self.service.start(self.stamp)
        self.assertIn("未核验", wait(self.service, {"failed"})["message"])
        self.assertFalse(self.installed)
        self.deploy.assert_not_called()
        def removed_step(command, folder, *_, **kwargs):
            if "build" in command:
                (folder / "verified.zip").write_bytes(b"host rebuilt archive")
            if any("check_order.py" in str(s) for s in command):
                self.remote[1]["removed"] = [self.new["items"][3]["id"]]
        self.steps.side_effect = removed_step
        self.service.start(self.stamp)
        self.assertIn("移除", wait(self.service, {"failed"})["message"])
        self.deploy.assert_not_called()

    def test_repairs_copy_in_place_then_rebuilds_all_fifty(self):
        self.pipeline()
        original = self.steps.side_effect
        copy_attempts = []
        def fail_first_copy(command, folder, log, label, **kw):
            if any("check_copy.py" in str(s) for s in command):
                copy_attempts.append(log)
                if len(copy_attempts) == 1:
                    raise r.RevisionNeeded("文案校验未通过", "next-4: 该行过长")
            original(command, folder, log, label, **kw)
        self.steps.side_effect = fail_first_copy
        repair = self.mock("regenerate.revise")
        self.service.start(self.stamp)
        wait(self.service, {"ready"})
        self.assertEqual(self.generate.call_args.args[0], repair.call_args.args[0])
        self.assertIn("next-4", repair.call_args.args[2].diagnostic)
        self.assertEqual(len(copy_attempts), 2)
        self.deploy.assert_called_once()

    def test_repair_budget_and_infrastructure_failures(self):
        self.pipeline()
        self.steps.side_effect = r.RevisionNeeded("候选未通过", "缺少明确看点")
        repair = self.mock("regenerate.revise")
        self.service.start(self.stamp)
        self.assertIn("两次", wait(self.service, {"failed"})["message"])
        self.assertEqual(repair.call_count, 2)
        self.steps.side_effect = RuntimeError("网络连接失败")
        self.service.start(self.stamp)
        self.assertIn("网络", wait(self.service, {"failed"})["message"])
        self.assertEqual(repair.call_count, 2)
        self.deploy.assert_not_called()

    def test_published_job_recovers_install_without_second_dispatch(self):
        self.pipeline()
        def fail_then_install(archive):
            self.installed.append(archive)
            if len(self.installed) == 1:
                raise OSError("本机预览暂不可写")
        self.service.on_ready = fail_then_install
        first = self.service.start(self.stamp)
        self.assertEqual(wait(self.service, {"failed"})["phase"], "install")
        recovered = r.Regenerator(self.directory, self.installed.append)
        self.assertEqual(first["job_id"], recovered.start(self.stamp)["job_id"])
        wait(recovered, {"ready"})
        self.assertEqual(self.installed[0], self.installed[1])
        self.deploy.assert_called_once()
        self.generate.assert_called_once()

    def test_restarted_interrupted_research_does_not_publish_or_repeat(self):
        with self.service.db() as db:
            db.execute("INSERT INTO jobs(job_id,base_edition,state,phase) VALUES (?,?,'running','research')",
                       ("1" * 32, self.stamp))
        restarted = r.Regenerator(self.directory, self.installed.append)
        self.assertIn("中断", wait(restarted, {"failed"})["message"])
        self.assertFalse(self.installed)

    def test_requires_fifty_new_items_after_twenty_item_history(self):
        self.assertEqual(len(self.base["items"]), 20)
        r.check_new(self.new, set(), [], self.stamp)
        for count in (20, 49, 51):
            incomplete = copy.deepcopy(self.new)
            incomplete["items"] = (incomplete["items"] + [incomplete["items"][0]])[:count]
            with self.subTest(count=count), self.assertRaisesRegex(ValueError, "50"):
                r.check_new(incomplete, set(), [], self.stamp)

    def test_new_runs_require_v7_even_though_v6_history_is_retained(self):
        self.assertEqual(self.base["version"], 6)
        old_format = copy.deepcopy(self.new)
        old_format["version"] = 6
        with self.assertRaisesRegex(ValueError, "v7"):
            r.check_new(old_format, set(), set(), self.stamp)

    def test_overlapping_identity_history_and_intra_batch(self):
        first = self.base["items"][0]
        first["repository"] = {"url": "https://github.com/Acme/Glow"}
        first["media"]["preview_video"] = "media/" + "f" * 64 + ".mp4"
        history = r.identities(first)
        for patch_item in ({"id": first["id"]},
                           {"url": first["url"] + "?utm_source=x"},
                           {"showcase": {"kind": "artwork", "post": first["showcase"]["post"].replace("x.com/artist", "twitter.com/other")}},
                           {"repository": {"url": "https://github.com/acme/glow/"}},
                           {"media": {"sha256": "f" * 64}}):
            batch = copy.deepcopy(self.new)
            batch["items"][0].update(patch_item)
            with self.subTest(patch_item=patch_item), self.assertRaises(ValueError):
                r.check_new(batch, history, [], self.stamp)
        batch = copy.deepcopy(self.new)
        batch["items"][-1]["media"] = batch["items"][0]["media"]
        with self.assertRaises(ValueError):
            r.check_new(batch, set(), [], self.stamp)
        self.new['items'][0].update(media=None, showcase={'kind': 'analysis'})
        r.check_new(self.new, history, [], self.stamp)
        self.assertFalse(r.project_key("https://github.com/Alice"))
        self.assertFalse(r.project_key("https://00gamedevs.com/en/"))




class ResearchToolsTests(unittest.TestCase):
    def test_research_brief_and_copied_tools_support_dual_platform_batches(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace, skill, job, work = (root / name for name in ("workspace", "skill", "job", "work"))
            workspace.mkdir()
            (skill / "scripts").mkdir(parents=True)
            job.mkdir()
            sqlite3.connect(workspace / "发布记录.sqlite3").close()
            (skill / "SKILL.md").write_text("# 本轮采集要求", encoding="utf-8")
            for name in ("discover.py", "pool.py", "noon.py", "schedule.py"):
                (skill / "scripts" / name).write_text("# copied fixture\n", encoding="utf-8")
            prompts = []

            def deliver(directory, log, python, prompt):
                prompts.append(prompt)
                (directory / "selection.json").write_text("{}", encoding="utf-8")

            with patch.object(r, "WORKSPACE", workspace), patch.object(r, "SKILL", skill), \
                 patch("selection_python.research_python", return_value=Path(sys.executable)), \
                 patch("host_research.acquire_host_evidence"), \
                 patch.object(r, "run_codex", side_effect=deliver):
                r.research(work, job, {("event", "old-work")}, {})
            brief = prompts[0]
            for required in ("50", "xhs={title,body,tags}", "media.ai_generated", "UTF-16", "1000", "GitHub", "全程只备稿，不发布"):
                self.assertIn(required, brief)
            for required in ("本任务独立的临时 Ego Space", "记录其 spaceId", "finish({keep: []})",
                             "不得凭名称或遍历结果清理其他 Space", "handOff", "当前任务仍未完成"):
                self.assertIn(required, brief)
            self.assertNotIn("不新开用户可见的 Space", brief)
            self.assertNotIn("复用既有选题专用 Ego 后台页", brief)
            tools = work / ".selection-tools" / "project"
            code = (
                "import sys\n"
                "sys.path.insert(0, " + repr(str(tools)) + ")\n"
                "import batch, platform_copy, feedback_rules, visual_review, media_identity\n"
                "assert batch.DAILY_TARGET == 50\n"
                "assert str(batch.__file__).startswith(" + repr(str(tools)) + ")\n"
            )
            imported = subprocess.run([sys.executable, "-B", "-I", "-c", code], cwd=work, capture_output=True, text=True)
            self.assertEqual(imported.returncode, 0, imported.stderr)


if __name__ == "__main__":
    unittest.main()
