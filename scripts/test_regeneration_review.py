"""Independent offline regressions for three daily slots and safe checkpoint recovery."""
import hashlib
import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import ExitStack
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import regenerate as r
import generation_schedule as schedule
import research_worker


def batch(prefix, when):
    return {"version": 7, "date": when.date().isoformat(), "updated_at": when.isoformat(),
            "items": [{"id": f"{prefix}-{n}", "url": f"https://example.test/{prefix}/{n}",
                       "showcase": {"kind": "artwork", "post": f"https://x.com/artist/status/{1000000+n+(0 if prefix == 'base' else 100)}"},
                       "media": {"sha256": hashlib.sha256(f"{prefix}-{n}".encode()).hexdigest()}}
                      for n in range(50)]}


class RegenerationReviewTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.directory = self.root / "x-picks-regeneration"
        self.stack.enter_context(patch.object(r.Regenerator, "kick"))
        self.installs = []
        self.service = r.Regenerator(self.directory, self.installs.append)
        now = datetime.now(r.BEIJING)
        self.base = batch("base", now - timedelta(minutes=20))
        self.new = batch("next", now)
        self.remote = (self.base, {"sha256": "a"*64, "removed": []})
        self.stack.enter_context(patch.object(r, "checked_slot", side_effect=lambda value:
            schedule.checked_slot(value, now=now.replace(hour=23, minute=59, second=0, microsecond=0))))

    def mock(self, target, **kwargs):
        return self.stack.enter_context(patch(target, **kwargs))

    def pipeline(self):
        self.mock("regenerate.current_site", side_effect=lambda: self.remote)
        self.mock("regenerate.history_for", side_effect=lambda directory, current, *args:
                  set().union(*(r.identities(item) for item in current["items"])))
        self.mock("regenerate.feedback_rules.fetch_records", return_value=[])
        self.mock("regenerate.feedback_rules.build_rules", return_value={"excluded": []})
        self.mock("regenerate.local_editions", return_value=[])
        self.mock("regenerate.published_manifests", return_value=[])
        self.restore = self.mock("regenerate.restore_public_archive",
                                 side_effect=AssertionError("Scheduled run must research a distinct batch"))
        def research(work, *args):
            work.mkdir(exist_ok=True)
            (work/"selection.json").write_text(json.dumps({"items":self.new["items"]}),encoding="utf-8")
            (work/"progress.json").write_text(json.dumps({"completed":50,"blocked":None}),encoding="utf-8")
        self.research = self.mock("regenerate.research", side_effect=research)
        def build(work, folder, archive, *args):
            archive.write_bytes(b"verified-by-offline-test")
            return self.new
        self.mock("regenerate.build_candidate", side_effect=build)
        self.mock("regenerate.validate_archive", return_value=self.new)
        self.mock("regenerate.run_step")
        def deploy(archive, **kwargs):
            self.remote = (self.new, {"sha256":r.digest(archive),"removed":[]})
        self.deploy = self.mock("regenerate.publish_pages.deploy", side_effect=deploy)

    def row(self, job):
        with self.service.db() as db:
            return db.execute("SELECT * FROM jobs WHERE job_id=?", (job["job_id"],)).fetchone()

    def slot(self, hour):
        return datetime.now(r.BEIJING).replace(hour=hour,minute=0,second=0,microsecond=0).isoformat()

    def test_scheduled_stale_base_still_researches_even_if_old_archive_missing(self):
        self.pipeline()
        stale = (datetime.now(r.BEIJING)-timedelta(days=1)).isoformat()
        job = self.service.start(stale,source="scheduled",slot=self.slot(6))
        self.service.run_job(self.row(job))
        self.research.assert_called_once()
        self.restore.assert_not_called()
        self.deploy.assert_called_once()
        self.assertEqual(self.service.peek()["edition"],self.new["updated_at"])

    def test_explicit_retry_can_recheck_handed_off_space_and_preserves_checkpoint(self):
        self.pipeline()
        job = self.service.start(self.base["updated_at"])
        work = self.directory/job["job_id"]/"work"
        work.mkdir(parents=True)
        old = {"completed":17,"blocked":{"kind":"auth","message":"等待扫码","space_id":731},"space_id":731}
        (work/"progress.json").write_text(json.dumps(old),encoding="utf-8")
        (work/"keep-evidence.txt").write_text("17 real candidates",encoding="utf-8")
        self.service.update(job["job_id"],"failed","research",message="等待扫码")
        retried = self.service.start(self.base["updated_at"])
        self.assertEqual(retried["job_id"],job["job_id"])
        original = self.research.side_effect
        def recovered(directory,*args):
            self.assertEqual(json.loads((directory/"progress.json").read_text())["space_id"],731)
            self.assertEqual((directory/"keep-evidence.txt").read_text(),"17 real candidates")
            original(directory,*args)
        self.research.side_effect = recovered
        self.service.run_job(self.row(retried))
        self.research.assert_called_once()
        self.deploy.assert_called_once()

    def test_auth_handoff_returning_partial_results_does_not_enter_validation_or_publish(self):
        self.pipeline()
        job = self.service.start(self.base["updated_at"])
        def blocked(work,*args):
            work.mkdir(parents=True,exist_ok=True)
            (work/"selection.json").write_text(json.dumps({"items":self.new["items"]}),encoding="utf-8")
            (work/"progress.json").write_text(json.dumps({"blocked":{"kind":"captcha","space_id":732,"message":"等待验证"}}),encoding="utf-8")
        self.research.side_effect = blocked
        with self.assertRaisesRegex((RuntimeError,ValueError),"验证"):
            self.service.run_job(self.row(job))
        self.research.assert_called_once()
        self.deploy.assert_not_called()

    def test_auth_error_never_automatically_retries_or_discards_handoff(self):
        self.pipeline()
        job = self.service.start(self.base["updated_at"])
        def blocked(work,*args):
            work.mkdir(parents=True,exist_ok=True)
            (work/"progress.json").write_text(json.dumps({"blocked":{"kind":"auth","space_id":733,"message":"等待扫码"}}),encoding="utf-8")
            raise RuntimeError("网络 timeout")
        self.research.side_effect = blocked
        with self.assertRaisesRegex((RuntimeError,ValueError),"扫码"):
            self.service.run_job(self.row(job))
        self.research.assert_called_once()
        self.deploy.assert_not_called()
        self.assertEqual(json.loads((self.directory/job["job_id"]/"work/progress.json").read_text())["blocked"]["space_id"],733)

    def test_two_slots_queue_behind_active_job_and_repeated_slot_is_idempotent(self):
        first = self.service.start(self.base["updated_at"])
        morning = self.service.start(self.base["updated_at"],source="scheduled",slot=self.slot(6))
        noon = self.service.start(self.base["updated_at"],source="scheduled",slot=self.slot(12))
        repeated = self.service.start(self.base["updated_at"],source="scheduled",slot=self.slot(12))
        self.assertEqual(noon["job_id"],repeated["job_id"])
        self.assertNotEqual(morning["job_id"],noon["job_id"])
        with self.service.db() as db:
            rows = db.execute("SELECT state,count(*) n FROM jobs GROUP BY state").fetchall()
        self.assertEqual({row["state"]:row["n"] for row in rows},{"queued":1,"pending":2})
        self.service.update(first["job_id"],"ready","ready",candidate=self.base["updated_at"])
        seen = []
        def finish(job):
            seen.append(job["job_id"])
            self.service.update(job["job_id"],"ready","ready",candidate=self.new["updated_at"])
        with patch.object(self.service,"run_job",side_effect=finish):
            for _ in range(2):
                self.service.guard.acquire()
                self.service.work()
        self.assertEqual(seen,[morning["job_id"],noon["job_id"]])
        self.assertEqual(self.service.start(self.new["updated_at"],source="scheduled",slot=self.slot(6))["job_id"],morning["job_id"])

    def test_parallel_slot_requests_create_one_job_and_os_lease_prevents_second_worker(self):
        other = r.Regenerator(self.directory,self.installs.append)
        barrier=threading.Barrier(2)
        ids=[]
        def start(service):
            barrier.wait()
            ids.append(service.start(self.base["updated_at"],source="scheduled",slot=self.slot(6))["job_id"])
        threads=[threading.Thread(target=start,args=(service,)) for service in (self.service,other)]
        for thread in threads:thread.start()
        for thread in threads:thread.join(5)
        self.assertEqual(len(ids),2)
        self.assertEqual(ids[0],ids[1])
        with r.worker_lease(self.directory) as first:
            with r.worker_lease(self.directory) as second:
                self.assertTrue(first)
                self.assertFalse(second)

    def test_live_research_lease_blocks_preparation_without_mutating_checkpoint(self):
        job = self.service.start(self.base["updated_at"])
        folder = self.directory/job["job_id"]
        work = folder/"work"
        work.mkdir(parents=True)
        sentinel = work/"excluded.json"
        sentinel.write_text('["active-worker-snapshot"]',encoding="utf-8")
        with research_worker.lease(folder/"research.lock") as held:
            self.assertTrue(held)
            with self.assertRaisesRegex((RuntimeError,ValueError),"运行"):
                r.research(work,folder,{("event","new-exclusion")},{"excluded":[]})
        self.assertEqual(sentinel.read_text(encoding="utf-8"),'["active-worker-snapshot"]')
        self.assertFalse((work/".selection-tools").exists())
        self.assertFalse((work/"发布记录.sqlite3").exists())

    def test_malformed_checkpoint_items_cannot_break_status_or_overstate_progress(self):
        job=self.service.start(self.base["updated_at"])
        work=self.directory/job["job_id"]/"work"
        work.mkdir(parents=True)
        for value,expected in [(None,0),("unfinished",0),({"id":"not-a-list"},0),([{}]*80,50)]:
            with self.subTest(value=type(value).__name__):
                (work/"selection.json").write_text(json.dumps({"items":value}),encoding="utf-8")
                self.assertEqual(self.service.status()["completed"],expected)

    def test_published_receipts_remain_excluded_after_selection_history_expiry(self):
        publication_dir=self.root/"x-picks-publications"
        publication_dir.mkdir()
        item=self.new["items"][0]
        (publication_dir/"job-old.json").write_text(json.dumps({
            "platforms":{"xhs":{"state":"published"}},"entry_snapshot":item}),encoding="utf-8")
        with patch.object(r,"published_manifests",return_value=[]):
            seen=r.history_for(self.directory,self.base)
        self.assertTrue(r.identities(item)<=seen)


class BeijingSlotTests(unittest.TestCase):
    def test_boundaries_are_beijing_and_slot_ids_canonical(self):
        before=datetime.fromisoformat("2026-12-10T05:59:59+08:00")
        exact=datetime.fromisoformat("2026-12-10T06:00:00+08:00")
        self.assertEqual(schedule.current_slot(before),"2026-12-09T18:00:00+08:00")
        self.assertEqual(schedule.next_slot(before),exact)
        self.assertEqual(schedule.current_slot(exact),exact.isoformat())
        self.assertEqual(schedule.next_slot(exact).hour,12)
        self.assertEqual(schedule.checked_slot("2026-12-09T22:00:00+00:00",now=exact),exact.isoformat())
        with self.assertRaises(ValueError):schedule.checked_slot("2026-12-10T12:00:00+08:00",now=exact)
        with self.assertRaises(ValueError):schedule.checked_slot("2026-12-05T18:00:00+08:00",now=exact)


if __name__=="__main__":
    unittest.main()
