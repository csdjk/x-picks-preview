"""Real child-process checks for checkpoint leases; no Codex or browser is launched."""
import subprocess
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from datetime import datetime
import research_worker as worker
import regenerate
from unittest.mock import patch

class ResearchLeaseTests(unittest.TestCase):
    def test_surviving_child_prevents_second_writer_and_releases_for_resume(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "work"
            work.mkdir()
            marker, release = work / "entered", work / "release"
            code = (
                "from pathlib import Path; import time\n"
                f"p=Path({str(work)!r}); (p/'entered').write_text('first')\n"
                "limit=time.monotonic()+8\n"
                "while not (p/'release').exists() and time.monotonic()<limit: time.sleep(.02)\n"
                "(p/'checkpoint').write_text('kept')\n")
            command = [sys.executable, "-X", "utf8", worker.__file__, str(work), sys.executable, "-c", code]
            child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                limit = time.monotonic() + 5
                while not marker.exists() and time.monotonic() < limit:
                    time.sleep(.02)
                self.assertTrue(marker.exists())
                second = subprocess.run(
                    [sys.executable, "-X", "utf8", worker.__file__, str(work), sys.executable,
                     "-c", "from pathlib import Path; Path('checkpoint').write_text('overwritten')"],
                    input=b"", capture_output=True, timeout=5)
                self.assertEqual(second.returncode, 75, second.stderr)
                self.assertFalse((work / "checkpoint").exists())
            finally:
                release.write_text("continue")
                out, error = child.communicate(timeout=10)
                self.assertEqual(child.returncode, 0, error)
            self.assertEqual((work / "checkpoint").read_text(), "kept")
            resumed = subprocess.run(
                [sys.executable, "-X", "utf8", worker.__file__, str(work), sys.executable,
                 "-c", "from pathlib import Path; assert Path('checkpoint').read_text()=='kept'; Path('done').touch()"],
                input=b"", capture_output=True, timeout=5)
            self.assertEqual(resumed.returncode, 0, resumed.stderr)
            self.assertTrue((work / "done").exists())

    def test_timed_out_child_releases_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "work"
            work.mkdir()
            self.assertEqual(worker.run(work, [sys.executable, "-c", "import time; time.sleep(5)"], b"", timeout=.15), 124)
            with worker.lease(work.parent / "research.lock") as available:
                self.assertTrue(available)


class ResearchBudgetTests(unittest.TestCase):
    def test_remaining_budget_is_passed_to_wrapper_and_outer_cleanup_grace(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            work = folder / "work"
            work.mkdir()
            (folder / "research-budget.json").write_text(json.dumps({"deadline": 1004.5}), encoding="utf-8")
            with patch.object(regenerate, "find_codex", return_value="codex-for-test"), \
                 patch.object(regenerate.time, "time", return_value=1000), \
                 patch.object(regenerate, "run_step") as step:
                regenerate.run_codex(work, folder / "research.log", Path(sys.executable), "test")
            call = step.call_args
            self.assertIn(str(regenerate.PROJECT / "scripts/research_worker.py"), call.args[0])
            self.assertEqual(float(call.kwargs["env"]["XPICKS_RESEARCH_TIMEOUT"]), 4.5)
            self.assertEqual(call.kwargs["timeout"], 64.5)
            self.assertEqual(call.kwargs["prompt"], "test")

    def test_recovery_and_revision_share_decreasing_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            work = folder / "work"
            work.mkdir()
            (folder / "research-budget.json").write_text(json.dumps({"deadline": 1100}), encoding="utf-8")
            with patch.object(regenerate, "find_codex", return_value="codex-for-test"), \
                 patch.object(regenerate.time, "time", side_effect=[1000, 1060]), \
                 patch.object(regenerate, "run_step") as step:
                regenerate.run_codex(work, folder / "research.log", Path(sys.executable), "research")
                regenerate.run_codex(work, folder / "repair.log", Path(sys.executable), "repair")
            self.assertEqual([float(call.kwargs["env"]["XPICKS_RESEARCH_TIMEOUT"]) for call in step.call_args_list],
                             [100, 40])
            self.assertEqual(json.loads((folder / "research-budget.json").read_text())["deadline"], 1100)

    def test_exhausted_budget_never_starts_another_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            work = folder / "work"
            work.mkdir()
            for deadline in (999, 1000, 1000.5, 1001):
                (folder / "research-budget.json").write_text(json.dumps({"deadline": deadline}), encoding="utf-8")
                with self.subTest(deadline=deadline), \
                     patch.object(regenerate, "find_codex", return_value="codex-for-test"), \
                     patch.object(regenerate.time, "time", return_value=1000), \
                     patch.object(regenerate, "run_step") as step:
                    with self.assertRaisesRegex(ValueError, "时限"):
                        regenerate.run_codex(work, folder / "research.log", Path(sys.executable), "test")
                    step.assert_not_called()

    def test_remaining_budget_is_capped_at_four_hours(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            work = folder / "work"
            work.mkdir()
            (folder / "research-budget.json").write_text(json.dumps({"deadline": 999999}), encoding="utf-8")
            with patch.object(regenerate, "find_codex", return_value="codex-for-test"), \
                 patch.object(regenerate.time, "time", return_value=1000), \
                 patch.object(regenerate, "run_step") as step:
                regenerate.run_codex(work, folder / "research.log", Path(sys.executable), "test")
            self.assertEqual(float(step.call_args.kwargs["env"]["XPICKS_RESEARCH_TIMEOUT"]), 4*3600)
            self.assertEqual(step.call_args.kwargs["timeout"], 4*3600+60)

    def test_live_child_lease_preserves_budget_before_any_network_or_preparation(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(regenerate.Regenerator, "kick"):
            service = regenerate.Regenerator(Path(tmp) / "jobs", lambda *args: None)
            job = {"job_id": "a"*32, "base_edition": datetime.now(regenerate.BEIJING).isoformat(),
                   "anchor": "", "phase": "research", "sha": "", "source": "manual"}
            folder = service.directory / job["job_id"]
            work = folder / "work"
            work.mkdir(parents=True)
            budget = folder / "research-budget.json"
            original = b'{"deadline":12345,"evidence":"keep"}'
            budget.write_bytes(original)
            (work / "selection.json").write_text("saved checkpoint", encoding="utf-8")
            with worker.lease(folder / "research.lock") as held, \
                 patch.object(regenerate, "current_site", side_effect=AssertionError("network before lease")) as live, \
                 patch.object(regenerate, "research") as research:
                self.assertTrue(held)
                with self.assertRaisesRegex(ValueError, "仍在运行"):
                    service.run_job(job)
                live.assert_not_called()
                research.assert_not_called()
            self.assertEqual(budget.read_bytes(), original)
            self.assertEqual((work / "selection.json").read_text(), "saved checkpoint")

    def test_fresh_budget_is_written_while_holding_research_lease(self):
        class StopBeforeNetwork(RuntimeError):
            pass
        with tempfile.TemporaryDirectory() as tmp, patch.object(regenerate.Regenerator, "kick"):
            service = regenerate.Regenerator(Path(tmp) / "jobs", lambda *args: None)
            job = {"job_id": "b"*32, "base_edition": datetime.now(regenerate.BEIJING).isoformat(),
                   "anchor": "", "phase": "research", "sha": "", "source": "manual"}
            folder = service.directory / job["job_id"]
            actual_save = regenerate.save
            writes = []
            def checked_save(path, data):
                if path.name == "research-budget.json":
                    with worker.lease(folder / "research.lock") as available:
                        self.assertFalse(available, "budget write must hold the child lease")
                    writes.append(data)
                actual_save(path, data)
            with patch.object(regenerate, "save", side_effect=checked_save), \
                 patch.object(regenerate.time, "time", return_value=1000), \
                 patch.object(regenerate, "current_site", side_effect=StopBeforeNetwork):
                with self.assertRaises(StopBeforeNetwork):
                    service.run_job(job)
            self.assertEqual(writes, [{"deadline": 1000 + 4*3600}])

    def test_worker_budget_timeout_is_not_misclassified_as_network_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def timed_out(command, **kwargs):
                kwargs["stdout"].write("研究超时，已保存的候选与素材保留，重试可以继续".encode("utf-8"))
                return subprocess.CompletedProcess(command, 124)
            with patch.object(regenerate.subprocess, "run", side_effect=timed_out):
                with self.assertRaisesRegex(RuntimeError, "研究时限已到") as caught:
                    regenerate.run_step(["fake-child"], root, root / "worker.log", "Codex 选题任务")
            self.assertNotIn("网络", str(caught.exception))
            self.assertFalse(regenerate.resumable_error(caught.exception))

    def test_cli_actually_enforces_remaining_budget_and_keeps_checkpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "work"
            work.mkdir()
            command = [sys.executable, "-X", "utf8", worker.__file__, str(work),
                       sys.executable, "-c",
                       "from pathlib import Path; import time; Path('checkpoint').write_text('kept'); time.sleep(3)"]
            result = subprocess.run(command, input=b"", capture_output=True, timeout=8,
                                    env={**os.environ, "XPICKS_RESEARCH_TIMEOUT": "1.1"})
            self.assertEqual(result.returncode, 124, result.stderr)
            self.assertEqual((work / "checkpoint").read_text(), "kept")
            with worker.lease(work.parent / "research.lock") as available:
                self.assertTrue(available)


if __name__ == "__main__":
    unittest.main()
