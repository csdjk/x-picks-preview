"""Exercise history HTTP access and scheduled dispatch without running Codex."""
import json
import tempfile
import unittest
from datetime import datetime, timedelta
from functools import partial
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import Mock

from batch import BEIJING
from preview import PreviewHandler
from selection_history import SelectionHistory
from test_selection_history import package


class QuietHandler(PreviewHandler):
    def log_message(self, format, *args):
        pass


class SelectionHistoryHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.directory.cleanup)
        cls.root = Path(cls.directory.name)
        cls.now = datetime.now(BEIJING).replace(microsecond=0)
        cls.history = SelectionHistory(cls.root / "history")
        archive, cls.batch, cls.media = package(cls.root, cls.now, data=b"0123456789", suffix=".mp4")
        cls.record = cls.history.record_archive(archive)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=cls.directory.name))
        cls.server.selection_history = cls.history
        cls.port = cls.server.server_port
        cls.thread = Thread(target=cls.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join(timeout=2)
        cls.server.server_close()

    def setUp(self):
        self.worker = Mock(spec=["start", "status"])
        self.worker.start.return_value = {"state": "queued"}
        self.worker.status.return_value = {"state": "idle"}
        self.server.regenerator = self.worker

    def request(self, path, method="GET", body=None, headers=None):
        client = HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            client.request(method, path, body=body, headers=headers or {})
            response = client.getresponse()
            return response.status, response.headers, response.read()
        finally:
            client.close()

    def test_listing_batch_and_media_reads_never_start_generation(self):
        code, _, body = self.request("/api/selection/history", headers={"Origin": "https://csdjk.github.io"})
        self.assertEqual(code, 200)
        index = json.loads(body)
        entry = index["entries"][0]
        self.assertEqual(entry["id"], self.record["id"])
        code, _, body = self.request("/api/selection/batch?id=" + entry["id"])
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body), self.batch)
        code, headers, body = self.request("/api/selection/media/" + self.media.name, headers={"Range": "bytes=2-5"})
        self.assertEqual(code, 206)
        self.assertEqual(body, b"2345")
        self.assertEqual(headers["Content-Range"], "bytes 2-5/10")
        self.worker.start.assert_not_called()

    def test_forbidden_origin_malformed_identity_and_readonly_post_are_blocked(self):
        code, _, _ = self.request("/api/selection/history", headers={"Origin": "https://evil.example"})
        self.assertEqual(code, 403)
        for path in ("/api/selection/history?extra=1", "/api/selection/batch?id=../../private",
                     "/api/selection/batch?id=" + self.record["id"] + "&id=other",
                     "/api/selection/media/../../private", "/api/selection/media/" + self.media.name + "?extra=1"):
            code, _, _ = self.request(path)
            self.assertTrue(400 <= code < 500, path)
        code, _, _ = self.request("/api/selection/history", method="POST",
                                  headers={"Origin": "https://csdjk.github.io"})
        self.assertEqual(code, 405)
        self.worker.start.assert_not_called()

    def test_scheduled_slot_reaches_worker_and_invalid_slot_does_not(self):
        slot = (self.now - timedelta(days=1)).replace(hour=6, minute=0, second=0)
        base = {"edition": self.batch["updated_at"], "source": "scheduled", "slot": slot.isoformat()}
        headers = {"Origin": f"http://127.0.0.1:{self.port}", "Content-Type": "application/json",
                   "X-X-Picks-Action": "regenerate"}
        code, _, _ = self.request("/api/regenerate", "POST", json.dumps(base).encode(), headers)
        self.assertEqual(code, 202)
        self.worker.start.assert_called_once_with(self.batch["updated_at"], source="scheduled", slot=slot.isoformat())
        self.worker.start.reset_mock()
        for invalid in ({"source": "other"}, {"slot": slot.replace(hour=7).isoformat()},
                        {"slot": slot.replace(minute=1).isoformat()},
                        {"slot": (slot + timedelta(days=3)).isoformat()},
                        {"slot": slot.replace(tzinfo=None).isoformat()}):
            code, _, _ = self.request("/api/regenerate", "POST",
                                      json.dumps({**base, **invalid}).encode(), headers)
            self.assertEqual(code, 400, invalid)
        self.worker.start.assert_not_called()


if __name__ == "__main__":
    unittest.main()
