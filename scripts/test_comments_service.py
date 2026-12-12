import concurrent.futures
import copy
import http.client
import json
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from http.server import ThreadingHTTPServer

from comments_service import Comments, BEIJING, PROJECT, digest, next_slot, source_identity
from comment_worker import queue, collect
from preview import PreviewHandler


class CommentServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "private"
        self.at = datetime(2026, 12, 10, 13, 0, tzinfo=BEIJING)
        self.launches = []
        def launch(root, kind, ident):
            self.launches.append((kind, ident))
            return 888888
        self.service = Comments(self.root, clock=lambda:self.at, launcher=launch,
                                liveness=lambda pid:False, randint=lambda a,b:45)
        self.owner = {"platform":"x","account_id":"owner","profile_id":"Default","handle":"owner",
                      "display_name":"作者","verified_at":self.at.isoformat()}

    def tearDown(self):
        self.service.close()
        self.temp.cleanup()

    def candidate(self, ident="1234567"):
        return {"platform":"x","source_id":ident,"source_url":"https://x.com/artist/status/"+ident,
                "author":"Artist","author_handle":"artist","text":"树叶的水彩边缘会随光线变化。",
                "context":[],"media":[],"metrics":{"views":30000},"account":self.owner,
                "draft":"水彩边缘会随光线变化，这个细节真好看！","reason":"讨论原帖的具体效果"}

    def add(self, ident="1234567"):
        row = self.candidate(ident)
        self.service.import_drafts({"items":[row],"accounts":{"x":self.owner}})
        return self.service.item("x:"+ident)

    def enqueue(self, item=None):
        item = item or self.add()
        return self.service.enqueue(item["id"],item["revision"],item["draft"],item["account"]["account_id"])

    def test_bulk_review_staging_is_atomic_and_never_creates_send_jobs(self):
        rows = [self.add(str(123456700 + i)) for i in range(100)]
        refs = [{"id": row["id"], "revision": row["revision"]} for row in rows]
        result = self.service.stage_review(refs, True)
        self.assertEqual(result["review_count"], 100)
        self.assertEqual(self.service.status()["counts_by_platform"]["x"]["pending"], 100)
        self.assertEqual(self.service.status()["counts_by_platform"]["x"]["queued"], 0)
        self.assertEqual(self.launches, [])
        with self.service.transaction() as db:
            self.assertEqual(self.service.rows(db, "jobs"), [])
        self.assertTrue(all(row["review_staged"] for row in self.service.items("pending", "x")["items"]))
        self.assertEqual(self.service.stage_review(refs, True)["review_count"], 100)
        wrong = [refs[0], {**refs[1], "revision": 999}]
        with self.assertRaises(RuntimeError):
            self.service.stage_review(wrong, False)
        self.assertEqual(self.service.status()["review_count"], 100)
        self.assertEqual(self.service.stage_review(refs[:2], False)["review_count"], 98)
        self.assertEqual(self.service.item(refs[0]["id"])["draft"], rows[0]["draft"])
        with self.assertRaises(ValueError):
            self.service.stage_review([refs[0], refs[0]], True)
        self.assertEqual(self.launches, [])

    def test_collection_funnel_exposes_only_measured_counts(self):
        stats = {"collected": 17, "eligible": 14, "included": 14, "drafted": 4,
                 "filtered": {"promotion": 1, "instruction_in_source": 1, "unreviewed_portrait": 1},
                 "rejected": {}, "private_text": "not exposed"}
        task = self.service.collect()["collection"]
        self.service.claim_collection(task["id"])
        self.service.import_drafts({"accounts": {"x": self.owner}, "items": [self.candidate()],
                                   "stats": stats}, collection_id=task["id"])
        actual = self.service.status()["collection"]
        self.assertEqual(actual["stats"]["collected"], 17)
        self.assertEqual(actual["stats"]["eligible"], 14)
        self.assertEqual(actual["stats"]["drafted"], 4)
        self.assertEqual(actual["count"], 1)
        self.assertNotIn("private_text", actual["stats"])

    def preparing(self):
        value = self.enqueue()
        with self.service.transaction() as db:
            runner = self.service.get(db,"runner")
        self.service.claim_runner(runner["id"])
        job = self.service.next_job(runner["id"])["job"]
        return job, runner

    def permit(self, job):
        return self.service.permit(job["id"],job["token"],job["approval"]["digest"])

    def receipt(self, job):
        approval = job["approval"]
        return {"state":"sent","receipt":{"platform":approval["platform"],"source_url":approval["source_url"],
                "text":approval["text"],"account":approval["account"],"observed_at":self.at.isoformat(),
                "comment_url":"https://x.com/owner/status/9999999",
                "evidence":{"author":"owner","parent_id":approval["source_id"],"text":approval["text"]}}}

    def test_private_store_rejects_repository(self):
        with self.assertRaises(ValueError):
            Comments(PROJECT/"private-comments")

    def test_collection_does_not_approve_or_send(self):
        self.add()
        self.assertEqual(self.launches,[])
        self.assertEqual(self.service.status()["counts"],{"pending":1,"queued":0,"sent":0})
        with self.service.transaction() as db:
            self.assertEqual(self.service.rows(db,"jobs"),[])

    def test_import_deduplicates_even_skipped_and_sent_sources(self):
        row = self.add()
        self.service.skip(row["id"],row["revision"])
        self.assertEqual(self.service.import_drafts({"items":[self.candidate()]})["count"],0)
        self.assertEqual(self.service.status()["counts"]["pending"],0)

    def test_account_change_cannot_rebind_existing_store(self):
        self.add()
        bad=copy.deepcopy(self.owner);bad["account_id"]="different"
        with self.assertRaises(RuntimeError):
            self.service.import_drafts({"items":[],"accounts":{"x":bad}})
        self.assertEqual(self.service.status()["accounts"]["x"]["account_id"],"owner")

    def test_invalid_target_or_unverified_account_is_not_imported(self):
        bad=self.candidate();bad["source_url"]="https://evil.example/post/1234567"
        self.assertEqual(self.service.import_drafts({"items":[bad]})["count"],0)
        bad=self.candidate();bad["account"]={**self.owner,"profile_id":""}
        self.assertEqual(self.service.import_drafts({"items":[bad]})["count"],0)
        for url in ("http://x.com/a/status/1234567","https://x.com.evil/a/status/1234567","https://x.com@evil/a/status/1234567"):
            with self.assertRaises(ValueError): source_identity("x",url)

    def test_atomic_approval_records_exact_visible_text(self):
        item=self.add()
        edited="这个水彩边缘太舒服了，运动时会怎么处理？"
        result=self.service.enqueue(item["id"],1,edited,"owner")
        with self.service.transaction() as db:
            job=self.service.get(db,result["job"]["id"],"jobs")
        self.assertEqual(job["approval"]["text"],edited)
        self.assertEqual(job["approval"]["revision"],1)
        self.assertEqual(job["approval"]["digest"],digest(job["approval"]))
        self.assertNotIn("token",json.dumps(self.service.status()))
        self.assertNotIn("submission_marker",json.dumps(self.service.items("queue")))

    def test_double_click_and_stale_editor_cannot_approve_twice(self):
        item=self.add();self.enqueue(item)
        with self.assertRaises(RuntimeError):self.enqueue(item)
        with self.assertRaises(RuntimeError):self.service.save(item["id"],1,"修改")
        self.assertEqual(self.service.status()["counts"]["queued"],1)

    def test_wrong_account_and_oversize_draft_rejected(self):
        item=self.add()
        with self.assertRaises(RuntimeError):
            self.service.enqueue(item["id"],1,item["draft"],"another")
        for text in ("","a"*281):
            with self.assertRaises(ValueError):self.service.enqueue(item["id"],1,text,"owner")

    def test_batch_enqueue_queues_every_reviewed_draft_in_one_call(self):
        rows=[self.add(str(123456700+i)) for i in range(24)]
        refs=[{"id":row["id"],"revision":row["revision"],"draft":row["draft"]+" 第%d条"%(i+1),
               "account_id":row["account"]["account_id"]} for i,row in enumerate(rows)]
        result=self.service.enqueue_batch(refs)
        self.assertEqual(result["count"],24)
        self.assertEqual(result["skipped"],[])
        self.assertEqual(len(result["items"]),24)
        status=self.service.status()
        self.assertEqual(status["counts_by_platform"]["x"]["queued"],24)
        self.assertEqual(status["counts_by_platform"]["x"]["pending"],0)
        self.assertEqual(len(self.launches),1)
        with self.service.transaction() as db:
            jobs=self.service.rows(db,"jobs")
        self.assertEqual(len(jobs),24)
        self.assertTrue(all(job["state"]=="queued" for job in jobs))
        self.assertTrue(all(job["approval"]["digest"]==digest(job["approval"]) for job in jobs))
        self.assertEqual({job["approval"]["text"] for job in jobs},
                         {row["draft"]+" 第%d条"%(i+1) for i,row in enumerate(rows)})

    def test_batch_enqueue_skips_only_the_rows_that_changed(self):
        first,second=self.add("123456701"),self.add("123456702")
        self.service.save(second["id"],second["revision"],"另一处已更新的草稿")
        result=self.service.enqueue_batch([
            {"id":first["id"],"revision":first["revision"],"draft":first["draft"],"account_id":"owner"},
            {"id":second["id"],"revision":second["revision"],"draft":second["draft"],"account_id":"owner"}])
        self.assertEqual(result["count"],1)
        self.assertEqual([row["id"] for row in result["skipped"]],[second["id"]])
        self.assertIn("已变化",result["skipped"][0]["message"])
        status=self.service.status()
        self.assertEqual(status["counts"]["queued"],1)
        self.assertEqual(status["counts"]["pending"],1)

    def test_batch_enqueue_rejects_bad_shapes_and_account_drift(self):
        item=self.add()
        for bad in ([], [{"id":item["id"],"revision":1,"draft":item["draft"]}],
                    [{"id":item["id"],"revision":"1","draft":item["draft"],"account_id":"owner"}],
                    [{"id":item["id"],"revision":1,"draft":item["draft"],"account_id":"owner"}]*101):
            with self.assertRaises(ValueError):self.service.enqueue_batch(bad)
        result=self.service.enqueue_batch([
            {"id":item["id"],"revision":1,"draft":item["draft"],"account_id":"someone-else"}])
        self.assertEqual(result["count"],0)
        self.assertIn("账号",result["skipped"][0]["message"])
        self.assertEqual(self.service.status()["counts"]["queued"],0)
        self.assertEqual(self.launches,[])

    def test_skipping_can_be_undone_without_approval(self):
        item=self.add()
        skipped=self.service.skip(item["id"],1)["item"]
        restored=self.service.restore(item["id"],skipped["revision"])["item"]
        self.assertEqual(restored["state"],"ready")
        self.assertEqual(self.launches,[])

    def test_cancel_preparing_revokes_permit(self):
        job,_=self.preparing()
        self.service.cancel(job["id"])
        self.assertFalse(self.permit(job)["allowed"])
        self.service.finish_job(job["id"],self.receipt(job))
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"ready")
        self.assertEqual(self.service.status()["counts"]["sent"],0)

    def test_permit_is_one_use_and_cancel_after_commit_is_rejected(self):
        job,_=self.preparing()
        self.assertTrue(self.permit(job)["allowed"])
        self.assertFalse(self.permit(job)["allowed"])
        with self.assertRaises(RuntimeError):self.service.cancel(job["id"])

    def test_pause_revokes_preparing_but_keeps_queued_approval(self):
        job,runner=self.preparing()
        self.service.pause(True)
        self.assertFalse(self.permit(job)["allowed"])
        self.service.finish_job(job["id"],{"state":"cancelled"})
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"queued")
        self.assertTrue(self.service.next_job(runner["id"])["stop"])

    def test_native_control_cli_matches_immutable_digest(self):
        import subprocess, sys
        job,_ = self.preparing()
        process = subprocess.run([sys.executable, "-B", "-X", "utf8",
            str(PROJECT/"scripts/comment_control.py"), "--root", str(self.root),
            "--job", job["id"], "--token", job["token"], "--digest", job["approval"]["digest"]],
            capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(process.returncode, 0)
        result = json.loads(process.stdout)
        self.assertTrue(result["allowed"])
        self.assertEqual(result["approval_digest"], job["approval"]["digest"])
        self.assertFalse(self.permit(job)["allowed"])

    def test_parallel_cancel_and_commit_have_only_one_winner(self):
        job,_=self.preparing()
        def cancel():
            try:return self.service.cancel(job["id"])["ok"]
            except RuntimeError:return False
        with concurrent.futures.ThreadPoolExecutor(2) as executor:
            permit=executor.submit(self.permit,job);cancelled=executor.submit(cancel)
            self.assertEqual(int(permit.result()["allowed"])+int(cancelled.result()),1)

    def test_timeout_after_commit_is_uncertain_and_never_auto_retried(self):
        job,runner=self.preparing();self.permit(job)
        self.service.finish_job(job["id"],{"state":"failed","message":"超时"})
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"uncertain")
        self.assertTrue(self.service.status()["queue"]["paused"])
        self.service.pause(False)
        self.assertTrue(self.service.next_job(runner["id"])["stop"])
        with self.assertRaises(RuntimeError):
            self.service.enqueue(job["candidate_id"],2,job["approval"]["text"],"owner")

    def test_false_or_mismatched_receipt_does_not_mark_sent(self):
        job,_=self.preparing();self.permit(job)
        result=self.receipt(job);result["receipt"]["account"]={**self.owner,"account_id":"wrong"}
        self.service.finish_job(job["id"],result)
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"uncertain")
        self.assertEqual(self.service.items("sent")["items"],[])

    def test_sent_without_permit_is_not_success(self):
        job,_=self.preparing()
        self.service.finish_job(job["id"],self.receipt(job))
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"uncertain")

    def test_success_moves_to_history_and_sets_persisted_delay(self):
        job,_=self.preparing();self.permit(job)
        self.service.finish_job(job["id"],self.receipt(job))
        self.assertEqual(self.service.items("pending")["items"],[])
        self.assertEqual(self.service.items("sent")["items"][0]["job"]["receipt"]["text"],job["approval"]["text"])
        self.assertEqual(self.service.status()["queue"]["next_send_at"],(self.at+timedelta(seconds=45)).isoformat())
        reopened=Comments(self.root,clock=lambda:self.at,launcher=lambda *a:123)
        self.assertEqual(reopened.status()["counts"]["sent"],1)

    def test_reconcile_is_readonly_and_can_resolve_uncertainty(self):
        job,runner=self.preparing();self.permit(job)
        self.service.finish_job(job["id"],{"state":"uncertain"})
        self.service.reconcile(job["id"])
        step=self.service.next_job(runner["id"])
        self.assertEqual(step["action"],"reconcile")
        self.assertFalse(self.permit(job)["allowed"])
        self.service.finish_job(job["id"],self.receipt(job))
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"sent")

    def test_dead_worker_recovery_is_conservative(self):
        job,runner=self.preparing();self.permit(job)
        self.at+=timedelta(minutes=2)
        self.service.recover()
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"uncertain")
        self.assertTrue(self.service.status()["queue"]["paused"])

    def test_stale_recovery_cannot_fail_new_runner(self):
        job, old_runner = self.preparing()
        self.at += timedelta(minutes=2)
        new = {}
        def replaced_during_probe(pid):
            self.service.finish_job(job["id"], {"state":"failed"})
            self.service.finish_runner(old_runner["id"])
            self.service.pause(False)
            item = self.service.item(job["candidate_id"])
            new["job"] = self.enqueue(item)["job"]["id"]
            with self.service.transaction() as db:
                runner = self.service.get(db, "runner")
            self.service.claim_runner(runner["id"])
            self.service.next_job(runner["id"])
            return False
        self.service.liveness = replaced_during_probe
        self.service.recover()
        with self.service.transaction() as db:
            newer = self.service.get(db, new["job"], "jobs")
        self.assertEqual(newer["state"], "preparing")

    def test_precommit_recovery_retains_editable_draft(self):
        job,_=self.preparing();self.at+=timedelta(minutes=2)
        self.service.recover()
        self.assertEqual(self.service.item(job["candidate_id"])["state"],"failed")
        item=self.service.item(job["candidate_id"])
        self.assertEqual(item["draft"],job["approval"]["text"])

    def test_schedule_uses_beijing_three_slots_and_no_catchup_burst(self):
        self.assertEqual(next_slot(datetime(2026,12,10,5,59,tzinfo=BEIJING)),"2026-12-10T06:00:00+08:00")
        self.assertEqual(next_slot(datetime(2026,12,10,18,tzinfo=BEIJING)),"2026-12-11T06:00:00+08:00")
        self.service.configure(False);self.at+=timedelta(days=1)
        self.assertIsNone(self.service.collect("scheduled"))
        self.service.configure(True)
        self.assertIsNone(self.service.collect("scheduled"))
        self.at=self.at.replace(hour=18,minute=1)
        self.service.collect("scheduled");self.service.collect("scheduled")
        self.assertEqual([kind for kind,_ in self.launches],["collect"])

    def test_queue_worker_reuses_space_and_spaces_actual_sends(self):
        for n in range(3):
            self.enqueue(self.add(str(1234567+n)))
        with self.service.transaction() as db:
            runner=self.service.get(db,"runner")
        calls=[];sends=[]
        def browser(request,method,**kwargs):
            calls.append((method,request["workspace_file"]))
            if method=="finishCommentSpace":return {"closed":True}
            control=request["authorize_submission"]
            self.assertTrue(self.service.permit(control["job_id"],control["token"],request["approval"]["digest"])["allowed"])
            with self.service.transaction() as db:
                job=self.service.get(db,control["job_id"],"jobs")
            sends.append(self.at)
            return self.receipt(job)
        def wait(seconds):self.at+=timedelta(seconds=seconds)
        queue(self.service,runner["id"],browser=browser,wait=wait)
        self.assertEqual(len(sends),3)
        self.assertEqual({int((b-a).total_seconds()) for a,b in zip(sends,sends[1:])},{45})
        self.assertEqual(len({path for _,path in calls}),1)
        self.assertEqual(sum(m=="finishCommentSpace" for m,_ in calls),1)
        self.assertEqual(self.service.status()["counts"]["sent"],3)

    def test_collection_worker_drafts_without_sending(self):
        task=self.service.collect()["collection"];calls=[]
        def browser(request,method,**kwargs):
            calls.append(method)
            return {"accounts":{"x":self.owner},"posts":[self.candidate()]} if method=="collectComments" else {"closed":True}
        def drafter(raw,**kwargs):return {"status":"ready","items":[self.candidate()]}
        collect(self.service,task["id"],browser=browser,drafter=drafter,preferences_loader=lambda **kw:{"preferences":{},"warnings":[]})
        self.assertEqual(calls,["collectComments","finishCommentSpace"])
        self.assertEqual(self.service.status()["counts"]["pending"],1)
        self.assertEqual(self.service.status()["counts"]["queued"],0)


    def test_unverified_collection_cleanup_blocks_new_spaces_and_only_retries_cleanup(self):
        task=self.service.collect()["collection"]
        calls=[]
        def browser(request,method,**kwargs):
            calls.append(method)
            if method=="collectComments":
                return {"accounts":{"x":self.owner},"posts":[self.candidate()]}
            self.assertEqual(self.service.collection(task["id"])["state"],"running")
            self.assertEqual(self.service.collection(task["id"])["phase"],"cleanup")
            # A refresh arriving during closing cannot start another collection.
            self.assertEqual(self.service.collect()["collection"]["id"],task["id"])
            return {"closed":False,"reason":"用户新增页面"}
        collect(self.service,task["id"],browser=browser,drafter=lambda *a,**kw:{"status":"ready","items":[self.candidate()]},
                preferences_loader=lambda **kw:{"preferences":{},"warnings":[]})
        self.assertEqual(calls,["collectComments","finishCommentSpace"])
        saved=self.service.collection(task["id"])
        self.assertEqual(saved["state"],"blocked")
        self.assertTrue(saved["workspace_cleanup_pending"])
        self.assertEqual(saved["count"],1)
        self.assertEqual(self.service.status()["counts"]["pending"],1)
        self.at+=timedelta(days=1)
        self.assertIsNone(self.service.collect("scheduled"))
        retry=self.service.collect()["collection"]
        self.assertEqual(retry["id"],task["id"])
        self.assertTrue(retry["cleanup_only"])
        calls.clear()
        def cleanup(request,method,**kw):
            calls.append(method)
            return {"closed":True}
        collect(self.service,retry["id"],browser=cleanup,drafter=lambda *a,**kw:self.fail("must not generate new drafts"))
        self.assertEqual(calls,["finishCommentSpace"])
        saved=self.service.collection(task["id"])
        self.assertEqual(saved["state"],"ready")
        self.assertTrue(saved["workspace_closed"])
        self.assertFalse(saved["workspace_cleanup_pending"])
        self.assertEqual(saved["count"],1)
        self.assertEqual(self.service.status()["counts"],{"pending":1,"queued":0,"sent":0})
        self.assertNotEqual(self.service.collect()["collection"]["id"],task["id"])

    def test_platform_limits_persist_and_bound_collection_snapshot(self):
        self.assertEqual(self.service.status()["settings"]["limits"], {"x":12,"xhs":12})
        self.service.configure_limit("x", 3)
        self.service.configure_limit("xhs", 19)
        reopened=Comments(self.root, launcher=lambda *a: 9999)
        self.assertEqual(reopened.status()["settings"]["limits"],{"x":3,"xhs":19})
        for platform,limit in [("x",0),("x",101),("x",True),("xhs",51),("unknown",1),("x",1.5)]:
            with self.assertRaises(ValueError):
                self.service.configure_limit(platform,limit)
        task=self.service.collect(platform="x")["collection"]
        self.assertEqual(task["limit"],3)
        self.service.configure_limit("x", 1)
        self.assertEqual(self.service.claim_collection(task["id"])["limit"],3)
        rows=[self.candidate(str(1234567+i)) for i in range(5)]
        result=self.service.import_drafts({"items":rows},collection_id=task["id"])
        self.assertEqual(result["count"],3)
        self.assertEqual(self.service.status()["counts_by_platform"]["x"]["pending"],3)
        self.assertEqual(self.service.status()["settings"]["limits"],{"x":1,"xhs":19})

    def test_review_capacity_100_uses_inventory_deficit_and_persists_each_batch(self):
        self.service.configure_limit("x",100)
        task=self.service.collect()["collection"]
        self.assertEqual(task["target_limit"],100)
        self.assertEqual(task["limit"],100)
        self.service.claim_collection(task["id"])
        for n in range(5):
            rows=[self.candidate(str(1000000+n*24+i)) for i in range(24)]
            result=self.service.import_drafts({"items":rows},collection_id=task["id"],more=n<4)
            self.assertEqual(result["count"],24 if n<4 else 4)
            self.assertEqual(self.service.status()["collection"]["count"],min((n+1)*24,100))
        self.assertEqual(self.service.status()["counts_by_platform"]["x"]["pending"],100)
        launches=len(self.launches)
        self.assertEqual(self.service.collect()["collection"]["limit"],0)
        self.assertEqual(len(self.launches),launches)

    def test_collection_worker_batches_100_and_keeps_completed_rows_on_error(self):
        self.service.configure_limit("x",100)
        task=self.service.collect()["collection"]
        rows=[{**self.candidate(str(123456700+i)), "author_handle":"author"+str(i),
                "draft":"原帖的技术细节值得讨论"+str(i)} for i in range(100)]
        calls=[]
        def browser(request,method,**kwargs):
            if method=="finishCommentSpace":return {"closed":True}
            self.assertEqual(method,"collectComments")
            self.assertEqual(request["limit_per_platform"],100)
            return {"accounts":{"x":self.owner},"posts":rows}
        def drafter(raw,**kwargs):
            calls.append(raw["maximum_drafts"])
            self.assertLessEqual(len(raw["posts"]),24)
            if len(calls)==3:return {"status":"failed","items":[]}
            return {"status":"ready","items":raw["posts"],
                    "stats":{"collected":len(raw["posts"]),"eligible":len(raw["posts"]),"drafted":len(raw["posts"])}}
        collect(self.service,task["id"],browser=browser,drafter=drafter,
                preferences_loader=lambda **kw:{"preferences":{},"warnings":[]})
        status=self.service.status()
        self.assertEqual(calls,[24,24,24])
        self.assertEqual(status["collection"]["state"],"failed")
        self.assertEqual(status["collection"]["count"],48)
        self.assertEqual(status["collection"]["stats"]["drafted"],48)
        self.assertEqual(status["counts_by_platform"]["x"]["pending"],48)
        self.assertEqual(status["counts"]["queued"],0)
        self.assertEqual(self.service.collect()["collection"]["limit"],52)

    def test_collection_worker_full_target_and_no_automatic_send(self):
        self.service.configure_limit("x",100)
        task=self.service.collect()["collection"]
        rows=[{**self.candidate(str(223456700+i)), "author_handle":"author"+str(i),
                "draft":"原帖的技术细节值得讨论"+str(i)} for i in range(100)]
        calls=[]
        def browser(request,method,**kwargs):
            if method=="finishCommentSpace":return {"closed":True}
            return {"accounts":{"x":self.owner},"posts":rows}
        def drafter(raw,**kwargs):
            calls.append(raw["maximum_drafts"])
            return {"status":"ready","items":raw["posts"],
                    "stats":{"collected":len(raw["posts"]),"eligible":len(raw["posts"]),"drafted":len(raw["posts"])}}
        collect(self.service,task["id"],browser=browser,drafter=drafter,
                preferences_loader=lambda **kw:{"preferences":{},"warnings":[]})
        status=self.service.status()
        self.assertEqual(calls,[24,24,24,24,4])
        self.assertEqual(status["collection"]["state"],"ready")
        self.assertEqual(status["collection"]["count"],100)
        self.assertEqual(status["collection"]["stats"]["drafted"],100)
        self.assertEqual(status["counts_by_platform"]["x"]["pending"],100)
        self.assertEqual(status["counts"]["queued"],0)
        self.assertEqual(self.launches,[("collect",task["id"])])

    def test_manual_notes_are_deduplicated_and_never_enter_the_send_queue(self):
        url="https://www.xiaohongshu.com/explore/694dfda90000000020000001"
        self.assertRaises(ValueError,self.service.collect,platform="xhs")
        note=self.service.add_note(url,"求益智游戏推荐","")["item"]
        self.assertTrue(note["manual_only"])
        self.assertEqual(note["draft"],"")
        self.assertEqual(self.service.status()["counts_by_platform"]["xhs"]["pending"],1)
        with self.assertRaises(RuntimeError):
            self.service.add_note(url+"?xsec_token=other","重复笔记","")
        with self.assertRaises(ValueError):
            self.service.enqueue(note["id"],1,"手动草稿","owner")
        note=self.service.save(note["id"],1,"手动填写草稿")["item"]
        done=self.service.mark_note_done(note["id"],2,"手动填写草稿")["item"]
        self.assertEqual(done["state"],"sent")
        self.assertTrue(done["manual_reported_at"])
        self.assertEqual(self.service.items("sent","xhs")["items"][0]["id"],note["id"])
        self.assertEqual(self.service.status()["counts_by_platform"]["xhs"]["sent"],1)
        self.assertEqual(self.launches,[])
        self.assertRaises(RuntimeError,self.service.mark_note_done,note["id"],3,"重复记录")
        self.assertRaises(RuntimeError,self.service.add_note,url,"重新添加","")
        self.assertRaises(ValueError,self.service.mark_note_done,self.add()["id"],1,"错误平台")

    def test_manual_queue_fifo_pause_cancel_and_restart(self):
        def note(n):
            return self.service.add_note("https://www.xiaohongshu.com/explore/" + ("%024x" % n),
                                         "用户选定的笔记", "人工编辑的评论草稿")["item"]
        a, b, c = note(1), note(2), note(3)
        qa = self.service.enqueue_note(a["id"], a["revision"], "第一条已审核文案")
        qb = self.service.enqueue_note(b["id"], b["revision"], "第二条已审核文案")
        qc = self.service.enqueue_note(c["id"], c["revision"], "第三条已审核文案")
        ja,jb,jc = [q["job"]["id"] for q in (qa,qb,qc)]
        self.assertEqual(self.launches, [])
        status = self.service.status()
        self.assertEqual(status["queue"]["items"], [])
        self.assertEqual(status["manual_queue"]["next_job_id"], ja)
        self.assertEqual(status["counts_by_platform"]["xhs"]["queued"], 3)
        self.assertEqual([x["id"] for x in self.service.items("queue","xhs")["items"]], [a["id"],b["id"],c["id"]])
        with self.assertRaises(RuntimeError):
            self.service.enqueue_note(a["id"], a["revision"], "重复加入")
        with self.assertRaises(RuntimeError):
            self.service.begin_note(jb, qb["item"]["revision"])
        with self.assertRaises(RuntimeError):
            self.service.finish_note(ja, qa["item"]["revision"], "sent")
        self.service.pause_notes(True)
        self.assertFalse(self.service.status()["queue"]["paused"])
        with self.assertRaises(RuntimeError):
            self.service.begin_note(ja, qa["item"]["revision"])
        self.service.pause_notes(False)
        review=self.service.begin_note(ja, qa["item"]["revision"])
        self.assertEqual(review["job"]["state"], "manual_review")
        self.assertEqual(review["job"]["text"], "第一条已审核文案")
        self.assertFalse(review["job"]["can_cancel"])
        with self.assertRaises(RuntimeError):
            self.service.cancel(ja)
        self.assertIsNone(self.service.status()["manual_queue"]["next_job_id"])
        with self.assertRaises(RuntimeError):
            self.service.begin_note(jb, qb["item"]["revision"])
        self.assertFalse(self.service.permit(ja,"0"*32,"no")["allowed"])
        reopened=Comments(self.root, launcher=lambda *args: self.fail("manual tasks must not launch a worker"))
        reopened.kick()
        self.assertEqual(reopened.item(a["id"])["state"], "manual_review")
        uncertain=reopened.finish_note(ja, review["item"]["revision"], "uncertain")
        self.assertEqual(uncertain["item"]["state"], "manual_uncertain")
        self.assertTrue(reopened.status()["manual_queue"]["paused"])
        with self.assertRaises(RuntimeError):
            reopened.pause_notes(False)
        self.assertFalse(reopened.status()["queue"]["paused"])
        done=reopened.finish_note(ja, uncertain["item"]["revision"], "sent")
        self.assertTrue(done["item"]["manual_reported_at"])
        self.assertNotIn("receipt", done["job"])
        self.assertEqual(done["item"]["draft"],"第一条已审核文案")
        with self.assertRaises(RuntimeError):
            reopened.finish_note(ja, done["item"]["revision"], "sent")
        with self.assertRaises(RuntimeError):
            reopened.enqueue_note(a["id"], done["item"]["revision"],"重复评论")
        reopened.pause_notes(False)
        self.assertEqual(reopened.status()["manual_queue"]["next_job_id"],jb)
        review2=reopened.begin_note(jb,qb["item"]["revision"])
        failed=reopened.finish_note(jb,review2["item"]["revision"],"failed")
        self.assertEqual(failed["item"]["state"],"failed")
        self.assertEqual(failed["item"]["draft"],"第二条已审核文案")
        self.assertTrue(reopened.status()["manual_queue"]["paused"])
        self.assertFalse(reopened.status()["queue"]["paused"])
        cancelled=reopened.cancel(jc)
        self.assertEqual(cancelled["item"]["state"],"ready")
        self.assertEqual(cancelled["item"]["draft"],"第三条已审核文案")
        reopened.kick()
        self.assertEqual(reopened.status()["counts_by_platform"]["xhs"],{"pending":2,"queued":0,"sent":1})

    def test_manual_queue_never_enters_x_worker_and_rejects_modified_snapshot(self):
        note=self.service.add_note("https://www.xiaohongshu.com/explore/"+"a"*24,"笔记","已审核文案")["item"]
        q=self.service.enqueue_note(note["id"],note["revision"],note["draft"])
        job_id=q["job"]["id"]
        self.assertEqual(self.launches,[])
        x=self.add()
        sent=self.service.enqueue(x["id"],x["revision"],"X 回复",self.owner["account_id"])
        runner=self.service.kick()
        self.assertTrue(runner)
        self.assertTrue(self.service.claim_runner(runner["id"]))
        nxt=self.service.next_job(runner["id"])
        self.assertEqual(nxt["job"]["id"],sent["job"]["id"])
        self.assertEqual(nxt["job"]["approval"]["platform"],"x")
        with self.service.transaction() as db:
            job=self.service.get(db,job_id,"jobs")
            job["approval"]["text"]="篡改后的文案"
            self.service.put(db,job_id,job,"jobs")
        with self.assertRaises(RuntimeError):
            self.service.begin_note(job_id,q["item"]["revision"])
        self.assertEqual(self.service.item(note["id"])["state"],"queued")

    def test_reading_candidates_bounded_deduped_and_read_only(self):
        self.assertEqual(self.service.status()["settings"]["reading_limit"],100)
        for invalid in (0,101,True,1.5,"100"):
            with self.assertRaises(ValueError):
                self.service.configure_reading_limit(invalid)
        # Existing collection records, not network calls or automatic comments.
        existing=self.add()
        def source(i,**kw):
            row=self.candidate(str(987654321000+i))
            row.update(text="游戏开发中关于三维渲染和材质的技术讨论，这是足够具体的正文。",
                       published_at=self.at.isoformat(),observed_at=self.at.isoformat(),**kw)
            return row
        for n in range(6):
            directory=self.root/"collections"/("fixture-"+str(n))
            directory.mkdir(parents=True)
            rows=[source(n*25+i) for i in range(25)]
            rows.append(source(1000,unsafe=True))
            rows.append({**source(1001),"published_at":(self.at-timedelta(days=8)).isoformat()})
            rows.append({**source(1002),"source_url":existing["source_url"],"source_id":existing["source_id"]})
            rows.append(source(0))
            (directory/"collection.json").write_text(json.dumps({"posts":rows},ensure_ascii=False),encoding="utf-8")
        before=self.service.status()["counts"]
        response=self.service.items("candidates","x")
        self.assertEqual(response["limit"],100)
        self.assertEqual(len(response["items"]),100)
        self.assertEqual(len({r["id"] for r in response["items"]}),100)
        self.assertTrue(all("draft" not in r and "account" not in r and "job" not in r for r in response["items"]))
        self.assertNotIn(existing["id"],{r["id"] for r in response["items"]})
        self.assertEqual(self.service.status()["counts"],before)
        self.assertEqual(self.launches,[])
        self.service.configure_reading_limit(13)
        self.assertEqual(len(self.service.items("candidates","x")["items"]),13)
        reopened=Comments(self.root,launcher=lambda *a: self.fail("reading must not launch workers"))
        self.assertEqual(reopened.status()["settings"]["reading_limit"],13)
        self.assertEqual(reopened.status()["settings"]["limits"],{"x":12,"xhs":12})
        with self.assertRaises(ValueError):
            reopened.items("candidates","xhs")

    def test_collection_worker_uses_platform_and_requested_limit(self):
        self.service.configure_limit("x", 5)
        task=self.service.collect()["collection"]
        def browser(request,method,**kwargs):
            if method=="finishCommentSpace":return {"closed":True}
            self.assertEqual(request["platforms"],["x"])
            self.assertEqual(request["limit_per_platform"],5)
            return {"accounts":{"x":self.owner},"posts":[self.candidate()]}
        def drafter(raw,**kwargs):
            self.assertEqual(raw["maximum_drafts"],5)
            self.assertTrue(all(p["platform"]=="x" for p in raw["posts"]))
            return {"status":"ready","items":[self.candidate()]}
        collect(self.service,task["id"],browser=browser,drafter=drafter,
                preferences_loader=lambda **kw:{"preferences":{},"warnings":[]})
        self.assertEqual(self.service.status()["counts"]["pending"],1)


class CommentApiTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.service=Comments(Path(self.temp.name),launcher=lambda *a:9999)
        self.server=ThreadingHTTPServer(("127.0.0.1",0),PreviewHandler)
        self.server.comments=self.service
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.port=self.server.server_port

    def tearDown(self):
        self.server.shutdown();self.server.server_close();self.thread.join()
        self.service.close();self.temp.cleanup()

    def request(self,method,path,payload=None,headers=None):
        connection=http.client.HTTPConnection("127.0.0.1",self.port)
        body=json.dumps(payload,ensure_ascii=False).encode() if payload is not None else None
        connection.request(method,path,body,headers or {})
        response=connection.getresponse()
        result=response.status,dict(response.getheaders()),response.read()
        connection.close()
        return result

    def headers(self):
        return {"Origin":f"http://127.0.0.1:{self.port}","Content-Type":"application/json","X-X-Picks-Action":"comments"}

    def test_private_origin_header_and_no_cache(self):
        status,headers,_=self.request("GET","/api/comments/status")
        self.assertEqual(status,200);self.assertEqual(headers["Cache-Control"],"no-store")
        self.assertEqual(self.request("GET","/api/comments/status",headers={"Origin":"https://evil.example"})[0],403)
        self.assertEqual(self.request("POST","/api/comments",{"action":"collect"})[0],403)
        self.assertEqual(self.request("POST","/api/comments",{"action":"collect"},self.headers())[0],202)

    def test_strict_request_shapes_and_no_internal_permit_route(self):
        for path in ("/api/comments/items?view=queue&view=sent","/api/comments/items?view=secret","/api/comments/status?x=1"):
            self.assertEqual(self.request("GET",path)[0],400)
        self.assertEqual(self.request("POST","/api/comments",{"action":"submit","text":"bypass"},self.headers())[0],400)
        self.assertEqual(self.request("POST","/api/comments",{"action":"settings","enabled":False,"auto_send":True},self.headers())[0],400)
        self.assertEqual(self.request("POST","/api/comments/items",{},self.headers())[0],405)
        self.assertEqual(self.request("HEAD","/api/comments/status")[0],405)

    def test_batch_enqueue_route_accepts_a_large_review_body(self):
        owner={"platform":"x","account_id":"owner","profile_id":"Default","handle":"owner",
               "display_name":"作者","verified_at":"2026-12-10T13:00:00+08:00"}
        rows=[]
        for i in range(24):
            ident=str(123456700+i)
            rows.append({"platform":"x","source_id":ident,"source_url":"https://x.com/artist/status/"+ident,
                         "author":"Artist","author_handle":"artist","text":"树叶的水彩边缘会随光线变化。",
                         "context":[],"media":[],"metrics":{},"account":owner,
                         "draft":"水彩边缘会随光线变化，这个细节真好看！","reason":"讨论原帖的具体效果"})
        self.service.import_drafts({"items":rows,"accounts":{"x":owner}})
        references=[{"id":row["id"],"revision":row["revision"],"draft":row["draft"]+"（批量）",
                     "account_id":"owner"} for row in self.service.items("pending","x")["items"]]
        self.assertEqual(len(references),24)
        status,_,body=self.request("POST","/api/comments",{"action":"enqueue_batch","items":references},self.headers())
        self.assertEqual(status,202)
        result=json.loads(body)
        self.assertEqual(result["count"],24);self.assertEqual(result["skipped"],[])
        self.assertEqual(self.request("POST","/api/comments",{"action":"enqueue_batch","items":[]},self.headers())[0],400)
        self.assertEqual(self.request("POST","/api/comments",
            {"action":"enqueue_batch","items":[{"id":"x:1","revision":1,"draft":"a","account_id":"owner","send":True}]},
            self.headers())[0],400)



if __name__=="__main__":
    unittest.main()
