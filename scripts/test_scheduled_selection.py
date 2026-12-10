"""Cadence and safe CLI handoff without starting research."""
import argparse
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import URLError

import scheduled_selection as scheduled
from batch import BEIJING


class ScheduledSelectionTests(unittest.TestCase):
    def args(self, **values):
        return argparse.Namespace(slot=None, port=18741, dry_run=False, wait=0, **values)

    def test_three_slots_and_next_morning_are_distinct(self):
        for hour in (6, 12, 18):
            now = datetime(2026, 12, 10, hour, tzinfo=BEIJING)
            slot, delay = scheduled.intended_slot(now)
            self.assertEqual(slot, now.isoformat())
            self.assertEqual(delay, 0)
        now = datetime(2026, 12, 11, 0, 20, tzinfo=BEIJING)
        self.assertEqual(scheduled.intended_slot(now)[0], "2026-12-10T18:00:00+08:00")

    def test_early_scheduler_wake_waits_for_upcoming_slot(self):
        for hour in (6, 12, 18):
            expected = datetime(2026, 12, 10, hour, tzinfo=BEIJING)
            for seconds in (1, 123, 300):
                with self.subTest(hour=hour, seconds=seconds):
                    self.assertEqual(scheduled.intended_slot(expected-timedelta(seconds=seconds)),
                                     (expected.isoformat(), seconds))
        now = datetime(2026, 12, 10, 3, 58, tzinfo=timezone.utc)
        self.assertEqual(scheduled.intended_slot(now), ("2026-12-10T12:00:00+08:00", 120))

    def test_explicit_slot_cannot_be_far_future_or_off_schedule(self):
        now = datetime(2026, 12, 10, 11, 58, tzinfo=BEIJING)
        self.assertEqual(scheduled.intended_slot(now, "2026-12-10T12:00:00+08:00")[1], 120)
        for bad in ("2026-12-10T18:00:00+08:00", "2026-12-10T11:00:00+08:00",
                    "2026-12-01T06:00:00+08:00", "2026-12-10T06:00:00"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                scheduled.intended_slot(now, bad)

    def test_dry_run_does_not_touch_service_or_create_job(self):
        args = argparse.Namespace(slot=None, port=18741, dry_run=True, wait=0)
        forbidden = Mock(side_effect=AssertionError("dry-run performed an action"))
        result = scheduled.run(args, now=lambda: datetime(2026,12,10,11,58,tzinfo=BEIJING),
                               ensure=forbidden, request=forbidden, wait_slot=forbidden, wait_result=forbidden)
        self.assertEqual(result["slot"], "2026-12-10T12:00:00+08:00")
        self.assertTrue(result["dry_run"])

    def test_handoff_uses_current_edition_and_scheduled_slot(self):
        calls = []
        accepted = {"state":"queued", "job_id":"a"*32}
        def request(base, path, payload=None):
            calls.append((base,path,payload))
            return {"updated_at":"2026-12-10T06:45:00+08:00"} if payload is None else accepted
        wait = Mock()
        result = scheduled.run(self.args(), now=lambda: datetime(2026,12,10,12,tzinfo=BEIJING),
                               ensure=lambda port:f"http://127.0.0.1:{port}", request=request,
                               wait_slot=wait, wait_result=lambda base,job,seconds:job)
        self.assertEqual(result,accepted)
        self.assertEqual(calls[-1][2], {"edition":"2026-12-10T06:45:00+08:00",
                                      "source":"scheduled","slot":"2026-12-10T12:00:00+08:00"})
        wait.assert_called_once_with("2026-12-10T12:00:00+08:00")

    def test_wait_does_not_adopt_another_jobs_success(self):
        time = [0.0]
        accepted = {"state":"queued","job_id":"a"*32}
        result = scheduled.wait_for_result("http://127.0.0.1:18741",accepted,3,
                  request=lambda *args:{"state":"ready","job_id":"b"*32},
                  clock=lambda:time[0],sleep=lambda seconds:time.__setitem__(0,time[0]+seconds))
        self.assertTrue(result["wait_timed_out"])
        self.assertEqual(result["job_id"],accepted["job_id"])
        self.assertEqual(result["state"],"queued")

    def test_wait_returns_only_own_final_result(self):
        accepted = {"state":"running","job_id":"a"*32}
        final = {"state":"ready","job_id":"a"*32,"edition":"2026-12-10T12:30:00+08:00"}
        result=scheduled.wait_for_result("http://127.0.0.1:18741",accepted,3,
                                        request=lambda *args:final,sleep=Mock(),clock=lambda:0)
        self.assertEqual(result,final)

    def test_wait_for_slot_uses_bounded_interruptible_sleeps(self):
        t=[datetime(2026,12,10,11,59,58,tzinfo=BEIJING)]
        def sleep(seconds):
            self.assertLessEqual(seconds,1)
            t[0]+=timedelta(seconds=seconds)
        scheduled.wait_for_slot("2026-12-10T12:00:00+08:00",now=lambda:t[0],
                                sleep=sleep,clock=lambda:t[0].timestamp())
        self.assertEqual(t[0].hour,12)

    def test_submission_has_local_origin_and_action_header(self):
        payload={"edition":"2026-12-10T06:45:00+08:00","source":"scheduled","slot":"2026-12-10T12:00:00+08:00"}
        response=Mock()
        response.url="http://127.0.0.1:18741/api/regenerate"
        response.read.return_value=b'{"state":"queued","job_id":"accepted"}'
        from unittest.mock import MagicMock
        context=MagicMock()
        context.__enter__.return_value=response
        with patch.object(scheduled,"urlopen",return_value=context) as opened:
            scheduled.request_json("http://127.0.0.1:18741","/api/regenerate",payload)
        request=opened.call_args.args[0]
        self.assertEqual(request.get_header("Origin"),"http://127.0.0.1:18741")
        self.assertEqual(request.get_header("X-x-picks-action"),"regenerate")
        self.assertEqual(json.loads(request.data),payload)

    def test_existing_service_is_reused_and_wrong_service_not_replaced(self):
        spawn=Mock(side_effect=AssertionError("must not spawn"))
        def request(base,path):
            return {"state":"idle"} if path=="/api/regenerate" else {"version":1,"retention_days":5}
        self.assertEqual(scheduled.ensure_service(18741,request=request,spawn=spawn),
                         "http://127.0.0.1:18741")
        with self.assertRaisesRegex(RuntimeError,"不是选题服务"):
            scheduled.ensure_service(18741,request=lambda *args:{"unrelated":True},spawn=spawn)

    def test_absent_service_starts_only_preview_then_connects(self):
        calls=[0]
        def request(base,path):
            calls[0]+=1
            if calls[0]==1: raise URLError("connection refused")
            return {"state":"idle"} if path=="/api/regenerate" else {"version":1,"retention_days":5}
        process=Mock()
        process.poll.return_value=None
        spawn=Mock(return_value=process)
        with tempfile.TemporaryDirectory() as directory, patch.object(scheduled,"PROJECT",Path(directory)/"project"):
            scheduled.PROJECT.mkdir()
            self.assertEqual(scheduled.ensure_service(18741,request=request,spawn=spawn),"http://127.0.0.1:18741")
        command=spawn.call_args.args[0]
        self.assertIn("preview.py",command[2])
        self.assertNotIn("regenerate.py",command)
        self.assertEqual(spawn.call_count,1)


if __name__=="__main__":
    unittest.main()
