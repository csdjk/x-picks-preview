"""Real orchestration and HTTP history invariants with fake browser runners."""
import copy
import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from publisher import Publisher, media_for_job
from publication_history import aggregate, retain_media, verified_asset
from platform_copy import default_copy, PLATFORM_ORDER
import test_publisher as harness
from test_publisher import RecordingRunner, finish, request, ENTRY, COPY, EDITION, EVENT, URLS
import test_publisher_http as http_harness
from test_publisher_http import ORIGIN


NEXT_EDITION = "2026-12-10T08:00:00+08:00"


class PublisherHistoryTests(unittest.TestCase):
    setUp = harness.PublisherTest.setUp
    finish_workers = harness.PublisherTest.finish_workers
    loader = harness.PublisherTest.loader
    materialize = harness.PublisherTest.materialize
    create = harness.PublisherTest.create
    gate = harness.PublisherTest.gate
    wait_idle = harness.PublisherTest.wait_idle
    status = harness.PublisherTest.status
    persisted = harness.PublisherTest.persisted

    def record(self, publisher):
        items = publisher.history()["items"]
        self.assertEqual(len(items), 1)
        return items[0]

    def test_prepared_platforms_are_not_required_to_complete_selected_publication(self):
        publisher, runner = self.create()
        started = publisher.submit(request("prepare", PLATFORM_ORDER, include_copy=False))
        self.wait_idle(publisher)
        self.assertEqual(publisher.history()["items"], [])
        publisher.submit(request("publish", ("x",), job_id=started["id"]))
        self.wait_idle(publisher)
        record = self.record(publisher)
        self.assertEqual(record["publish_targets"], ["x"])
        self.assertTrue(record["completed"])
        self.assertTrue(record["has_success"])
        self.assertEqual(record["platforms"]["xhs"]["state"], "ready")
        self.assertIsNotNone(record["platforms"]["x"]["published_at"])
        self.assertTrue(self.status(publisher)["job"]["completed"])

    def test_partial_success_keeps_entire_plan_through_retry_and_preparation(self):
        def partial(value, notify, root):
            return {"platforms": {"x": {"state": "published", "url": URLS["x"]},
                                  "xhs": {"state": "error", "message": "上传失败"}}}
        publisher, _ = self.create(partial)
        started = publisher.submit(request())
        self.wait_idle(publisher)
        first = self.record(publisher)
        self.assertFalse(first["completed"])
        self.assertEqual(first["publish_targets"], ["x", "xhs"])
        publisher.submit(request("prepare", ("douyin",), include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(self.record(publisher)["publish_targets"], ["x", "xhs"])
        publisher.submit(request("retry", ("xhs",), include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        result = self.record(publisher)
        self.assertTrue(result["completed"])
        self.assertEqual(result["platforms"]["x"]["published_at"], first["platforms"]["x"]["published_at"])
        self.assertEqual(result["platforms"]["x"]["copy"], COPY["x"])

    def test_new_explicit_target_revives_pending_but_history_keeps_success(self):
        def failed(value, notify, root):
            return {"platforms": {"xhs": {"state": "error", "message": "稍后重试"}}}
        publisher, _ = self.create(finish, finish, failed)
        started = publisher.submit(request("publish", ("x",)))
        self.wait_idle(publisher)
        sent = self.record(publisher)
        publisher.submit(request("prepare", ("xhs",), job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertTrue(self.record(publisher)["completed"])
        publisher.submit(request("publish", ("x", "xhs"), job_id=started["id"]))
        self.wait_idle(publisher)
        record = self.record(publisher)
        self.assertTrue(record["has_success"])
        self.assertFalse(record["completed"])
        self.assertEqual(record["publish_targets"], ["x", "xhs"])
        self.assertEqual(record["platforms"]["x"], sent["platforms"]["x"])

    def test_no_success_is_inferred_from_ready_uncertain_or_prepare_receipts(self):
        def unauthorized(value, notify, root):
            return {"platforms": {"x": {"state": "published", "url": URLS["x"]}}}
        publisher, _ = self.create(unauthorized)
        publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        self.assertEqual(publisher.history()["items"], [])

        def uncertain(value, notify, root):
            notify({"platform": "x", "state": "publishing"})
            raise TimeoutError("Lost receipt")
        publisher, _ = self.create(uncertain, root=self.root / "uncertain")
        publisher.submit(request("publish", ("x",)))
        self.wait_idle(publisher)
        record = self.record(publisher)
        self.assertFalse(record["has_success"])
        self.assertFalse(record["completed"])
        self.assertIsNone(record["published_at"])

    def test_cross_edition_sends_only_new_platform_and_preserves_original_success(self):
        publisher, runner = self.create()
        publisher.submit(request("publish", ("x",)))
        self.wait_idle(publisher)
        first = self.record(publisher)
        self.entry["title"], self.entry["body"] = "新一批重新改过的标题", "这是新一批的稿件。"
        edited = copy.deepcopy(COPY)
        edited["x"]["body"] = "这不是当时发出去的文案。"
        started = publisher.submit(request("publish", ("x", "xhs"), edition=NEXT_EDITION, copy=edited))
        self.wait_idle(publisher)
        record = self.record(publisher)
        self.assertEqual(runner.calls[-1]["platforms"], ["xhs"])
        self.assertTrue(record["completed"])
        self.assertEqual(record["editions"], [EDITION, NEXT_EDITION])
        self.assertEqual(record["entry"], first["entry"])
        self.assertEqual(record["platforms"]["x"]["copy"], COPY["x"])
        self.assertEqual(record["platforms"]["x"]["published_at"], first["platforms"]["x"]["published_at"])
        self.assertEqual(record["job_id"], first["job_id"])
        self.assertEqual(record["latest_job_id"], started["id"])

    def test_cross_edition_unknown_result_remains_locked_and_not_sent(self):
        def uncertain(value, notify, root):
            notify({"platform": "x", "state": "publishing"})
            raise TimeoutError("Lost receipt")
        publisher, runner = self.create(uncertain)
        publisher.submit(request("publish", ("x",)))
        self.wait_idle(publisher)
        duplicate = publisher.submit(request("publish", ("x",), edition=NEXT_EDITION))
        self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 1)
        self.assertNotIn(duplicate["state"], {"queued", "running"})
        self.assertEqual(duplicate["platforms"]["x"]["state"], "uncertain")
        self.assertFalse(self.record(publisher)["has_success"])

    def test_legacy_uncertain_without_platform_intent_is_locked_across_editions(self):
        root = self.root / "legacy-uncertain"
        root.mkdir()
        job = {
            "id": "b" * 32, "event": EVENT, "edition": EDITION,
            "intent": "publish", "state": "error", "updated_at": 1700000000,
            "platforms": {"x": {"state": "uncertain", "can_retry": False}},
            "copy": {"x": copy.deepcopy(COPY["x"])},
        }
        (root / ("job-" + job["id"] + ".json")).write_text(json.dumps(job), encoding="utf-8")
        publisher, runner = self.create(root=root)
        result = publisher.submit(request("publish", ("x",), edition=NEXT_EDITION))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls, [])
        self.assertEqual(result["platforms"]["x"]["state"], "uncertain")
        self.assertFalse(self.record(publisher)["has_success"])
        self.assertEqual(self.record(publisher)["publish_targets"], ["x"])

    def test_missing_legacy_context_and_time_remain_explicitly_unknown(self):
        root = self.root / "legacy"
        root.mkdir()
        job = {
            "id": "a" * 32, "event": EVENT, "edition": EDITION,
            "intent": "publish", "state": "completed", "updated_at": 1700000000,
            "platforms": {"x": {"state": "published", "url": URLS["x"]}},
            "copy": {"x": copy.deepcopy(COPY["x"])},
        }
        (root / ("job-" + job["id"] + ".json")).write_text(json.dumps(job), encoding="utf-8")
        def gone(*args):
            raise ValueError("Archive unavailable")
        publisher = Publisher(root, runner=RecordingRunner(), loader=gone)
        self.publishers.append(publisher)
        record = self.record(publisher)
        self.assertTrue(record["completed"])
        self.assertIsNone(record["published_at"])
        self.assertIsNone(record["platforms"]["x"]["published_at"])
        self.assertIsNone(record["entry"])
        self.assertFalse(record["context_available"])
        self.assertFalse(record["media_available"])

    def test_history_media_and_snapshot_survive_cache_cleanup_and_missing_archive(self):
        video = b"retained original demo bytes"
        sha = hashlib.sha256(video).hexdigest()
        self.entry["media"] = {"type": "video", "path": "media/" + sha + ".mp4", "sha256": sha,
                               "filename": "original.mp4", "source": "https://x.com/artist/status/1234567890123456789"}
        def materialize(archives, cache, job):
            file = cache / (sha + ".mp4")
            file.write_bytes(video)
            return {p: {"text": job["copy"][p]["body"], "media_file": str(file), "mime": "video/mp4"}
                    for p in job["requested"]}
        publisher, _ = self.create(materialize=materialize)
        publisher.submit(request("publish", ("x",)))
        self.wait_idle(publisher)
        record = self.record(publisher)
        self.assertTrue(record["media_available"])
        media_name = record["media_urls"]["path"].rsplit("/", 1)[1]
        self.assertEqual(publisher.history_media(media_name).read_bytes(), video)
        for file in publisher.cache.iterdir():
            file.unlink()
        def gone(*args):
            raise ValueError("Archive unavailable")
        runner = RecordingRunner()
        restarted = Publisher(publisher.root, runner=runner, loader=gone, materialize=media_for_job)
        self.publishers.append(restarted)
        restored = restarted.status(EDITION, EVENT, record["job_id"])
        self.assertEqual(restored["copy"]["x"], COPY["x"])
        restarted.submit(request("prepare", ("xhs",), job_id=record["job_id"]))
        self.wait_idle(restarted)
        self.assertEqual(runner.calls[-1]["actions"], {"xhs": "prepare"})
        self.assertEqual(Path(runner.calls[-1]["copy"]["xhs"]["media_file"]).read_bytes(), video)
        self.assertTrue(self.record(restarted)["completed"])
        self.assertEqual(self.record(restarted)["entry"], record["entry"])

    def test_real_materializer_must_retain_media_before_calling_runner(self):
        sha = "a" * 64
        self.entry["media"] = {"type": "video", "path": "media/" + sha + ".mp4", "sha256": sha,
                               "filename": "original.mp4"}
        publisher, runner = self.create(materialize=media_for_job)
        with patch("publisher.prepare_request", return_value={"media_file": str(publisher.cache / (sha + ".mp4")),
                                                              "mime": "video/mp4"}), \
             patch("publisher.find_entry", return_value=(self.root / "missing.zip", self.entry,
                                                        {self.entry["media"]["path"]: sha})):
            publisher.submit(request("publish", ("x",)))
            self.wait_idle(publisher)
        self.assertEqual(runner.calls, [])
        record = self.record(publisher)
        self.assertFalse(record["has_success"])
        self.assertIsNone(record["published_at"])
        self.assertEqual(record["platforms"]["x"]["state"], "error")

    def test_latest_platform_activity_wins_when_an_older_edition_is_retried(self):
        def fail(value, notify, root):
            return {"platforms": {"xhs": {"state": "error", "message": "重试这一稿"}}}
        publisher, runner = self.create(fail)
        old = publisher.submit(request("publish", ("xhs",)))
        self.wait_idle(publisher)
        publisher.submit(request("prepare", ("xhs",), edition=NEXT_EDITION))
        self.wait_idle(publisher)
        entered, release = self.gate()
        def resumed(value, notify, root):
            notify({"platform": "xhs", "state": "publishing"})
            entered.set()
            self.assertTrue(release.wait(3))
            return {"platforms": {"xhs": {"state": "published", "url": URLS["xhs"]}}}
        runner.handlers.append(resumed)
        publisher.submit(request("retry", ("xhs",), job_id=old["id"]))
        self.assertTrue(entered.wait(3))
        record = self.record(publisher)
        self.assertEqual(record["platforms"]["xhs"]["state"], "publishing")
        self.assertEqual(record["platforms"]["xhs"]["job_id"], old["id"])
        self.assertEqual(record["resume_job_id"], old["id"])
        self.assertEqual(record["resume_edition"], EDITION)
        release.set()
        self.wait_idle(publisher)
        self.assertTrue(self.record(publisher)["completed"])

    def test_opening_success_never_replaces_receipt_url_copy_or_first_time(self):
        def reopened(value, notify, root):
            return {"platforms": {"x": {"state": "published", "url": "https://x.com/home"}}}
        publisher, _ = self.create(finish, reopened)
        started = publisher.submit(request("publish", ("x",)))
        self.wait_idle(publisher)
        first = self.record(publisher)["platforms"]["x"]
        changed = copy.deepcopy(COPY)
        changed["x"]["body"] = "不能覆盖历史发送内容。"
        publisher.submit(request("open", ("x",), job_id=started["id"], copy=changed))
        self.wait_idle(publisher)
        final = self.record(publisher)["platforms"]["x"]
        self.assertEqual(final["url"], first["url"])
        self.assertEqual(final["copy"], first["copy"])
        self.assertEqual(final["published_at"], first["published_at"])
        self.assertGreaterEqual(final["updated_at"], first["updated_at"])

    def test_client_markers_cannot_forge_a_confirmed_receipt(self):
        publisher, runner = self.create()
        for field, value in (("state", "published"), ("published_at", 1700000000),
                             ("record", {"completed": True}), ("platform_results", {"x": {"state": "published"}})):
            with self.subTest(field=field):
                with self.assertRaises(ValueError):
                    publisher.submit(request("publish", ("x",), **{field: value}))
        self.assertEqual(runner.calls, [])
        self.assertEqual(publisher.history()["items"], [])

    def test_tampered_or_outside_cache_files_are_never_exposed(self):
        cache = self.root / "cache"
        cache.mkdir()
        history = self.root / "history"
        history.mkdir()
        content = b"original"
        name = hashlib.sha256(content).hexdigest() + ".mp4"
        outside = self.root / name
        outside.write_bytes(content)
        job = {"entry_snapshot": {"media": None}}
        names, saved = retain_media(cache, history, job, {"x": {"media_file": str(outside)}})
        self.assertEqual(saved, {})
        (history / name).write_bytes(b"tampered")
        self.assertIsNone(verified_asset(history, name))
        self.assertIsNone(verified_asset(history, "../" + name))


class PublisherHistoryHttpTests(unittest.TestCase):
    setUpClass = classmethod(http_harness.PublisherHttpTests.setUpClass.__func__)
    tearDownClass = classmethod(http_harness.PublisherHttpTests.tearDownClass.__func__)
    request = http_harness.PublisherHttpTests.request

    def setUp(self):
        from unittest.mock import Mock
        self.publisher = Mock(spec=["history", "history_media", "submit", "status"])
        self.publisher.history.return_value = {"version": 1, "items": []}
        self.server.publisher = self.publisher
        self.server.regenerator = Mock(spec=["start", "status"])
        self.headers = {"Origin": ORIGIN, "X-X-Picks-Action": "publish", "Content-Type": "application/json"}
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.content = b"0123456789"
        self.name = hashlib.sha256(self.content).hexdigest() + ".mp4"
        self.path = Path(self.temp.name) / self.name
        self.path.write_bytes(self.content)
        self.publisher.history_media.return_value = self.path

    def test_history_is_read_only_has_cors_and_never_starts_work(self):
        status, headers, body = self.request("GET", "/api/publish/history", {"Origin": ORIGIN})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"version": 1, "items": []})
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Access-Control-Allow-Origin"], ORIGIN)
        self.assertEqual(self.request("POST", "/api/publish/history", self.headers, b"{}")[0], 405)
        self.assertEqual(self.request("GET", "/api/publish/history?event=other", self.headers)[0], 400)
        self.publisher.submit.assert_not_called()
        self.server.regenerator.start.assert_not_called()

    def test_history_and_media_enforce_same_origin_host_for_all_methods(self):
        for path in ("/api/publish/history", "/api/publish/media/" + self.name):
            for method in ("GET", "HEAD", "OPTIONS", "POST"):
                for extra in ({"Origin": "https://evil.example"}, {"Host": "evil.example"}):
                    with self.subTest(path=path, method=method, extra=extra):
                        status, _, _ = self.request(method, path, {**self.headers, **extra})
                        self.assertEqual(status, 403)
        self.publisher.history.assert_not_called()
        self.publisher.history_media.assert_not_called()

    def test_history_video_supports_seek_ranges_and_safe_filename_only(self):
        url = "/api/publish/media/" + self.name
        status, headers, body = self.request("GET", url, {**self.headers, "Range": "bytes=2-5"})
        self.assertEqual(status, 206)
        self.assertEqual(body, b"2345")
        self.assertEqual(headers["Content-Range"], "bytes 2-5/10")
        self.assertEqual(headers["Accept-Ranges"], "bytes")
        self.assertEqual(headers["Access-Control-Allow-Origin"], ORIGIN)
        self.assertEqual(self.request("HEAD", url, self.headers)[0], 200)
        self.assertEqual(self.request("GET", url, {**self.headers, "Range": "bytes=99-100"})[0], 416)
        self.assertEqual(self.request("POST", url, self.headers, b"{}")[0], 405)
        for bad in ("../workspace.json", "%2e%2e%2fworkspace.json", self.name + "?path=private", "a.mp4"):
            self.assertEqual(self.request("GET", "/api/publish/media/" + bad, self.headers)[0], 400)
        self.server.regenerator.start.assert_not_called()
