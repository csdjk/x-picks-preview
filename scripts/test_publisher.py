"""Publishing orchestration regression tests; no browser, network, or real posts."""
import copy
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from platform_copy import default_copy, length, validate_copy, validate_xhs, PLATFORM_ORDER, PLATFORM_LIMITS, source_credit, validate_video_copy
from publisher import Publisher, available_platforms, media_for_job, result_url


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
    "douyin": "https://creator.douyin.com/creator-micro/content/manage",
    "kuaishou": "https://cp.kuaishou.com/article/manage/video",
    "bilibili": "https://www.bilibili.com/video/BV1example",
    "channels": "https://channels.weixin.qq.com/platform/post/list",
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
                   if platform != "x" else {}),
            }
            for platform in job["requested"]
        }

    def create(self, *handlers, root=None, materialize=None, cleaner=None):
        runner = RecordingRunner(*handlers)
        publisher = Publisher(
            root or self.root / "state", runner=runner, loader=self.loader,
            materialize=materialize or self.materialize, cleaner=cleaner,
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
                if publisher.active is None and not publisher.cleanup_guard.locked():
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
        self.assertEqual({p: self.status(publisher)["copy"][p] for p in edited}, edited)
        self.assertEqual(self.status(publisher)["job"]["state"], "completed")
        publisher.submit(request(job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 2, "Already published platforms must remain locked")

    def test_workspace_blocked_platform_is_durable_and_retries_only_its_own_approved_intent(self):
        def interrupted(value, notify, root):
            notify({"platform": "x", "state": "publishing"})
            return {"platforms": {
                "x": {"state": "published", "url": URLS["x"]},
                "xhs": {"state": "blocked", "blocked_by": "workspace",
                        "message": "任务 Space 已暂停，恢复控制后可继续。"},
            }, "workspace": {"state": "waiting_user"}}

        publisher, runner = self.create(interrupted)
        started = publisher.submit(request())
        self.wait_idle(publisher)
        item = self.status(publisher)["job"]["platforms"]["xhs"]
        self.assertEqual(item["state"], "blocked")
        self.assertEqual(item["blocked_by"], "workspace")
        self.assertTrue(item["can_retry"])
        self.assertEqual(self.persisted(publisher, started["id"])["platforms"]["xhs"], item)
        restarted, resumed = self.create(root=publisher.root)
        self.wait_idle(restarted)
        self.assertEqual(resumed.calls, [], "A service restart must not authorize a resume")
        self.assertEqual(self.status(restarted)["job"]["platforms"]["xhs"], item)
        restarted.submit(request("retry", include_copy=False, job_id=started["id"]))
        self.wait_idle(restarted)
        self.assertEqual(resumed.calls[0]["platforms"], ["xhs"])
        self.assertEqual(resumed.calls[0]["actions"], {"xhs": "publish"})
        self.assertEqual(self.status(restarted)["job"]["platforms"]["xhs"]["state"], "published")
        self.assertNotIn("blocked_by", self.status(restarted)["job"]["platforms"]["xhs"])
        self.assertFalse(self.status(restarted)["job"]["platforms"]["x"]["can_retry"])

    def test_blocked_preparation_retry_never_gains_publish_authorization(self):
        def blocked(value, notify, root):
            return {"platforms": {"x": {
                "state": "blocked", "blocked_by": "channels", "message": "视频号：浏览器需要处理权限。"
            }}, "workspace": {"state": "waiting_user"}}

        publisher, runner = self.create(blocked)
        started = publisher.submit(request("prepare", ("x",)))
        self.wait_idle(publisher)
        self.assertEqual(self.status(publisher)["job"]["platforms"]["x"]["blocked_by"], "channels")
        publisher.submit(request("retry", ("x",), include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls[-1]["actions"], {"x": "prepare"})
        self.assertFalse(runner.calls[-1]["confirm_publish"])
        self.assertEqual(self.status(publisher)["job"]["platforms"]["x"]["state"], "ready")

    def test_blocked_report_cannot_remove_a_submission_lock_or_inject_invalid_provenance(self):
        def partial(value, notify, root):
            notify({"platform": "x", "state": "publishing"})
            notify({"platform": "x", "state": "uncertain", "message": "提交结果待核对。"})
            return {"platforms": {
                "x": {"state": "blocked", "blocked_by": "workspace"},
                "xhs": {"state": "blocked", "blocked_by": {"invalid": True}, "message": "浏览器需要处理权限。"},
            }, "workspace": {"state": "waiting_user"}}

        publisher, runner = self.create(partial)
        started = publisher.submit(request())
        self.wait_idle(publisher)
        job = self.status(publisher)["job"]
        self.assertEqual(job["platforms"]["x"]["state"], "uncertain")
        self.assertFalse(job["platforms"]["x"]["can_retry"])
        self.assertEqual(job["platforms"]["xhs"]["state"], "blocked")
        self.assertNotIn("blocked_by", job["platforms"]["xhs"])
        publisher.submit(request("retry", include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls[-1]["platforms"], ["xhs"])
        self.assertEqual(self.status(publisher)["job"]["platforms"]["x"]["state"], "uncertain")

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


    def seed_workspace_job(self, ident, workspace, *, event=EVENT, states=None):
        states = states or {"x": "published", "xhs": "ready"}
        job = {
            "id": ident, "event": event, "edition": EDITION, "intent": "publish",
            "state": "running" if workspace["state"] == "running" else "partial",
            "workspace": copy.deepcopy(workspace), "copy": copy.deepcopy(COPY),
            "source_nonce": SOURCE, "requested": list(states), "updated_at": 1,
            "platforms": {},
        }
        job["copy"]["xhs"]["body"] = "这句手工修改过，要原样保留！"
        for platform, state in states.items():
            job["platforms"][platform] = {
                "state": state, "message": "", "revision": 3,
                "intent": "publish" if platform == "x" else "prepare",
                "can_retry": state in {"error", "login", "user_editing", "cancelled"},
            }
            if state == "published":
                job["platforms"][platform]["url"] = URLS[platform]
        state_root = self.root / "state"
        state_root.mkdir(exist_ok=True)
        (state_root / ("job-" + ident + ".json")).write_text(
            json.dumps(job, ensure_ascii=False), encoding="utf-8")
        return job

    def assert_cleanup_request(self, value, publisher, ident, event=EVENT):
        self.assertEqual(value, {
            "action": "cleanup", "confirm_publish": False,
            "workspace_file": str(publisher.root / "workspace.json"),
            "draft_key": "/".join((EDITION[:10], event, EDITION, ident)),
        })

    def test_workspace_running_is_durable_before_runner_for_new_and_closed_jobs(self):
        checkpoints = []

        def inspect_before_browser_creation(value, notify, root):
            ident = value["draft_key"].rsplit("/", 1)[-1]
            checkpoints.append(json.loads((root / ("job-" + ident + ".json")).read_text(encoding="utf-8")))
            result = finish(value, notify, root)
            result["workspace"] = {"state": "closed"}
            return result

        publisher, runner = self.create(inspect_before_browser_creation, inspect_before_browser_creation)
        started = publisher.submit(request("prepare"))
        self.wait_idle(publisher)
        self.assertEqual(self.status(publisher)["job"]["workspace"]["state"], "closed")
        publisher.submit(request("publish", include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(len(checkpoints), 2)
        for checkpoint in checkpoints:
            self.assertEqual(checkpoint["id"], started["id"])
            self.assertEqual(checkpoint["state"], "running")
            self.assertEqual(checkpoint.get("workspace", {}).get("state"), "running")
            self.assertEqual(checkpoint["copy"], COPY)
        self.assertEqual([call["action"] for call in runner.calls], ["prepare", "publish"])
        self.assertEqual(self.status(publisher)["job"]["state"], "completed")

    def test_cleanup_save_errors_release_active_without_losing_published_locks(self):
        for fail_at in (1, 2):
            with self.subTest(failing_save=fail_at):
                ident = str(fail_at) * 32
                before = self.seed_workspace_job(ident, {"state": "cleanup_pending"}, states={"x": "published", "xhs": "published"})
                publisher, runner = self.create()
                calls, save_count = [], [0]
                fault = threading.Event()

                def cleaner(value, root):
                    calls.append(copy.deepcopy(value))
                    return {"state": "closed"}

                def fail_one_save(job):
                    save_count[0] += 1
                    if save_count[0] == fail_at:
                        fault.set()
                        raise OSError("Simulated atomic-save contention")
                    return original_save(job)

                publisher.cleaner = cleaner
                original_save = publisher._save
                with patch.object(publisher, "_save", side_effect=fail_one_save):
                    publisher._kick_cleanup()
                    self.assertTrue(fault.wait(3))
                    self.wait_idle(publisher)
                self.assertIsNone(publisher.active)
                self.assertFalse(publisher.cleanup_guard.locked())
                status = self.status(publisher, ident)
                self.assertEqual(status["job"]["state"], "completed")
                self.assertEqual(status["job"]["workspace"]["state"], "cleanup_pending")
                self.assertEqual(status["job"]["platforms"], before["platforms"])
                self.assertEqual({p: status["copy"][p] for p in before["copy"]}, before["copy"])
                self.assertEqual(self.persisted(publisher, ident)["platforms"], before["platforms"])
                for action in ("prepare", "publish", "retry"):
                    publisher.submit(request(action, include_copy=False, job_id=ident))
                self.assertEqual(runner.calls, [])
                # Once storage is writable again, closing can resume without replaying a post.
                publisher._kick_cleanup()
                self.wait_idle(publisher)
                self.assertEqual(self.status(publisher, ident)["job"]["workspace"]["state"], "closed")
                self.assertEqual(self.persisted(publisher, ident)["platforms"], before["platforms"])
                self.assertEqual(self.persisted(publisher, ident)["copy"], before["copy"])
                self.assertEqual(runner.calls, [])
                self.assertTrue(calls)
                for value in calls:
                    self.assert_cleanup_request(value, publisher, ident)

    def test_workspace_progress_stays_running_after_receipts_until_close_result(self):
        entered, release = self.gate()

        def closing(value, notify, root):
            notify({"workspace": {
                "state": "running", "message": "正在关闭任务 Space。",
                "space_id": "private-task-space", "tab_id": "private-tab",
            }})
            for platform in value["platforms"]:
                notify({"platform": platform, "state": "published", "url": URLS[platform]})
            entered.set()
            if not release.wait(5):
                raise RuntimeError("Fake close gate timed out")
            return {"platforms": {}, "workspace": {"state": "closed", "message": "任务 Space 已关闭。"}}

        publisher, runner = self.create(closing)
        started = publisher.submit(request())
        self.assertTrue(entered.wait(3))
        status = self.status(publisher)
        expected = {"state": "running", "message": "正在关闭任务 Space。"}
        self.assertEqual(status["job"]["workspace"], expected)
        self.assertEqual(status["job"]["state"], "running")
        self.assertTrue(all(item["state"] == "published" for item in status["job"]["platforms"].values()))
        self.assertEqual(self.persisted(publisher, started["id"])["workspace"], expected)
        self.assertEqual(publisher.active, started["id"])
        self.assertEqual(publisher.submit(request())["id"], started["id"])
        self.assertEqual(len(runner.calls), 1)
        release.set()
        self.wait_idle(publisher)
        final = self.status(publisher)["job"]
        self.assertEqual(final["state"], "completed")
        self.assertEqual(final["workspace"], {"state": "closed", "message": "任务 Space 已关闭。"})
        self.assertEqual(self.persisted(publisher, started["id"])["workspace"], final["workspace"])

    def test_closed_preparation_can_be_opened_for_manual_review_and_survives_restart(self):
        cleanup_calls = []

        def prepared(value, notify, root):
            result = finish(value, notify, root)
            result["workspace"] = {"state": "closed"}
            return result

        def handoff(value, notify, root):
            self.assertEqual(value["action"], "open")
            self.assertFalse(value["confirm_publish"])
            return {"platforms": {}, "workspace": {"state": "waiting_user", "message": "待你在任务 Space 中处理。"}}

        def cleaner(value, root):
            cleanup_calls.append(copy.deepcopy(value))
            return {"state": "closed"}

        publisher, runner = self.create(prepared, handoff, cleaner=cleaner)
        started = publisher.submit(request("prepare"))
        self.wait_idle(publisher)
        ready = self.status(publisher)
        self.assertEqual(ready["job"]["state"], "ready")
        self.assertEqual(ready["job"]["workspace"]["state"], "closed")
        self.assertEqual({p: ready["copy"][p] for p in COPY}, COPY)
        publisher.submit(request("open", include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        waiting = self.status(publisher)
        self.assertEqual(waiting["job"]["state"], "ready")
        self.assertEqual(waiting["job"]["workspace"]["state"], "waiting_user")
        self.assertEqual({p: waiting["copy"][p] for p in COPY}, COPY)
        self.assertEqual(len(runner.calls), 2)
        restarted, after_restart = self.create(root=publisher.root, cleaner=cleaner)
        self.wait_idle(restarted)
        self.assertEqual(self.status(restarted)["job"]["workspace"], waiting["job"]["workspace"])
        self.assertEqual({p: self.status(restarted)["copy"][p] for p in COPY}, COPY)
        self.assertEqual(cleanup_calls, [])
        self.assertEqual(after_restart.calls, [])

    def test_cleanup_failure_keeps_published_receipts_locked(self):
        entered, release = self.gate()
        cleanup_calls = []

        def published(value, notify, root):
            result = finish(value, notify, root)
            result["workspace"] = {"state": "cleanup_pending", "message": "自动关闭尚未完成。"}
            return result

        def unavailable(value, root):
            cleanup_calls.append(copy.deepcopy(value))
            entered.set()
            if not release.wait(5):
                raise RuntimeError("Fake cleanup gate timed out")
            raise ConnectionError("Only the task Space close failed")

        publisher, runner = self.create(published, cleaner=unavailable)
        started = publisher.submit(request())
        self.assertTrue(entered.wait(3))
        self.assertEqual(self.status(publisher)["job"]["state"], "running")
        release.set()
        self.wait_idle(publisher)
        final = self.status(publisher)["job"]
        self.assertEqual(final["state"], "completed")
        self.assertEqual(final["workspace"]["state"], "cleanup_pending")
        self.assert_cleanup_request(cleanup_calls[0], publisher, started["id"])
        for platform in ("x", "xhs"):
            self.assertEqual(final["platforms"][platform]["state"], "published")
            self.assertEqual(final["platforms"][platform]["url"], URLS[platform])
            self.assertFalse(final["platforms"][platform]["can_retry"])
        for action in ("retry", "prepare", "publish"):
            publisher.submit(request(action, job_id=started["id"]))
            self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(len(cleanup_calls), 1)
        self.assertEqual(self.persisted(publisher, started["id"])["copy"], COPY)
        self.assertEqual(self.persisted(publisher, started["id"])["workspace"]["state"], "cleanup_pending")

    def test_fake_runner_restart_never_uses_real_cleanup_and_preserves_pending_record(self):
        ident = "a" * 32
        before = self.seed_workspace_job(ident, {"state": "running"})
        with patch("publisher.cleanup_browser", side_effect=AssertionError("Real browser cleanup is forbidden")) as real_cleaner:
            publisher, runner = self.create()
            self.wait_idle(publisher)
            self.assertIsNone(publisher.cleaner)
            real_cleaner.assert_not_called()
        result = self.status(publisher, ident)
        self.assertEqual(result["job"]["workspace"]["state"], "cleanup_pending")
        self.assertEqual({p: result["copy"][p] for p in before["copy"]}, before["copy"])
        self.assertEqual(result["job"]["platforms"], before["platforms"])
        self.assertEqual(result["job"]["intent"], before["intent"])
        self.assertEqual(self.persisted(publisher, ident)["workspace"]["state"], "cleanup_pending")
        self.assertEqual(runner.calls, [])
        self.assertEqual(self.materialized, [])

    def test_restart_cleans_abandoned_spaces_serially_without_replaying_publication(self):
        originals = {
            "a" * 32: self.seed_workspace_job("a" * 32, {"state": "running"}),
            "b" * 32: self.seed_workspace_job("b" * 32, {"state": "cleanup_pending"}, event="another-selection"),
        }
        waiting_id = "c" * 32
        waiting = self.seed_workspace_job(waiting_id, {"state": "waiting_user", "message": "请完成登录。"}, event="manual-login", states={"x": "login"})
        gates = [self.gate(), self.gate()]
        cleanup_calls = []
        call_lock = threading.Lock()
        concurrency = [0, 0]

        def cleaner(value, root):
            with call_lock:
                index = len(cleanup_calls)
                cleanup_calls.append(copy.deepcopy(value))
                concurrency[0] += 1
                concurrency[1] = max(concurrency)
            try:
                entered, release = gates[index]
                entered.set()
                if not release.wait(5):
                    raise RuntimeError("Fake restart cleanup gate timed out")
                return {"state": "closed"}
            finally:
                with call_lock:
                    concurrency[0] -= 1

        publisher, runner = self.create(cleaner=cleaner)
        for index, (entered, release) in enumerate(gates):
            self.assertTrue(entered.wait(3))
            value = cleanup_calls[index]
            ident = value["draft_key"].rsplit("/", 1)[-1]
            original = originals[ident]
            self.assert_cleanup_request(value, publisher, ident, original["event"])
            self.assertEqual(publisher.active, ident)
            status = publisher.status(EDITION, original["event"], ident)
            self.assertEqual(status["job"]["state"], "running")
            self.assertEqual(status["job"]["workspace"]["state"], "running")
            self.assertEqual({p: status["copy"][p] for p in original["copy"]}, original["copy"])
            self.assertEqual(status["job"]["platforms"], original["platforms"])
            with self.assertRaises(ValueError):
                publisher.submit(request(event="new-selection"))
            release.set()
        self.wait_idle(publisher)
        self.assertEqual(concurrency, [0, 1])
        self.assertEqual(len(cleanup_calls), 2)
        self.assertEqual(runner.calls, [])
        self.assertEqual(self.materialized, [])
        for ident, before in originals.items():
            stored = self.persisted(publisher, ident)
            self.assertEqual(stored["workspace"]["state"], "closed")
            self.assertEqual(stored["copy"], before["copy"])
            self.assertEqual(stored["intent"], before["intent"])
            self.assertEqual(stored["platforms"], before["platforms"])
        self.assertEqual(self.persisted(publisher, waiting_id), waiting)
        self.assertEqual(publisher.jobs[waiting_id]["workspace"]["state"], "waiting_user")

    def test_runner_exception_cleans_only_its_task_and_keeps_submission_locks(self):
        other_id = "d" * 32
        untouched = self.seed_workspace_job(other_id, {"state": "waiting_user"}, event="other-manual-draft", states={"x": "ready"})
        cleanup_calls = []

        def disconnected(value, notify, root):
            notify({"workspace": {"state": "running"}})
            notify({"platform": "x", "state": "published", "url": URLS["x"]})
            notify({"platform": "xhs", "state": "publishing"})
            raise ConnectionError("Disconnected after submission")

        def cleaner(value, root):
            cleanup_calls.append(copy.deepcopy(value))
            return {"state": "closed"}

        publisher, runner = self.create(disconnected, cleaner=cleaner)
        started = publisher.submit(request())
        self.wait_idle(publisher)
        self.assertEqual(len(cleanup_calls), 1)
        self.assert_cleanup_request(cleanup_calls[0], publisher, started["id"])
        final = self.status(publisher)["job"]
        self.assertEqual(final["workspace"]["state"], "closed")
        self.assertEqual(final["platforms"]["x"]["state"], "published")
        self.assertEqual(final["platforms"]["x"]["url"], URLS["x"])
        self.assertEqual(final["platforms"]["xhs"]["state"], "uncertain")
        self.assertFalse(final["platforms"]["x"]["can_retry"])
        self.assertFalse(final["platforms"]["xhs"]["can_retry"])
        self.assertEqual(self.persisted(publisher, other_id), untouched)
        self.assertEqual(self.persisted(publisher, started["id"])["copy"], COPY)
        for action in ("publish", "retry", "prepare"):
            publisher.submit(request(action, job_id=started["id"]))
            self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(len(cleanup_calls), 1)

    def test_six_platforms_share_one_media_task_and_keep_separate_receipts(self):
        publisher, runner = self.create()
        chosen = list(PLATFORM_ORDER)
        content = default_copy(self.entry, chosen)
        report = self.status(publisher)
        self.assertEqual(report["available_platforms"], chosen)
        self.assertEqual(report["platform_limits"], PLATFORM_LIMITS)
        started = publisher.submit(request(platforms=chosen, copy=content))
        self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 1)
        sent = runner.calls[0]
        self.assertEqual(sent["platforms"], chosen)
        self.assertEqual(sent["actions"], dict.fromkeys(chosen, "publish"))
        self.assertTrue(sent["confirm_publish"])
        self.assertEqual(len({p["media_file"] for p in sent["copy"].values()}), 1)
        stored = self.persisted(publisher, started["id"])
        self.assertEqual(stored["state"], "completed")
        self.assertEqual(stored["copy"], content)
        for platform in chosen:
            self.assertEqual(stored["platforms"][platform]["url"], URLS[platform])
        for action in ("publish", "prepare", "retry"):
            publisher.submit(request(action, platforms=chosen, include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(len(runner.calls), 1, "Six successful receipts must all remain locked")

    def test_new_platform_retry_keeps_its_intent_after_another_platform_publishes(self):
        def fail_channels(value, notify, root):
            return {"platforms": {"channels": {"state": "error", "message": "素材准备中断"}}}
        publisher, runner = self.create(fail_channels)
        first = publisher.submit(request("prepare", ("channels",), include_copy=False))
        self.wait_idle(publisher)
        publisher.submit(request("publish", ("bilibili",), include_copy=False, job_id=first["id"]))
        self.wait_idle(publisher)
        publisher.submit(request("retry", ("bilibili", "channels"), include_copy=False, job_id=first["id"]))
        self.wait_idle(publisher)
        self.assertEqual([r["platforms"] for r in runner.calls], [["channels"], ["bilibili"], ["channels"]])
        self.assertEqual(runner.calls[-1]["actions"], {"channels": "prepare"})
        self.assertFalse(runner.calls[-1]["confirm_publish"])
        self.assertEqual(self.status(publisher)["job"]["platforms"]["bilibili"]["state"], "published")
        self.assertEqual(self.status(publisher)["job"]["platforms"]["channels"]["state"], "ready")

    def test_subset_does_not_validate_or_publish_unselected_new_platforms(self):
        publisher, runner = self.create()
        content = default_copy(self.entry, ("douyin",))
        content["bilibili"] = {"title": "", "body": "", "tags": []}
        publisher.submit(request("prepare", ("douyin",), copy=content))
        self.wait_idle(publisher)
        self.assertEqual(runner.calls[0]["platforms"], ["douyin"])
        self.assertEqual(set(runner.calls[0]["copy"]), {"douyin"})
        self.assertFalse(runner.calls[0]["confirm_publish"])

    def test_nonvideo_platforms_are_unavailable_before_jobs_or_browser_work(self):
        for media in (None, {"type": "image", "filename": "still.jpg", "path": "media/still.jpg"}):
            self.entry["media"] = media
            publisher, runner = self.create(root=self.root / ("none" if media is None else "image"))
            self.assertEqual(self.status(publisher)["available_platforms"], ["x", "xhs"])
            for platform in PLATFORM_ORDER[2:]:
                with self.assertRaisesRegex(ValueError, "需要视频素材"):
                    publisher.submit(request("prepare", (platform,), include_copy=False))
            self.assertEqual(runner.calls, [])
            self.assertEqual(publisher.jobs, {})
        self.entry["media"] = {"type": "image", "filename": "cover.jpg", "preview_video": "media/demo.mp4"}
        publisher, _ = self.create(root=self.root / "preview-video")
        self.assertEqual(self.status(publisher)["available_platforms"], list(PLATFORM_ORDER))

    def test_old_job_keeps_edits_and_gets_new_platform_defaults(self):
        publisher, runner = self.create()
        started = publisher.submit(request("prepare"))
        self.wait_idle(publisher)
        before = self.persisted(publisher, started["id"])
        restarted, new_runner = self.create(root=publisher.root)
        state = self.status(restarted)
        self.assertEqual({p: state["copy"][p] for p in COPY}, COPY)
        self.assertEqual(set(state["copy"]), set(PLATFORM_ORDER))
        restarted.submit(request("prepare", ("kuaishou",), include_copy=False, job_id=started["id"]))
        self.wait_idle(restarted)
        self.assertEqual(new_runner.calls[0]["platforms"], ["kuaishou"])
        after = self.persisted(restarted, started["id"])
        self.assertEqual({p: after["copy"][p] for p in before["copy"]}, before["copy"])
        self.assertEqual(after["platforms"]["x"], before["platforms"]["x"])
        self.assertEqual(after["platforms"]["xhs"], before["platforms"]["xhs"])

    def test_new_platform_receipts_reject_foreign_or_script_urls(self):
        for platform in PLATFORM_ORDER:
            self.assertEqual(result_url(platform, URLS[platform]), URLS[platform])
            host = URLS[platform].split("/")[2]
            for invalid in ("javascript:alert(1)", "https://" + host + ".example.org/receipt",
                            "https://attacker@" + host + "/receipt", "https://" + host + ":443/receipt",
                            "https://" + host + "/receipt\ninjected", "http://" + host + "/receipt",
                            "https://" + host + "\\@example.org/receipt"):
                self.assertIsNone(result_url(platform, invalid))
        self.assertIsNone(result_url("douyin", URLS["bilibili"]))

    def test_submitted_new_platform_open_never_materializes_or_republishes(self):
        publisher, runner = self.create()
        started = publisher.submit(request("publish", ("bilibili",), include_copy=False))
        self.wait_idle(publisher)
        materializations = len(self.materialized)
        publisher.submit(request("open", ("bilibili",), include_copy=False, job_id=started["id"]))
        self.wait_idle(publisher)
        self.assertEqual(len(self.materialized), materializations)
        self.assertEqual(runner.calls[-1]["actions"], {"bilibili": "open"})
        self.assertFalse(runner.calls[-1]["confirm_publish"])
        self.assertEqual(set(runner.calls[-1]["copy"]["bilibili"]), {"text", "title", "tags"})

    def test_large_six_platform_job_remains_restorable_with_receipts_and_copy(self):
        content = default_copy(self.entry, PLATFORM_ORDER)
        for platform in PLATFORM_ORDER:
            content[platform]["body"] = "字" * (PLATFORM_LIMITS[platform]["body"] - 60)
        validate_copy(content, PLATFORM_ORDER)
        def large_receipts(value, notify, root):
            return {"platforms": {p: {"state": "published", "message": "已" * 300,
                                      "url": URLS[p] + "?receipt=" + "a" * 1900}
                                  for p in value["platforms"]},
                    "workspace": {"state": "closed"}}
        publisher, runner = self.create(large_receipts)
        started = publisher.submit(request(platforms=PLATFORM_ORDER, copy=content))
        self.wait_idle(publisher)
        file = publisher.root / ("job-" + started["id"] + ".json")
        self.assertGreater(file.stat().st_size, 40000)
        self.assertLess(file.stat().st_size, 120000)
        restarted, after_runner = self.create(root=publisher.root)
        restored = self.status(restarted, started["id"])
        self.assertEqual(restored["copy"], content)
        self.assertEqual(restored["job"]["state"], "completed")
        restarted.submit(request("retry", platforms=PLATFORM_ORDER, include_copy=False, job_id=started["id"]))
        self.assertEqual(after_runner.calls, [])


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

    def test_six_platform_defaults_preserve_author_and_preferred_github_link(self):
        entry = copy.deepcopy(ENTRY)
        entry.update(url="https://example.org/demo", showcase={"post": "https://x.com/artist/status/1234567890123456789"})
        entry["media"]["source"] = "https://example.org/demo"
        before = copy.deepcopy(entry)
        result = default_copy(entry, PLATFORM_ORDER)
        self.assertEqual(validate_copy(result, PLATFORM_ORDER), result)
        for platform in PLATFORM_ORDER[2:]:
            self.assertIn("原作者：@artist", result[platform]["body"])
            self.assertIn("素材来源：https://example.org/demo", result[platform]["body"])
            self.assertTrue(result[platform]["body"].endswith("\n\n" + REPOSITORY))
            self.assertLessEqual(length(result[platform]["title"]), PLATFORM_LIMITS[platform]["title"])
        self.assertEqual(result["x"], default_copy(entry)["x"])
        self.assertEqual(result["xhs"], default_copy(entry)["xhs"])
        self.assertEqual(entry, before)
        self.assertEqual(source_credit(entry), {"source_url": "https://example.org/demo", "source_author": "@artist", "original": False})
        entry["original"] = True
        self.assertIs(source_credit(entry)["original"], False, "Original summary is not proof of owning an external video")

    def test_new_platform_utf16_limits_and_caption_composition(self):
        for platform in PLATFORM_ORDER[2:]:
            limits = PLATFORM_LIMITS[platform]
            title = "字" * limits["title"] if platform == "channels" else "😀" * (limits["title"] // 2) + ("字" if limits["title"] % 2 else "")
            tags = ["AI"]
            part = {"title": title, "body": "内容", "tags": tags}
            self.assertEqual(validate_video_copy(part, platform), part)
            with self.assertRaises(ValueError):
                validate_video_copy({**part, "title": title + "!"}, platform)
            suffix = "" if platform == "bilibili" else "\n\n#AI"
            prefix = title + "\n\n" if platform == "kuaishou" else ""
            count = limits["body"] - length(prefix + suffix)
            part["body"] = "字" * count
            self.assertEqual(validate_video_copy(part, platform), part)
            with self.assertRaises(ValueError):
                validate_video_copy({**part, "body": part["body"] + "!"}, platform)
        for title in ("标题过短", "六个汉字加标点！", "字" * 15 + "😀", "字" * 17):
            with self.assertRaisesRegex(ValueError, "视频号"):
                validate_video_copy({"title": title, "body": "内容", "tags": []}, "channels")
        self.assertTrue(default_copy(ENTRY, ("channels",))["channels"]["title"].isalnum())
        for source_title in ("😀！！", "手", "模型"):
            entry = copy.deepcopy(ENTRY)
            entry["xhs"] = {**COPY["xhs"], "title": source_title}
            title = default_copy(entry, ("channels",))["channels"]["title"]
            self.assertGreaterEqual(length(title), 6)
            self.assertLessEqual(length(title), 16)
            self.assertTrue(title.isalnum())
        same = {"title": "同一行标题", "body": "同一行标题\n\n" + "字" * 487, "tags": []}
        self.assertEqual(validate_video_copy(same, "kuaishou"), same)

    def test_video_copy_shortens_at_reviewed_sentences_and_preserves_links(self):
        entry = copy.deepcopy(ENTRY)
        entry["xhs"] = {"title": "这个画面，居然真的可以交互！",
                        "body": "这个画面可以交互！\n\n" + "手指碰到物体会停下。" * 40 + "\n\n" + REPOSITORY,
                        "tags": ["游戏开发"]}
        copies = default_copy(entry, PLATFORM_ORDER[2:])
        for platform, part in copies.items():
            validate_video_copy(part, platform)
            self.assertTrue(part["body"].endswith(REPOSITORY))
            self.assertIn("这个画面可以交互！", part["body"])
        with self.assertRaises(ValueError):
            validate_video_copy({"title": "标题", "body": "正文", "tags": []}, "bilibili")
        entry["xhs"]["tags"] = []
        self.assertEqual(default_copy(entry, ("bilibili",))["bilibili"]["tags"], ["游戏开发"])
        for platform in PLATFORM_ORDER[2:]:
            with self.assertRaises(ValueError):
                validate_video_copy({"title": "符合规范的作品标题", "body": "正文", "tags": ["𝔄" * 11]}, platform)
        for bad in ("bad platform", "x"):
            with self.assertRaises(ValueError):
                validate_video_copy({"title": "标题", "body": "正文", "tags": []}, bad)
        self.assertEqual(source_credit({"media": {"source": "https://x.com.example/artist/status/1234567890123456789"}})["source_author"], "")



if __name__ == "__main__":
    unittest.main()
