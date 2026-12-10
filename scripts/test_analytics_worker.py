import copy
import json
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from analytics_service import Analytics, BEIJING
from analytics_worker import run_job

class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.now = datetime(2026,12,10,10,tzinfo=BEIJING)
        self.service = Analytics(self.root, clock=lambda:self.now,launcher=lambda *_:123)
        self.owner = [{"author":"owner","id":"123","url":"https://x.com/owner/status/123","scope":"ai"}]
        self.raw = {
          "version":1,"platform":"x","account":{"handle":"owner"},
          "window":{"start":(self.now-timedelta(days=28)).isoformat(),"end":self.now.isoformat()},
          "collected_at":self.now.isoformat(),
          "posts":[{"id":"123","url":"https://x.com/owner/status/123","author":"owner",
             "published_at":(self.now-timedelta(days=8)).isoformat(),"published_precision":"second",
             "text":"原始作品正文","scope":"ai","scope_source":"verified_content","kind":"post","media_type":"video",
             "metrics":{"impressions":500,"likes":10,"replies":1,"reposts":2,"engagements":15,"bookmarks":2},
             "metric_precision":{"impressions":"exact","likes":"exact","replies":"exact","reposts":"exact","engagements":"exact","bookmarks":"exact"},
             "metrics_source":"post_analytics","observed_at":self.now.isoformat(),
             "evidence":[{"url":"https://x.com/owner/status/123","observed_at":self.now.isoformat(),"label":"原帖"}]}],
          "coverage":{"observed_posts":1,"unavailable":[],"notes":[]}
        }
    def tearDown(self):
        self.temp.cleanup()

    def test_verified_snapshot_survives_normalization_and_space_closes_separately(self):
        calls=[]
        def collector(request,method="collectAnalytics",**kwargs):
            calls.append(method)
            if method=="collectAnalytics":
                raw={**copy.deepcopy(self.raw),"collection":{"job_id":request["job_id"]}}
                Path(request["output_file"]).write_text(json.dumps(raw),encoding="utf-8")
                return raw
            original=json.loads(Path(request["output_file"]).read_text(encoding="utf-8"))
            self.assertEqual(original["collection"]["job_id"],request["job_id"])
            return {"closed":True}
        job=self.service.start()
        with patch("analytics_worker.publication_posts",return_value=self.owner),patch("analytics_narrative.enrich_report",side_effect=lambda r,*a,**k:r):
            run_job(self.service,job["id"],collector=collector)
        self.assertEqual(calls,["collectAnalytics","finishAnalyticsSpace"])
        self.assertEqual(self.service.status()["job"]["state"],"ready")
        report=self.service.report(job["report_id"])
        self.assertTrue(report["workspace_closed"])
        self.assertEqual(report["posts"][0]["text"],"原始作品正文")

    def test_login_block_keeps_space_and_archives_one_failure(self):
        calls=[]
        def collector(request,method="collectAnalytics",**kwargs):
            calls.append(method)
            error=RuntimeError("sign-in required")
            error.code="ANALYTICS_LOGIN_REQUIRED"
            raise error
        job=self.service.start()
        with patch("analytics_worker.publication_posts",return_value=self.owner):
            run_job(self.service,job["id"],collector=collector)
        self.assertEqual(calls,["collectAnalytics"])
        self.assertEqual(self.service.status()["job"]["state"],"blocked")
        self.assertIsNone(self.service.status()["settings"]["next_run_at"])
        self.assertEqual(len(self.service.report_list()["items"]),1)

    def test_wrong_account_never_analyzed_or_closed(self):
        def collector(request,method="collectAnalytics",**kwargs):
            self.assertEqual(method,"collectAnalytics")
            raw=copy.deepcopy(self.raw)
            raw["account"]["handle"]="another"
            return raw
        job=self.service.start()
        with patch("analytics_worker.publication_posts",return_value=self.owner):
            run_job(self.service,job["id"],collector=collector)
        self.assertEqual(self.service.status()["job"]["state"],"failed")
        self.assertFalse(self.service.report(job["report_id"])["strategy_changes"])

    def test_ai_failure_preserves_computed_report_and_warning(self):
        def collector(request,method="collectAnalytics",**kwargs):
            return copy.deepcopy(self.raw) if method=="collectAnalytics" else {"closed":True}
        job=self.service.start()
        with patch("analytics_worker.publication_posts",return_value=self.owner),patch("analytics_narrative.enrich_report",side_effect=TimeoutError):
            run_job(self.service,job["id"],collector=collector)
        report=self.service.report(job["report_id"])
        self.assertEqual(self.service.status()["job"]["state"],"ready")
        self.assertEqual(report["ai_analysis"]["status"],"unavailable")
        self.assertIn("warning",report["ai_analysis"])
        self.assertEqual(report["posts"][0]["metrics"]["impressions"],500)

if __name__=="__main__":
    unittest.main()
