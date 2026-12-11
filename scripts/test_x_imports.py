"""Exercise imports in an isolated directory. No external requests or browser actions."""
import hashlib
import json
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from publisher import Publisher, media_for_job
from x_imports import XImports, prior_event, imported_entry
from preview import PreviewHandler

ID = "2130387363301879969"
URL = "https://x.com/fofrAI/status/" + ID
MOVIE = b"mp4-test-fixture"
ORIGIN = "https://csdjk.github.io"
HEADERS = {"Content-Type": "application/json", "Origin": ORIGIN, "X-X-Picks-Action": "x-import"}


def fetch(url, work):
    ident = url.split("/")[-1]
    source = "https://x.com/fofrAI/status/" + ident
    name = "media/" + hashlib.sha256(MOVIE).hexdigest() + ".mp4"
    file = work / name
    file.parent.mkdir()
    file.write_bytes(MOVIE)
    media = {"type": "video", "filename": "clip.mp4", "source": source, "path": name}
    return {"url": source, "author": "fofrAI", "text": "Sprite Hop", "id": ident, "media": media, "attachments": [media]}


def generate(post):
    return {"scope": "game", "topic": "动画", "title": "把寄居蟹变成游戏精灵", "url": post["url"],
            "body": "一张寄居蟹参考图变成了精灵帧。\n\n" + post["url"], "ai_generated": True}


class Quiet(PreviewHandler):
    def log_message(self, *args):
        pass


class ImportTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.run_local = Mock(side_effect=AssertionError("no real preparation or posting"))
        self.publish = Publisher(self.root / "pub", archives=self.root, runner=self.run_local)
        self.fetch = Mock(side_effect=fetch)
        self.generate = Mock(side_effect=generate)
        self.imports = XImports(self.root, fetch=self.fetch, generate=self.generate)
        self.addCleanup(self.imports.close)

    def wait(self, url=URL):
        job = self.imports.start(url)
        end = time.monotonic() + 8
        while job["state"] in {"running", "queued"} and time.monotonic() < end:
            time.sleep(.01)
            job = self.imports.status(job["id"])
        self.assertNotIn(job["state"], ("queued", "running"))
        return job

    def test_reuse_identity_and_ledger_across_restart(self):
        self.imports.resolve = lambda ident: "existing-daily-id"
        job = self.wait()
        self.assertEqual(job["state"], "ready", job)
        self.assertEqual(job["entry"]["id"], "existing-daily-id")
        self.assertTrue(job["entry"]["media"]["ai_generated"])
        self.assertEqual(job["entry"]["attachments"][0]["path"], job["entry"]["media"]["path"])
        self.assertNotIn(str(self.root), json.dumps(job))
        other = "https://twitter.com/i/web/status/" + ID + "/video/1?s=20"
        self.assertEqual(job, self.wait(other))
        self.fetch.assert_called_once()
        self.generate.assert_called_once()
        self.imports.close()
        reopened = XImports(self.root)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.status()["items"], [job])
        status = self.publish.status(job["edition"], job["entry"]["id"])
        self.assertEqual(len(status["available_platforms"]), 6)
        self.assertIsNone(status["job"])
        self.run_local.assert_not_called()
        with self.assertRaises(ValueError):
            self.publish.status(job["edition"], "another")

    def test_one_worker_even_for_concurrent_repeats(self):
        entered, resume = Event(), Event()
        def pending(post):
            entered.set()
            resume.wait(4)
            return generate(post)
        self.generate.side_effect = pending
        first = self.imports.start(URL)
        self.assertTrue(entered.wait(4))
        duplicate = self.imports.start(URL + "?s=20")
        resume.set()
        self.assertEqual(duplicate["edition"], first["edition"])
        self.assertEqual(self.wait()["state"], "ready")
        self.generate.assert_called_once()

    def test_regenerate_creates_new_edition_and_preserves_previous_copy_and_identity(self):
        self.imports.resolve = lambda ident: "stable-original-event"
        old = self.wait()
        self.imports.resolve = lambda ident: "different-daily-event"
        self.generate.side_effect = lambda p: {**generate(p), "body":"新版正文", "publish_url":""}
        pending = self.imports.start(URL, regenerate=True)
        self.assertNotEqual(old["edition"],pending["edition"])
        new = self.wait()
        self.assertEqual(new["entry"]["id"],old["entry"]["id"])
        self.assertEqual(new["entry"]["body"],"新版正文")
        historical = imported_entry(self.root,old["entry"]["id"],old["edition"])
        self.assertEqual(historical[1]["body"],old["entry"]["body"])
        # The archived import remains immutable, but its editable publish copy
        # follows the current no-X-source-links policy.
        self.assertIn(URL, historical[1]["body"])
        self.assertEqual(self.publish.status(old["edition"],old["entry"]["id"])["copy"]["x"]["body"],
                         old["entry"]["body"].removesuffix("\n\n" + URL))
        self.assertEqual(imported_entry(self.root,old["entry"]["id"],old["edition"])[1]["body"],
                         old["entry"]["body"])
        self.assertEqual(self.publish.status(new["edition"],new["entry"]["id"])["copy"]["x"]["body"],"新版正文")
        self.assertEqual(self.generate.call_count,2)
        self.run_local.assert_not_called()

    def test_real_media_path_and_tamper_check(self):
        job = self.wait()
        entry = job["entry"]
        status = self.publish.status(job["edition"], entry["id"])
        req = dict(edition=job["edition"], event=entry["id"], source_nonce="a"*32,
                   requested=status["available_platforms"], copy=status["copy"])
        parts = media_for_job(self.root, self.publish.cache, req)
        self.assertEqual(set(parts), set(req["requested"]))
        self.assertEqual(Path(parts["x"]["media_file"]).read_bytes(), MOVIE)
        self.assertEqual(parts["bilibili"]["source_url"], URL)
        self.assertEqual(parts["kuaishou"]["source_author"], "@fofrAI")
        Path(parts["x"]["media_file"]).unlink()
        name = entry["media"]["path"].split("/")[-1]
        self.imports.media(name).write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.imports.media(name)
        with self.assertRaises(ValueError):
            media_for_job(self.root, self.publish.cache, req)
        self.run_local.assert_not_called()

    def test_failure_retry_and_no_path_or_script_injection(self):
        self.generate.side_effect = RuntimeError("请重试")
        failed = self.wait()
        self.assertEqual(failed["state"], "error")
        self.assertNotIn("entry", failed)
        self.generate.side_effect = lambda p: dict(generate(p), url="javascript:alert(1)")
        self.assertEqual(self.wait()["state"], "error")
        self.generate.side_effect = generate
        self.assertEqual(self.wait()["state"], "ready")
        self.fetch.side_effect = lambda url, stage: dict(fetch(url, stage), media={"path": "../unsafe.mp4"})
        self.assertEqual(self.wait(URL[:-1] + "4")["state"], "error")
        self.assertEqual(self.generate.call_count, 3)

    def test_text_only_and_existing_event(self):
        self.fetch.side_effect = lambda url, stage: dict(fetch(url, stage), media=None, attachments=[])
        prior = {"entry": {"showcase": {"post": URL + "?s=20"}}, "event": "already-published"}
        server = SimpleNamespace(publisher=Mock())
        server.publisher.history.return_value = {"items": [prior]}
        self.imports.resolve = lambda ident: prior_event(server, ident)
        ready = self.wait()
        self.assertEqual(ready["entry"]["id"], prior["event"])
        self.assertIsNone(ready["entry"]["media"])
        self.assertEqual(self.publish.status(ready["edition"], prior["event"])["available_platforms"], ["x", "xhs"])

    def test_http_boundaries_and_verified_media_ranges(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), Quiet) as http:
            http.x_imports = self.imports
            thread = Thread(target=http.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
            thread.start()
            def call(method, path="", body=None, headers=HEADERS):
                conn = HTTPConnection("127.0.0.1", http.server_port, timeout=5)
                try:
                    conn.request(method, "/api/x-import" + path, body, headers)
                    response = conn.getresponse()
                    return response.status, response.read()
                finally:
                    conn.close()
            try:
                payload = json.dumps({"url": URL})
                self.assertEqual(call("POST", body=payload, headers=dict(HEADERS, Origin="https://example.org"))[0], 403)
                self.assertEqual(call("POST", body=payload, headers={"Origin": ORIGIN})[0], 403)
                for bad in ('{}', '{"url":"http://127.0.0.1/"}', '{"url":"a","url":"b"}',
                            json.dumps({"url": URL, "action": "publish"}), '[]'):
                    self.assertEqual(call("POST", body=bad)[0], 400)
                self.assertEqual(call("GET", "?id=2&id=3")[0], 400)
                self.assertEqual(call("GET", "/media/../../private")[0], 400)
                self.fetch.assert_not_called()
                self.assertIn(call("POST", body=payload)[0], (200, 202))
                job = self.wait()
                self.assertEqual(json.loads(call("GET", "?id=" + ID)[1]), job)
                self.assertEqual(json.loads(call("GET")[1])["items"], [job])
                media = job["entry"]["media"]["path"].removeprefix("/api/x-import")
                self.assertEqual(call("HEAD", media), (200, b""))
                self.assertEqual(call("GET", media, headers=dict(HEADERS, Range="bytes=1-4")), (206, MOVIE[1:5]))
                self.assertEqual(call("POST", media, payload)[0], 405)
                self.assertEqual(call("GET", media + "?bad")[0], 400)
                self.run_local.assert_not_called()
            finally:
                http.shutdown()
                thread.join(2)


if __name__ == "__main__":
    unittest.main()
