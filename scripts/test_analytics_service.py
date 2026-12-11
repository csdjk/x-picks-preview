import concurrent.futures
import http.client
import json
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path

from analytics_service import Analytics, BEIJING, PROJECT, priority_delta, selection_context
from analytics_worker import publication_posts
from preview import PreviewHandler


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.moment = datetime(2026, 12, 10, 10, 0, tzinfo=BEIJING)
        self.calls = []
        self.service = Analytics(self.root, clock=lambda: self.moment,
                                 launcher=lambda root, ident: self.calls.append(ident) or 123,
                                 liveness=lambda pid: False)

    def tearDown(self):
        self.service.close()
        self.tmp.cleanup()

    def report(self, job, changes=None):
        return {"version": 1, "id": job["report_id"], "privacy": "local_only",
                "created_at": self.moment.isoformat(), "title": "测试复盘",
                "period": {"start": (self.moment-timedelta(days=28)).isoformat(), "end": self.moment.isoformat()},
                "account": {"handle": "owner"}, "status": "baseline", "summary": "测试",
                "coverage": {}, "metrics": [], "highlights": [], "rankings": [], "hypotheses": [],
                "strategy_changes": changes or [], "validation": [], "sources": [],
                "limitations": [], "comparisons": [], "posts": []}

    def test_default_three_days_persists_after_reload(self):
        self.assertEqual(self.service.status()["settings"]["interval_days"], 3)
        due = self.service.status()["settings"]["next_run_at"]
        self.moment += timedelta(days=1)
        other = Analytics(self.root, clock=lambda: self.moment, launcher=lambda *_: 123)
        self.assertEqual(other.status()["settings"]["next_run_at"], due)
        self.assertIsNone(self.service.tick())

    def test_concurrent_manual_requests_launch_one_worker(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as workers:
            jobs = list(workers.map(lambda _: self.service.start(), range(12)))
        self.assertEqual(len(set(job["id"] for job in jobs)), 1)
        self.assertEqual(len(self.calls), 1)

    def test_missed_schedule_runs_once_not_a_catchup_burst(self):
        self.moment += timedelta(days=20)
        job = self.service.tick()
        self.assertEqual(job["source"], "scheduled")
        self.assertEqual(self.service.tick()["id"], job["id"])
        self.service.finish(job["id"], self.report(job))
        self.assertIsNone(self.service.tick())
        self.assertEqual(self.service.status()["settings"]["next_run_at"],
                         (self.moment+timedelta(days=3)).isoformat())

    def test_settings_validated_and_cadence_changes(self):
        for enabled, interval in [(1,3),(True,0),(True,31),(True,True),(False,3.5)]:
            with self.assertRaises(ValueError):
                self.service.settings(enabled, interval)
        self.service.settings(False, 2)
        self.moment += timedelta(days=4)
        self.assertIsNone(self.service.tick())
        self.service.settings(True, 2)
        self.assertIsNone(self.service.tick())

    def test_crash_creates_report_and_manual_reuses_workspace(self):
        job = self.service.start()
        self.moment += timedelta(minutes=3)
        self.service.recover()
        self.assertEqual(self.service.status()["job"]["state"], "failed")
        reports = self.service.report_list()["items"]
        self.assertEqual(len(reports), 1)
        self.assertIn("中断", self.service.report(reports[0]["id"])["summary"])
        retry = self.service.start()
        self.assertEqual(retry["id"], job["id"])
        self.assertNotEqual(retry["report_id"], job["report_id"])

    def test_blocked_never_auto_reclaims_user_space(self):
        job = self.service.start()
        self.service.fail(job["id"], "请先登录", blocked=True)
        self.moment += timedelta(days=4)
        self.assertIsNone(self.service.tick())
        retry = self.service.start()
        self.assertTrue(self.service.job(retry["id"])["resume_user_confirmed"])
        self.assertEqual(retry["id"], job["id"])

    def test_every_attempt_retains_immutable_report_beyond_five_days(self):
        first = self.service.start()
        self.service.fail(first["id"], "第一次采集失败")
        self.moment += timedelta(days=9)
        second = self.service.start()
        self.service.finish(second["id"], self.report(second))
        self.assertEqual(len(self.service.report_list()["items"]), 2)
        self.assertEqual(self.service.report(first["report_id"])["summary"], "第一次采集失败")

    def test_owner_is_derived_and_mismatch_rejected(self):
        with self.assertRaises(ValueError):
            self.service.account()
        self.assertEqual(self.service.account({"Owner"}), "owner")
        self.assertEqual(self.service.account(), "owner")
        with self.assertRaises(ValueError):
            self.service.account({"another"})
        with self.assertRaises(ValueError):
            self.service.account({"owner","another"})

    def test_project_storage_and_report_traversal_rejected(self):
        with self.assertRaises(ValueError):
            Analytics(PROJECT / "site/private-analytics-test")
        with self.assertRaises(ValueError):
            self.service.report("../secret.json")
        with self.assertRaises(FileNotFoundError):
            self.service.report("review-doesnotexist")

    def test_bounded_change_rollback_and_expiry(self):
        baseline = self.service.start()
        self.service.finish(baseline["id"], self.report(baseline))
        self.moment += timedelta(days=3)
        change = {"dimension":"scope","value":"ai","previous_weight":1.0,"new_weight":1.05,
                  "expires_at":(self.moment+timedelta(days=14)).isoformat(),
                  "supporting_report":baseline["report_id"],"group_n":5,"control_n":5,
                  "evidence":["https://x.com/owner/status/1"],"reason":"重复样本支持"}
        job = self.service.start()
        report = self.report(job, [change])
        self.service.finish(job["id"], report)
        active = self.service.status()["active_strategy"]
        self.assertEqual(active["entries"][0]["new_weight"], 1.05)
        self.assertEqual(active["entries"][0]["report_id"], job["report_id"])
        self.assertEqual(self.service.status()["strategy_history"][0]["revision"], active["revision"])
        self.assertEqual(self.service.policy()["weights"]["scope"]["ai"], 1.05)
        context = selection_context(self.root, at=self.moment)
        self.assertAlmostEqual(priority_delta({"scope":"ai"},context,at=self.moment),1)
        self.assertNotIn("owner", json.dumps(context))
        self.service.rollback(active["revision"])
        self.assertTrue(self.service.status()["strategy_history"][0]["rolled_back"])
        self.assertEqual(self.service.status()["strategy_history"][0]["report_id"], job["report_id"])
        self.assertEqual(self.service.policy()["weights"], {})
        with self.assertRaises(RuntimeError):
            self.service.rollback(active["revision"])
        self.assertFalse(self.service.report(job["report_id"])["strategy_changes"][0]["active"])
        self.moment += timedelta(days=15)
        self.assertEqual(priority_delta({"scope":"ai"}, context, at=self.moment),0)

    def test_invalid_strategy_never_applied(self):
        job = self.service.start()
        change = {"dimension":"scope","value":"ai","previous_weight":1.0,"new_weight":99,
                  "expires_at":(self.moment+timedelta(days=14)).isoformat(),"group_n":100,"control_n":100,"reason":"超出允许范围","evidence":[]}
        self.service.finish(job["id"],self.report(job,[change]))
        self.assertEqual(self.service.policy()["weights"],{})
        self.assertIsNone(self.service.status()["active_strategy"])

    def test_publication_metadata_only_comes_from_confirmed_receipts(self):
        publication = self.root / "publications"
        publication.mkdir()
        rows = [
          {"event":"good","entry_snapshot":{"scope":"ai","media":{"type":"video"}},
           "platforms":{"x":{"state":"published","url":"https://x.com/owner/status/123"}}},
          {"event":"source-only","entry_snapshot":{"url":"https://x.com/source/status/999"},
           "platforms":{"x":{"state":"prepared","url":"https://x.com/owner/status/124"}}},
        ]
        for i, row in enumerate(rows):
            (publication/f"job-{i}.json").write_text(json.dumps(row),encoding="utf-8")
        posts = publication_posts(publication)
        self.assertEqual([post["id"] for post in posts],["123"])
        self.assertIsNone(posts[0]["published_at"])


class ApiTests(unittest.TestCase):
    report = ServiceTests.report

    def setUp(self):
        ServiceTests.setUp(self)
        self.server = ThreadingHTTPServer(("127.0.0.1",0),PreviewHandler)
        self.server.analytics = self.service
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever,daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        ServiceTests.tearDown(self)

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1",self.port)
        connection.request(method,path,body,headers or {})
        response = connection.getresponse()
        result = response.status,dict(response.getheaders()),response.read()
        connection.close()
        return result

    def test_private_api_origin_token_no_store_and_no_static_fallback(self):
        status, headers, body = self.request("GET","/api/analytics/status")
        self.assertEqual(status,200)
        self.assertEqual(headers["Cache-Control"],"no-store")
        self.assertNotIn("account_handle",body.decode())
        status,_,_ = self.request("GET","/api/analytics/reports",headers={"Origin":"https://evil.example"})
        self.assertEqual(status,403)
        status,_,_ = self.request("GET","/api/analytics/reports",headers={"Host":"evil.example"})
        self.assertEqual(status,403)
        headers = {"Origin":f"http://127.0.0.1:{self.port}","Content-Type":"application/json"}
        self.assertEqual(self.request("POST","/api/analytics",'{"action":"analyze"}',headers)[0],403)
        headers["X-X-Picks-Action"]="analytics"
        status,_,body = self.request("POST","/api/analytics",'{"action":"analyze"}',headers)
        self.assertEqual(status,202)
        self.assertEqual(json.loads(body)["job"]["state"],"queued")
        self.assertEqual(self.request("GET","/api/analytics/report?id=../secret")[0],400)

    def test_settings_before_first_job_and_markdown_download(self):
        headers = {"Origin":f"http://127.0.0.1:{self.port}","Content-Type":"application/json","X-X-Picks-Action":"analytics"}
        self.assertEqual(self.request("POST","/api/analytics",'{"action":"settings","enabled":false,"interval_days":5}',headers)[0],200)
        job = self.service.start()
        self.service.finish(job["id"],self.report(job))
        status,headers,body = self.request("GET","/api/analytics/report?id="+job["report_id"]+"&format=md")
        self.assertEqual(status,200)
        self.assertIn("attachment",headers["Content-Disposition"])
        self.assertTrue(body.startswith("# 测试".encode()))
        self.assertEqual(self.request("GET","/api/analytics/report?id=x&id=y")[0],400)


if __name__ == "__main__":
    unittest.main()
