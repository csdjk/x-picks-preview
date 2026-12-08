"""Exercise the local regeneration API over HTTP without starting a selection run."""

import json
import tempfile
import unittest
from functools import partial
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from threading import Thread
from unittest.mock import Mock

from preview import PreviewHandler


API = "/api/regenerate"
ORIGIN = "https://csdjk.github.io"
EDITION = "2026-12-08T14:04:21+08:00"
POST_DATA = json.dumps({"edition": EDITION}).encode("utf-8")


class QuietHandler(PreviewHandler):
    def log_message(self, format, *args):
        pass


class RegenerationHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=directory.name))
        cls.port = cls.server.server_port
        cls.thread = Thread(target=cls.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join(timeout=2)
        cls.server.server_close()

    def setUp(self):
        self.jobs = Mock(spec=["start", "status"])
        self.idle = {"state": "idle"}
        self.running = {"state": "running", "edition": EDITION}
        self.jobs.status.return_value = self.idle
        self.jobs.start.return_value = self.running
        self.server.regenerator = self.jobs
        self.headers = {
            "Origin": ORIGIN,
            "Content-Type": "application/json",
            "X-X-Picks-Action": "regenerate",
        }

    def request(self, method, headers=None, body=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            connection.request(method, API, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()

    def test_reading_status_never_starts_work(self):
        for origin in (None, ORIGIN, f"http://localhost:{self.port}", f"http://127.0.0.1:{self.port}"):
            with self.subTest(origin=origin):
                headers = {"Origin": origin} if origin else {}
                status, reply, data = self.request("GET", headers)
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(data), self.idle)
                if origin == ORIGIN:
                    self.assertEqual(reply["Access-Control-Allow-Origin"], origin)
        self.jobs.start.assert_not_called()

    def test_pages_preflight_and_explicit_post_reach_the_runner(self):
        headers = {
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-x-picks-action",
        }
        status, reply, _ = self.request("OPTIONS", headers)
        self.assertTrue(200 <= status < 300)
        self.assertEqual(reply["Access-Control-Allow-Origin"], ORIGIN)
        self.assertIn("origin", reply["Vary"].lower())
        self.assertIn("POST", reply["Access-Control-Allow-Methods"].upper())
        allowed = {s.strip().lower() for s in reply["Access-Control-Allow-Headers"].split(",")}
        self.assertTrue({"content-type", "x-x-picks-action"} <= allowed)
        self.jobs.start.assert_not_called()

        status, reply, body = self.request("POST", self.headers, POST_DATA)
        self.assertTrue(200 <= status < 300)
        self.assertEqual(reply["Access-Control-Allow-Origin"], ORIGIN)
        self.assertEqual(json.loads(body), self.running)
        self.jobs.start.assert_called_once_with(EDITION)

    def test_both_local_origins_accept_an_explicit_action(self):
        for hostname in ("localhost", "127.0.0.1"):
            with self.subTest(hostname=hostname):
                origin = f"http://{hostname}:{self.port}"
                status, _, _ = self.request("POST", {**self.headers, "Origin": origin}, POST_DATA)
                self.assertTrue(200 <= status < 300)
                self.jobs.start.assert_called_once_with(EDITION)
                self.jobs.start.reset_mock()

    def test_wrong_origin_or_host_never_reaches_runner(self):
        for origin in ("null", "https://example.org", "https://csdjk.github.io.example.org", "http://csdjk.github.io", "http://localhost:1"):
            with self.subTest(origin=origin):
                status, reply, _ = self.request("POST", {**self.headers, "Origin": origin}, POST_DATA)
                self.assertTrue(400 <= status < 500)
                self.assertNotIn(reply["Access-Control-Allow-Origin"], (origin, "*"))
        for method in ("GET", "POST"):
            with self.subTest(method=method):
                headers = {**self.headers, "Host": f"example.org:{self.port}"}
                status, _, _ = self.request(method, headers, POST_DATA if method == "POST" else None)
                self.assertTrue(400 <= status < 500)
        self.jobs.start.assert_not_called()

    def test_cross_origin_status_is_not_disclosed(self):
        origin = "https://example.org"
        status, reply, _ = self.request("GET", {"Origin": origin})
        self.assertTrue(400 <= status < 500)
        self.assertNotIn(reply["Access-Control-Allow-Origin"], (origin, "*"))
        self.jobs.start.assert_not_called()

    def test_missing_provenance_or_malformed_body_never_starts_work(self):
        for missing in ("Origin", "X-X-Picks-Action", "Content-Type"):
            with self.subTest(missing=missing):
                headers = dict(self.headers)
                del headers[missing]
                status, _, _ = self.request("POST", headers, POST_DATA)
                self.assertTrue(400 <= status < 500)
        for headers, body in (
            ({"Content-Type": "text/plain"}, POST_DATA),
            ({"X-X-Picks-Action": "other"}, POST_DATA),
            ({}, b"not json"),
            ({}, b"{}"),
            ({}, b'{"edition":"not-a-date"}'),
            ({}, b'{"edition":"2026-12-08T10:00:00"}'),
            ({}, json.dumps({"edition": EDITION, "extra": True}).encode("utf-8")),
        ):
            with self.subTest(headers=headers, body=body):
                status, _, _ = self.request("POST", {**self.headers, **headers}, body)
                self.assertTrue(400 <= status < 500)
        self.jobs.start.assert_not_called()


if __name__ == "__main__":
    unittest.main()
