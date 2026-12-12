import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import host_research as host
import regenerate

JOB="a"*32

def evidence():
    return {"version":1,"owner":host.OWNER,"job_id":JOB,"state":"ready","space_id":17,
            "observed_at":"2026-12-11T07:00:00Z",
            "channels":[{"name":channel,"status":"observed","url":"https://x.com/home","posts":[{
                "source_url":"https://x.com/author/status/2123456789012345678",
                "source_id":"2123456789012345678","channel":channel,"original_media_verified":False,
                "text":"Observed post","truncated":True}]} for channel in host.CHANNELS]}

class HostResearchTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.job=Path(self.temp.name)/JOB
        self.work=self.job/"work"
        self.work.mkdir(parents=True)
        self.progress={"completed":0,"target":50,"space_id":None,"blocked":{
            "kind":"permission","reason":"Ego CLI failed to connect to the host bootstrap","space_id":None}}
        self.put(self.work/"progress.json",self.progress)
        self.put(self.job/"host-observations.json",evidence())
        self.put(self.job/"host-space.json",{"owner":host.OWNER,"job_id":JOB,"state":"closed","space_id":17})
    def put(self,path,value):
        path.write_text(json.dumps(value),encoding="utf8")
    def test_legacy_partial_progress_string_is_not_a_browser_blocker(self):
        self.put(self.work/"progress.json", {"completed":36,"target":50,"stage":"partial_verified","blocked":"尚缺14条作品","space_id":17})
        with patch("draft_bridge.ego_browser",return_value=Path("fixture-ego.exe")), patch("host_research.subprocess.run",return_value=SimpleNamespace(returncode=0)):
            result=host.acquire_host_evidence(self.job,self.work)
        self.assertEqual(result["state"],"ready")
        self.assertEqual(regenerate.research_block(self.work),"")
        self.assertEqual(json.loads((self.work/"progress.json").read_text(encoding="utf8"))["completed"],36)

    def test_bootstrap_failure_is_not_a_real_permission_handoff(self):
        self.assertTrue(host.bootstrap_block(self.progress))
        self.assertEqual(regenerate.research_block(self.work),"")
        self.progress["blocked"]["space_id"]=17
        self.put(self.work/"progress.json",self.progress)
        self.assertFalse(host.bootstrap_block(self.progress))
        self.assertIn("bootstrap",regenerate.research_block(self.work))
    def test_verified_host_snapshot_clears_only_bootstrap_error(self):
        candidate=self.work/"candidate.json"
        candidate.write_bytes(b"saved existing work")
        with patch("draft_bridge.ego_browser",return_value=Path("ego-browser.exe")),patch.object(host.subprocess,"run",return_value=SimpleNamespace(returncode=0)) as run:
            result=host.acquire_host_evidence(self.job,self.work)
        self.assertEqual(result,evidence())
        self.assertEqual(json.loads((self.work/"host-observations.json").read_text(encoding="utf8")),result)
        self.assertIsNone(json.loads((self.work/"progress.json").read_text(encoding="utf8"))["blocked"])
        self.assertEqual(candidate.read_bytes(),b"saved existing work")
        self.assertEqual(len(list(self.job.glob("bootstrap-block-*.json"))),1)
        self.assertIn("nodejs",run.call_args.args[0])
        self.assertIn("research_channels.mjs",(self.job/"host-channel-launcher.mjs").read_text(encoding="utf8"))
    def test_actual_human_blocker_never_creates_replacement_space(self):
        self.progress["blocked"]={"kind":"captcha","reason":"Please verify","space_id":17}
        self.put(self.work/"progress.json",self.progress)
        with patch.object(host.subprocess,"run") as run:
            with self.assertRaisesRegex(RuntimeError,"人工"):
                host.acquire_host_evidence(self.job,self.work)
            run.assert_not_called()
    def test_failed_host_keeps_original_progress(self):
        with patch("draft_bridge.ego_browser",return_value=Path("ego-browser.exe")),patch.object(host.subprocess,"run",return_value=SimpleNamespace(returncode=1)):
            with self.assertRaisesRegex(RuntimeError,"宿主"):
                host.acquire_host_evidence(self.job,self.work)
        self.assertEqual(json.loads((self.work/"progress.json").read_text(encoding="utf8")),self.progress)
        self.assertFalse((self.work/"host-observations.json").exists())
    def test_unclosed_space_does_not_mark_research_ready(self):
        self.put(self.job/"host-space.json",{"owner":host.OWNER,"job_id":JOB,"state":"closing","space_id":17})
        with patch("draft_bridge.ego_browser",return_value=Path("ego-browser.exe")),patch.object(host.subprocess,"run",return_value=SimpleNamespace(returncode=0)):
            with self.assertRaisesRegex(RuntimeError,"关闭"):
                host.acquire_host_evidence(self.job,self.work)
    def test_partial_or_invented_evidence_is_rejected(self):
        incomplete=evidence()
        incomplete["channels"].pop()
        with self.assertRaises(ValueError):host.validate_evidence(incomplete,JOB)
        invented=evidence()
        invented["channels"][0]["posts"][0]["original_media_verified"]=True
        with self.assertRaises(ValueError):host.validate_evidence(invented,JOB)
