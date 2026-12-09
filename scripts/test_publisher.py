"""Publishing orchestration regression tests; no browser, network, or real posts."""
import copy
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from platform_copy import default_copy, length, validate_copy, validate_xhs
from publisher import Publisher


EDITION = "2026-12-09T20:58:29+08:00"
EVENT = "multi-platform-sample"
SOURCE = "0123456789abcdef" * 2
REPOSITORY = "https://github.com/example/visual-demo"
ENTRY = {
    "id": EVENT,
    "title": "手掌压下去，手指竟然自己停了！",
    "body": "这个效果居然能直接试！\n\n代码也放出来了。\n\n" + REPOSITORY,
    "scope": "game",
    "repository": REPOSITORY,
    "media": {"type": "video", "filename": "demo.mp4"},
}
COPY = {
    "x": {"body": "手指碰到凸起，真的自己停了！\n\n" + REPOSITORY},
    "xhs": {
        "title": "这个手势，竟然不用逐根摆！",
        "body": "只要挪动手掌！\n\n手指会顺着物体弯过去。\n\n" + REPOSITORY,
        "tags": ["游戏开发", "开源项目"],
    },
}
URLS = {
    "x": "https://x.com/example/status/1234567890123456789",
    "xhs": "https://www.xiaohongshu.com/explore/1234567890abcdef12345678",
}


def request(action="publish", platforms=("x", "xhs"), include_copy=True, **updates):
    value = {
        "action": action, "edition": EDITION, "event": EVENT,
        "platforms": list(platforms), "source_nonce": SOURCE,
    }
    if include_copy:
        value["copy"] = copy.deepcopy(COPY)
    value.update(updates)
    return value


def finish(request_value, notify, root):
    """A fake adapter obeying the same prepare/explicit-publish boundary."""
    results = {}
    for platform in request_value["platforms"]:
        if Path(request_value["cancel_file"]).exists():
            results[platform] = {"state": "cancelled", "message": "已取消。"}
            continue
        notify({"platform": platform, "state": "preparing"})
        notify({"platform": platform, "state": "ready"})
        if request_value.get("actions", {}).get(platform, request_value["action"]) == "publish":
            if not request_value["confirm_publish"]:
                raise AssertionError("A fake publish needs explicit authorization")
            notify({"platform": platform, "state": "publishing"})
            results[platform] = {"state": "published", "url": URLS[platform]}
        else:
            if request_value["confirm_publish"] and not any(action == "publish" for action in request_value.get("actions", {}).values()):
                raise AssertionError("Preparing must never authorize a post")
            results[platform] = {"state": "ready"}
    return {"platforms": results}


class RecordingRunner:
    def __init__(self, *handlers):
        self.handlers = list(handlers)
        self.calls = []
        self.lock = threading.Lock()

    def __call__(self, value, notify, root):
        with self.lock:
            self.calls.append(copy.deepcopy(value))
            handler = self.handlers.pop(0) if self.handlers else finish
        return handler(value, notify, root)


class PublisherTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.entry = copy.deepcopy(ENTRY)
        self.materialized = []
        self.runners = []
        self.publishers = []
        self.releases = []
        self.addCleanup(self.finish_workers)

    def finish_workers(self):
        for release in self.releases:
            release.set()
        for publisher in self.publishers:
            self.wait_idle(publisher)

    def loader(self, archives, edition, event):
        value = copy.deepcopy(self.entry)
        value["id"] = event
        return value

    def materialize(self, archives, cache, job):
        self.materialized.append(copy.deepcopy(job))
        return {
            platform: {
                "text": job["copy"][platform]["body"],
                "media_file": str(self.root / "same-original-video.mp4"),
                "mime": "video/mp4",
                **({key: copy.deepcopy(job["copy"][platform][key]) for key in ("title", "tags")}
                   if platform == "xhs" else {}),
            }
            for platform in job["requested"]
        }

    def create(self, *handlers, root=None, materialize=None):
        runner = RecordingRunner(*handlers)
        publisher = Publisher(
            root or self.root / "state", runner=runner, loader=self.loader,
            materialize=materialize or self.materialize,
        )
        self.runners.append(runner)
        self.publishers.append(publisher)
        return publisher, runner

    def gate(self):
        entered, release = threading.Event(), threading.Event()
        self.releases.append(release)
        return entered, release

    def wait_idle(self, publisher):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with publisher.lock:
                if publisher.active is None:
                    return
            time.sleep(0.005)
        self.fail("The fake publishing worker did not finish")

    def status(self, publisher, job_id=None):
        return publisher.status(EDITION, EVENT, job_id)

    def persisted(self, publisher, job_id):
        return json.loads((publisher.root / ("job-" + job_id + ".json")).read_text(encoding="utf-8"))

    def test_one_action_publishes_both_with_shared_media_and_durable_progress(self):
        checkpoints = []

        def inspect(value, notify, root):
            job_id = value["draft_key"].rsplit("/", 1)[-1]
            for platform in value["platforms"]:
                notify({"platform": platform, "state": "publishing"})
                stored = json.loads((root / ("job-" + job_id + ".json")).read_text(encoding="utf-8"))
                checkpoints.append((platform, stored["platforms"][platform]["state"], stored["intent"]))
            return {"platforms": {p: {"state": "published", "url": URLS[p]} for p in value["platforms"]}}

        publisher, runner = self.create(inspect)
        started = publisher.submit(request())
        self.wait_idle(publisher)
        status = self.status(publisher)
        self.assertEqual(status["job"]["id"], started["id"])
        self.assertEqual(status["job"]["state"], "completed")
        self.assertEqual(len(runner.calls), 1)
        sent = runner.calls[0]
        self.assertEqual(sent["platforms"], ["x", "xhs"])
        self.assertTrue(sent["confirm_publish"])
        self.assertEqual(sent["source_nonce"], SOURCE)
        self.assertEqual(sent["copy"]["x"]["media_file"], sent["copy"]["xhs"]["media_file"])
        self.assertEqual(sent["copy"]["x"]["text"], COPY["x"]["body"])
        self.assertEqual(sent["copy"]["xhs"]["title"], COPY["xhs"]["title"])
        self.assertEqual(checkpoints, [("x", "publishing", "publish"), ("xhs", "publishing", "publish")])
        stored = self.persisted(publisher, started["id"])
        self.assertEqual(stored["state"], "completed")
        for platform in ("x", "xhs"):
            self.assertEqual(stored["platforms"][platform]["url"], URLS[platform])
            self.assertFalse(stored["platforms"][platform]["can_retry"])

    def test_prepare_and_its_retry_never_authorize_publication(self):
        def failed_prepare(value, notify, root):
            return {"platforms": {"x": {"state": "error", "message": "上传暂时中断"}}}

        publisher, runner = self.create(failed_prepare)
        started = publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        publisher.submit(request("retry", ("x",), job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual([r["action"] for r in runner.calls], ["prepare", "prepare"])
        self.assertTrue(all(not r["confirm_publish"] for r in runner.calls))
        self.assertEqual(self.status(publisher)["job"]["state"], "ready")

    def test_one_failed_platform_retries_without_resending_or_resetting_edits(self):
        def partial(value, notify, root):
            notify({"platform": "x", "state": "publishing"})
            return {"platforms": {
                "x": {"state": "published", "url": URLS["x"]},
                "xhs": {"state": "error", "message": "上传超时"},
            }}

        publisher, runner = self.create(partial)
        edited = copy.deepcopy(COPY)
        edited["xhs"]["body"] = "这是我亲自改过的推荐文案！\n\n" + REPOSITORY
        started = publisher.submit(request(copy=edited))
        self.wait_idle(publisher)
        self.assertEqual(self.status(publisher)["job"]["state"], "partial")
        publisher.submit(request("retry", include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual([r["platforms"] for r in runner.calls], [["x", "xhs"], ["xhs"]])
        self.assertEqual(runner.calls[1]["copy"]["xhs"]["text"], edited["xhs"]["body"])
        self.assertEqual(self.status(publisher)["copy"], edited)
        self.assertEqual(self.status(publisher)["job"]["state"], "completed")
        publisher.submit(request(job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 2, "Already published platforms must remain locked")

    def test_repeated_inflight_clicks_merge_and_cannot_replace_copy(self):
        entered, release = self.gate()

        def blocked(value, notify, root):
            notify({"platform": "x", "state": "preparing"})
            entered.set()
            if not release.wait(5):
                raise RuntimeError("Fake runner gate timed out")
            return finish(value, notify, root)

        publisher, runner = self.create(blocked)
        started = publisher.submit(request())
        self.assertTrue(entered.wait(3))
        edited = copy.deepcopy(COPY)
        edited["x"]["body"] = "A second click must not replace an in-flight draft"
        for _ in range(3):
            duplicate = publisher.submit(request(copy=edited))
            self.assertEqual(duplicate["id"], started["id"])
        with self.assertRaises(ValueError):
            publisher.submit(request(event="another-selection"))
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(self.persisted(publisher, started["id"])["copy"], COPY)
        release.set()
        self.wait_idle(publisher)
        self.assertEqual(self.status(publisher)["job"]["state"], "completed")

    def test_unknown_receipt_is_durable_and_never_retried(self):
        for missing_result in (False, True):
            with self.subTest(missing_result=missing_result):
                def lost_receipt(value, notify, root):
                    notify({"platform": "x", "state": "publishing"})
                    if missing_result:
                        return {"platforms": {}}
                    raise TimeoutError("Connection dropped after clicking Publish")

                case_root = self.root / ("missing" if missing_result else "timeout")
                publisher, runner = self.create(lost_receipt, root=case_root)
                started = publisher.submit(request(platforms=("x",)))
                self.wait_idle(publisher)
                item = self.status(publisher)["job"]["platforms"]["x"]
                self.assertEqual(item["state"], "uncertain")
                self.assertFalse(item["can_retry"])
                for action in ("retry", "prepare", "publish"):
                    publisher.submit(request(action, ("x",), job_id=started["id"]))
                    self.wait_idle(publisher)
                self.assertEqual(len(runner.calls), 1)
                restarted, after_restart = self.create(root=case_root)
                restarted.submit(request(platforms=("x",), job_id=started["id"]))
                self.wait_idle(restarted)
                self.assertEqual(after_restart.calls, [])
                self.assertEqual(self.status(restarted)["job"]["platforms"]["x"]["state"], "uncertain")

    def test_restart_distinguishes_interrupted_preparation_from_sending(self):
        for interrupted in ("queued", "preparing", "publishing"):
            with self.subTest(interrupted=interrupted):
                case_root = self.root / ("restart-" + interrupted)
                publisher, _ = self.create(root=case_root)
                started = publisher.submit(request("prepare", ("x",)))
                self.wait_idle(publisher)
                path = case_root / ("job-" + started["id"] + ".json")
                crashed = self.persisted(publisher, started["id"])
                crashed["intent"] = "publish"
                crashed["state"] = "running"
                crashed["platforms"]["x"]["state"] = interrupted
                crashed["platforms"]["x"]["intent"] = "publish"
                path.write_text(json.dumps(crashed, ensure_ascii=False), encoding="utf-8")
                restarted, runner = self.create(root=case_root)
                state = self.status(restarted)["job"]["platforms"]["x"]
                sending = interrupted == "publishing"
                self.assertEqual(state["state"], "uncertain" if sending else "error")
                self.assertEqual(state["can_retry"], not sending)
                restarted.submit(request("retry", ("x",), include_copy=False, job_id=started["id"]))
                self.wait_idle(restarted)
                self.assertEqual(len(runner.calls), 0 if sending else 1)
                if not sending:
                    self.assertEqual(runner.calls[0]["copy"]["x"]["text"], COPY["x"]["body"])
                    self.assertTrue(runner.calls[0]["confirm_publish"])


    def test_failed_prepare_retry_cannot_inherit_other_platform_publish_authorization(self):
        def failed_prepare(value, notify, root):
            return {"platforms": {"x": {"state": "error", "message": "Preparing failed"}}}
        publisher, runner = self.create(failed_prepare)
        started = publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        publisher.submit(request("publish", ("xhs",), job_id=started["id"]))
        self.wait_idle(publisher)
        publisher.submit(request("retry", ("x",), job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls[-1]["actions"], {"x": "prepare"})
        self.assertFalse(runner.calls[-1]["confirm_publish"])
        platforms = self.status(publisher)["job"]["platforms"]
        self.assertEqual(platforms["x"]["state"], "ready")
        self.assertEqual(platforms["x"]["intent"], "prepare")
        self.assertEqual(platforms["xhs"]["state"], "published")

    def test_mixed_retry_keeps_each_platform_intent(self):
        def failed_x(value, notify, root):
            return {"platforms": {"x": {"state": "error", "message": "Preparing failed"}}}
        def failed_xhs(value, notify, root):
            return {"platforms": {"xhs": {"state": "error", "message": "Login needed before publishing"}}}
        publisher, runner = self.create(failed_x, failed_xhs)
        started = publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        publisher.submit(request("publish", ("xhs",), job_id=started["id"]))
        self.wait_idle(publisher)
        publisher.submit(request("retry", ("x", "xhs"), job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls[-1]["actions"], {"x": "prepare", "xhs": "publish"})
        self.assertTrue(runner.calls[-1]["confirm_publish"])
        platforms = self.status(publisher)["job"]["platforms"]
        self.assertEqual(platforms["x"]["state"], "ready")
        self.assertEqual(platforms["xhs"]["state"], "published")
        self.assertEqual(platforms["x"]["revision"], 1)
        self.assertEqual(platforms["xhs"]["revision"], 1)

    def test_legacy_job_without_platform_intent_retries_preparation_only(self):
        publisher, _ = self.create()
        started = publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        old = self.persisted(publisher, started["id"])
        old["intent"] = "publish"
        old["state"] = "running"
        old["platforms"]["x"]["state"] = "preparing"
        old["platforms"]["x"].pop("intent", None)
        (publisher.root / ("job-" + started["id"] + ".json")).write_text(
            json.dumps(old, ensure_ascii=False), encoding="utf-8")
        restarted, runner = self.create(root=publisher.root)
        restarted.submit(request("retry", ("x",), include_copy=False, job_id=started["id"]))
        self.wait_idle(restarted)
        self.assertEqual(runner.calls[-1]["actions"], {"x": "prepare"})
        self.assertFalse(runner.calls[-1]["confirm_publish"])
        self.assertEqual(self.status(restarted)["job"]["platforms"]["x"]["state"], "ready")

    def test_cancel_prevents_pending_platform_and_keeps_finished_receipt(self):
        entered, release = self.gate()
        sent = []

        def cancellable(value, notify, root):
            notify({"platform": "x", "state": "publishing"})
            sent.append("x")
            entered.set()
            if not release.wait(5):
                raise RuntimeError("Fake runner gate timed out")
            results = {"x": {"state": "published", "url": URLS["x"]}}
            if Path(value["cancel_file"]).exists():
                results["xhs"] = {"state": "cancelled", "message": "已取消。"}
            else:
                sent.append("xhs")
                results["xhs"] = {"state": "published", "url": URLS["xhs"]}
            return {"platforms": results}

        publisher, runner = self.create(cancellable)
        started = publisher.submit(request())
        self.assertTrue(entered.wait(3))
        cancelled = publisher.submit(request("cancel", job_id=started["id"]))
        self.assertEqual(cancelled["platforms"]["x"]["state"], "publishing")
        self.assertEqual(cancelled["platforms"]["xhs"]["state"], "cancelled")
        self.assertTrue(Path(runner.calls[0]["cancel_file"]).exists())
        release.set()
        self.wait_idle(publisher)
        self.assertEqual(sent, ["x"])
        states = self.status(publisher)["job"]["platforms"]
        self.assertEqual(states["x"]["state"], "published")
        self.assertEqual(states["xhs"]["state"], "cancelled")
        self.assertEqual(states["x"]["url"], URLS["x"])

    def test_runner_failure_after_cancel_does_not_relabel_pending_items_as_errors(self):
        entered, release = self.gate()

        def interrupted(value, notify, root):
            notify({"platform": "x", "state": "preparing"})
            entered.set()
            if not release.wait(5):
                raise RuntimeError("Fake runner gate timed out")
            raise ConnectionError("Browser runner disconnected")

        publisher, _ = self.create(interrupted)
        started = publisher.submit(request())
        self.assertTrue(entered.wait(3))
        publisher.submit(request("cancel", job_id=started["id"]))
        release.set()
        self.wait_idle(publisher)
        self.assertEqual(self.status(publisher)["job"]["platforms"]["xhs"]["state"], "cancelled")
        self.assertEqual(self.persisted(publisher, started["id"])["platforms"]["xhs"]["state"], "cancelled")

    def test_editing_changes_only_unpublished_platform_and_increments_its_revision(self):
        def partial(value, notify, root):
            return {"platforms": {
                "x": {"state": "published", "url": URLS["x"]},
                "xhs": {"state": "ready"},
            }}

        publisher, runner = self.create(partial)
        started = publisher.submit(request())
        self.wait_idle(publisher)
        before = self.persisted(publisher, started["id"])
        edited = copy.deepcopy(COPY)
        edited["x"]["body"] = "This edit is too late for the already published X post"
        edited["xhs"].update(title="手指自己停下来了！", body="刚试了下，这也太省事了！", tags=["游戏开发"])
        publisher.submit(request(job_id=started["id"], copy=edited))
        self.wait_idle(publisher)
        after = self.persisted(publisher, started["id"])
        self.assertEqual(runner.calls[1]["platforms"], ["xhs"])
        self.assertEqual(after["copy"]["x"], COPY["x"])
        self.assertEqual(after["copy"]["xhs"], edited["xhs"])
        self.assertEqual(after["platforms"]["x"]["revision"], before["platforms"]["x"]["revision"])
        self.assertEqual(after["platforms"]["xhs"]["revision"], before["platforms"]["xhs"]["revision"] + 1)

    def test_status_and_invalid_requests_cannot_launch_a_runner(self):
        publisher, runner = self.create()
        self.assertIsNone(self.status(publisher)["job"])
        invalid = [
            request(action="delete"),
            request(source_nonce=""),
            request(platforms=["x", "x"]),
            request(platforms=["unknown"]),
            request(confirm_publish=True),
            request("retry"), request("open"), request("cancel"),
            request(copy={"x": {"body": ""}, "xhs": COPY["xhs"]}),
        ]
        for payload in invalid:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    publisher.submit(payload)
        self.assertEqual(runner.calls, [])
        self.assertEqual(publisher.jobs, {})
        self.assertEqual(self.materialized, [])

    def test_x_only_request_is_not_blocked_by_unselected_xiaohongshu_limits(self):
        self.entry["body"] = "字" * 1001
        publisher, runner = self.create()
        publisher.submit(request(platforms=("x",), copy={"x": {"body": self.entry["body"]}}))
        self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(runner.calls[0]["copy"]["x"]["text"], self.entry["body"])
        self.assertEqual(next(iter(publisher.jobs.values()))["state"], "completed")

    def test_open_reuses_job_without_authorizing_publication(self):
        publisher, runner = self.create()
        started = publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        publisher.submit(request("open", ("x",), include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls[-1]["action"], "open")
        self.assertEqual(runner.calls[-1]["actions"], {"x": "open"})
        self.assertEqual(runner.calls[-1]["copy"]["x"]["text"], COPY["x"]["body"])
        self.assertTrue(runner.calls[-1]["activate"])
        self.assertFalse(runner.calls[-1]["confirm_publish"])
        self.assertEqual(self.status(publisher)["job"]["platforms"]["x"]["state"], "ready")


class PlatformCopyTest(unittest.TestCase):
    def test_defaults_preserve_repository_and_produce_platform_specific_copy(self):
        result = default_copy(copy.deepcopy(ENTRY))
        self.assertEqual(result["x"]["body"], ENTRY["body"])
        self.assertIn(REPOSITORY, result["xhs"]["body"])
        self.assertLessEqual(length(result["xhs"]["title"]), 20)
        self.assertIn("开源项目", result["xhs"]["tags"])
        self.assertEqual(result, validate_copy(result, ["x", "xhs"]))

    def test_editorial_xiaohongshu_copy_is_preserved(self):
        entry = copy.deepcopy(ENTRY)
        entry["xhs"] = copy.deepcopy(COPY["xhs"])
        result = default_copy(entry)
        self.assertEqual(result["xhs"], COPY["xhs"])
        result["xhs"]["tags"].append("不应影响源稿")
        self.assertEqual(entry["xhs"]["tags"], COPY["xhs"]["tags"])

    def test_xiaohongshu_title_uses_utf16_and_body_budget_includes_topics(self):
        good = {"title": "😀" * 10, "body": "字" * 995, "tags": ["AI"]}
        self.assertEqual(validate_xhs(good), good)
        for updates in ({"title": good["title"] + "!"}, {"body": "字" * 996}):
            with self.subTest(updates=updates):
                with self.assertRaises(ValueError):
                    validate_xhs({**good, **updates})

    def test_bad_topic_types_are_validation_errors(self):
        invalid = [
            ["AI", "AI"], ["#AI"], ["has space"], ["https://example.com"],
            [None], [123], [["nested"]], [{"tag": "AI"}],
        ]
        for tags in invalid:
            with self.subTest(tags=tags):
                with self.assertRaises(ValueError):
                    validate_xhs({**COPY["xhs"], "tags": tags})


if __name__ == "__main__":
    unittest.main()
