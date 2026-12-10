"""Exercise publishing HTTP boundaries with fake workers; never opens a browser or posts."""
import copy
import json
import tempfile
import unittest
from functools import partial
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from threading import Thread
from unittest.mock import Mock, patch
from urllib.parse import urlencode

from preview import PreviewHandler


API = "/api/publish"
ORIGIN = "https://csdjk.github.io"
EDITION = "2026-12-09T20:58:29+08:00"
EVENT = "publishing-http-sample"
JOB_ID = "0123456789abcdef" * 2
QUERY = urlencode({"edition": EDITION, "event": EVENT})
COPY = {
    "x": {"body": "这个效果居然能直接试！\n\nhttps://github.com/example/demo"},
    "xhs": {"title": "这个效果，居然能直接试！", "body": "保留原片中的真实演示！", "tags": ["技术分享"]},
}
PAYLOAD = {
    "action": "prepare", "edition": EDITION, "event": EVENT,
    "platforms": ["x", "xhs"], "copy": COPY, "source_nonce": "a" * 32,
}


def encode(value):
    return json.dumps(value, ensure_ascii=False).encode("utf-8")


class QuietHandler(PreviewHandler):
    def log_message(self, format, *args):
        pass


class PublisherHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(QuietHandler, directory=directory.name))
        cls.port = cls.server.server_port
        cls.thread = Thread(
            target=cls.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join(timeout=2)
        cls.server.server_close()

    def setUp(self):
        self.publisher = Mock(spec=["status", "submit"])
        self.regenerator = Mock(spec=["status", "start"])
        self.job = {
            "id": JOB_ID, "edition": EDITION, "event": EVENT,
            "intent": "prepare", "state": "queued",
            "platforms": {"x": {"state": "queued"}, "xhs": {"state": "queued"}},
            "updated_at": 1,
        }
        self.report = {
            "entry": {"id": EVENT, "edition": EDITION, "media": {"type": "video", "filename": "demo.mp4"}},
            "copy": copy.deepcopy(COPY), "job": None,
        }
        self.publisher.status.return_value = self.report
        self.publisher.submit.return_value = self.job
        self.regenerator.status.return_value = {"state": "idle"}
        self.regenerator.start.return_value = {"state": "running", "edition": EDITION}
        self.server.publisher = self.publisher
        self.server.regenerator = self.regenerator
        self.headers = {
            "Origin": ORIGIN, "Content-Type": "application/json",
            "X-X-Picks-Action": "publish",
        }

    def request(self, method, path=None, headers=None, body=None, omit_length=False):
        headers = dict(headers or {})
        if path is None:
            path = API + ("?" + QUERY if method == "GET" else "")
        if body is not None and not omit_length and not any(k.lower() == "content-length" for k in headers):
            headers["Content-Length"] = str(len(body))
        connection = HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            connection.putrequest(method, path, skip_host=any(k.lower() == "host" for k in headers))
            for key, value in headers.items():
                connection.putheader(key, value)
            # Send these small, complete requests in one write. HTTPConnection
            # normally writes headers/body separately; an early HTTP/1.0 403
            # can close before the body arrives and reset the socket on Windows.
            chunks = []
            with patch.object(connection, "send", side_effect=chunks.append):
                connection.endheaders(body)
            connection.send(b"".join(chunks))
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()

    def assert_message(self, body, expected=None):
        payload = json.loads(body)
        self.assertEqual(set(payload), {"message"})
        self.assertIsInstance(payload["message"], str)
        self.assertTrue(payload["message"])
        self.assertLessEqual(len(payload["message"]), 300)
        if expected is not None:
            self.assertEqual(payload["message"], expected)

    def assert_no_work(self):
        self.publisher.submit.assert_not_called()
        self.regenerator.start.assert_not_called()

    def test_get_returns_copy_and_job_without_starting_work(self):
        for origin in (None, ORIGIN, f"http://localhost:{self.port}", f"http://127.0.0.1:{self.port}"):
            with self.subTest(origin=origin):
                headers = {"Origin": origin} if origin is not None else {}
                status, reply, body = self.request("GET", headers=headers)
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(body), self.report)
                self.publisher.status.assert_called_with(EDITION, EVENT, None)
                self.assertEqual(reply["Cache-Control"], "no-store")
                self.assertEqual(reply["X-Frame-Options"], "DENY")
                self.assertEqual(reply.get_content_type(), "application/json")
                self.assertEqual(reply.get_content_charset(), "utf-8")
                if origin:
                    self.assertEqual(reply["Access-Control-Allow-Origin"], origin)
                    self.assertIn("origin", reply["Vary"].lower())
                else:
                    self.assertIsNone(reply["Access-Control-Allow-Origin"])
        self.assert_no_work()
        self.regenerator.status.assert_not_called()

    def test_get_job_id_keeps_copy_and_passes_exact_identity(self):
        self.report["job"] = copy.deepcopy(self.job)
        status, _, body = self.request("GET", path=API + "?" + QUERY + "&job_id=" + JOB_ID)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), self.report)
        self.publisher.status.assert_called_once_with(EDITION, EVENT, JOB_ID)
        self.assert_no_work()

    def test_pages_preflight_allows_explicit_action_and_private_network(self):
        for origin in (ORIGIN, f"http://localhost:{self.port}", f"http://127.0.0.1:{self.port}"):
            with self.subTest(origin=origin):
                status, reply, body = self.request("OPTIONS", headers={
                    "Origin": origin, "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "content-type,x-x-picks-action",
                    "Access-Control-Request-Private-Network": "true",
                })
                self.assertEqual(status, 204)
                self.assertEqual(body, b"")
                self.assertEqual(reply["Access-Control-Allow-Origin"], origin)
                self.assertEqual(reply["Access-Control-Allow-Private-Network"], "true")
                self.assertIn("POST", reply["Access-Control-Allow-Methods"])
                allowed = {item.strip().lower() for item in reply["Access-Control-Allow-Headers"].split(",")}
                self.assertTrue({"content-type", "x-x-picks-action"} <= allowed)
        self.publisher.status.assert_not_called()
        self.assert_no_work()

    def test_untrusted_origin_cannot_read_preflight_or_submit(self):
        origins = (
            "null", "https://example.org", "https://csdjk.github.io.example.org",
            "http://csdjk.github.io", "http://localhost:1",
        )
        for origin in origins:
            for method in ("GET", "OPTIONS", "POST"):
                with self.subTest(origin=origin, method=method):
                    status, reply, body = self.request(
                        method, headers={**self.headers, "Origin": origin},
                        body=encode(PAYLOAD) if method == "POST" else None)
                    self.assertEqual(status, 403)
                    self.assertNotIn(reply["Access-Control-Allow-Origin"], (origin, "*"))
                    self.assert_message(body)
        self.publisher.status.assert_not_called()
        self.assert_no_work()

    def test_wrong_host_cannot_read_preflight_or_submit(self):
        for host in ("", "example.org", f"example.org:{self.port}", "127.0.0.1:1", f"localhost.example.org:{self.port}"):
            for method in ("GET", "OPTIONS", "POST"):
                with self.subTest(host=host, method=method):
                    status, _, body = self.request(
                        method, headers={**self.headers, "Host": host},
                        body=encode(PAYLOAD) if method == "POST" else None)
                    self.assertEqual(status, 403)
                    self.assert_message(body)
        self.publisher.status.assert_not_called()
        self.assert_no_work()

    def test_write_provenance_and_content_type_are_required(self):
        for missing, expected in (("Origin", 403), ("X-X-Picks-Action", 403), ("Content-Type", 415)):
            with self.subTest(missing=missing):
                headers = dict(self.headers)
                headers.pop(missing)
                status, _, body = self.request("POST", headers=headers, body=encode(PAYLOAD))
                self.assertEqual(status, expected)
                self.assert_message(body)
        for patch, expected in (
            ({"X-X-Picks-Action": "regenerate"}, 403),
            ({"X-X-Picks-Action": "Publish"}, 403),
            ({"Content-Type": "text/plain"}, 415),
            ({"Content-Type": "application/x-www-form-urlencoded"}, 415),
        ):
            with self.subTest(patch=patch):
                status, _, body = self.request("POST", headers={**self.headers, **patch}, body=encode(PAYLOAD))
                self.assertEqual(status, expected)
                self.assert_message(body)
        status, _, body = self.request("OPTIONS")
        self.assertEqual(status, 403)
        self.assert_message(body)
        self.assert_no_work()

    def test_valid_post_reaches_only_publisher_and_uses_202_for_active_jobs(self):
        for hostname in ("localhost", "127.0.0.1"):
            for state in ("queued", "running", "ready", "completed", "partial", "cancelled", "error"):
                with self.subTest(hostname=hostname, state=state):
                    self.job["state"] = state
                    status, reply, body = self.request("POST", headers={
                        **self.headers, "Origin": f"http://{hostname}:{self.port}",
                        "Content-Type": "application/json; charset=utf-8",
                    }, body=encode(PAYLOAD))
                    self.assertEqual(status, 202 if state in {"queued", "running"} else 200)
                    self.assertEqual(json.loads(body), self.job)
                    self.assertEqual(reply["Access-Control-Allow-Origin"], f"http://{hostname}:{self.port}")
                    self.publisher.submit.assert_called_with(PAYLOAD)
        self.regenerator.start.assert_not_called()
        self.regenerator.status.assert_not_called()

    def test_query_rejects_missing_empty_duplicate_and_unknown_fields(self):
        invalid = (
            "", urlencode({"edition": EDITION}), urlencode({"event": EVENT}),
            urlencode({"edition": "", "event": EVENT}), urlencode({"edition": EDITION, "event": ""}),
            QUERY + "&job_id=", QUERY + "&extra=1",
            QUERY + "&edition=" + EDITION, QUERY + "&event=" + EVENT,
            QUERY + "&ev%65nt=" + EVENT, QUERY + "&job_id=" + JOB_ID + "&job_id=" + JOB_ID,
            QUERY + "&broken", QUERY + "&job_id=" + "a" * 161,
            urlencode({"edition": "a" * 161, "event": EVENT}),
            urlencode({"edition": EDITION, "event": "a" * 161}),
        )
        for query in invalid:
            with self.subTest(query=query):
                status, _, body = self.request("GET", path=API + ("?" + query if query else ""))
                self.assertEqual(status, 400)
                self.assert_message(body)
        self.publisher.status.assert_not_called()
        self.assert_no_work()

    def test_get_validation_errors_are_400_and_never_start_work(self):
        for message in ("时间必须带时区。", "选题标识无效。", "发布任务无效。"):
            with self.subTest(message=message):
                self.publisher.status.side_effect = ValueError(message)
                status, _, body = self.request("GET")
                self.assertEqual(status, 400)
                self.assert_message(body, message)
        self.assert_no_work()

    def test_post_has_no_query_and_json_root_must_be_object(self):
        status, _, body = self.request("POST", path=API + "?" + QUERY, headers=self.headers, body=encode(PAYLOAD))
        self.assertEqual(status, 400)
        self.assert_message(body)
        for value in (None, [], ["publish"], True, 10, "publish"):
            with self.subTest(value=value):
                status, _, body = self.request("POST", headers=self.headers, body=encode(value))
                self.assertEqual(status, 400)
                self.assert_message(body)
        self.assert_no_work()

    def test_malformed_and_duplicate_json_never_reach_publisher(self):
        for data in (b"not json", b'{"action":', b"\xff", b"[" * 1200 + b"0" + b"]" * 1200):
            with self.subTest(data_prefix=data[:30]):
                status, _, body = self.request("POST", headers=self.headers, body=data)
                self.assertEqual(status, 400)
                self.assert_message(body, "发布请求格式无效。")
        for data in (
            b'{"action":"prepare","action":"publish"}',
            b'{"copy":{"x":{"body":"first","body":"second"}}}',
        ):
            with self.subTest(data=data):
                status, _, body = self.request("POST", headers=self.headers, body=data)
                self.assertEqual(status, 400)
                self.assert_message(body, "发布请求含重复字段。")
        self.assert_no_work()

    def test_body_limit_is_120000_utf8_bytes(self):
        data = encode(PAYLOAD)
        self.assertGreater(len(data), len(data.decode("utf-8")))
        accepted = data + b" " * (120000 - len(data))
        status, _, body = self.request("POST", headers=self.headers, body=accepted)
        self.assertEqual(status, 202)
        self.assertEqual(json.loads(body), self.job)
        self.publisher.submit.assert_called_once_with(PAYLOAD)
        self.publisher.submit.reset_mock()
        status, _, body = self.request("POST", headers=self.headers, body=accepted + b" ")
        self.assertEqual(status, 400)
        self.assert_message(body)
        self.assert_no_work()

    def test_missing_invalid_length_and_transfer_encoding_never_reach_publisher(self):
        cases = [
            ({"Content-Length": length}, b"") for length in ("0", "-1", "invalid", "120001")
        ] + [
            ({"Transfer-Encoding": "chunked"}, b"0\r\n\r\n"),
            ({"Transfer-Encoding": "identity"}, encode(PAYLOAD)),
        ]
        for extra, data in cases:
            with self.subTest(extra=extra):
                status, _, body = self.request("POST", headers={**self.headers, **extra}, body=data)
                self.assertEqual(status, 400)
                self.assert_message(body)
        status, _, body = self.request("POST", headers=self.headers, body=encode(PAYLOAD), omit_length=True)
        self.assertEqual(status, 400)
        self.assert_message(body)
        self.assert_no_work()

    def test_content_validation_reason_survives_and_is_bounded(self):
        for message in ("小红书正文和话题合计请控制在1000字以内。", "请选择发布平台。", "文案" * 200):
            with self.subTest(message=message[:30]):
                self.publisher.submit.side_effect = ValueError(message)
                status, _, body = self.request("POST", headers=self.headers, body=encode(PAYLOAD))
                self.assertEqual(status, 400)
                self.assert_message(body, message[:300])
        self.regenerator.start.assert_not_called()

    def test_backend_errors_return_503_without_leaking_details(self):
        for failure in (OSError("private filesystem detail"), RuntimeError("private worker detail"), AttributeError("not ready")):
            for method in ("GET", "POST"):
                with self.subTest(failure=type(failure).__name__, method=method):
                    self.publisher.status.side_effect = failure
                    self.publisher.submit.side_effect = failure
                    status, _, body = self.request(
                        method, headers=self.headers, body=encode(PAYLOAD) if method == "POST" else None)
                    self.assertEqual(status, 503)
                    self.assert_message(body)
                    self.assertNotIn(str(failure), body.decode("utf-8"))
        self.regenerator.start.assert_not_called()

    def test_unknown_paths_never_touch_workers(self):
        for method in ("GET", "OPTIONS", "POST"):
            with self.subTest(method=method):
                status, _, _ = self.request(
                    method, path=API + "/", headers=self.headers,
                    body=encode(PAYLOAD) if method == "POST" else None)
                self.assertEqual(status, 404)
        self.publisher.status.assert_not_called()
        self.assert_no_work()

    def test_regeneration_remains_separate_and_requires_its_own_action(self):
        status, _, body = self.request("GET", path="/api/regenerate")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"state": "idle"})
        self.regenerator.status.assert_called_once_with()
        status, _, body = self.request(
            "POST", path="/api/regenerate", headers=self.headers, body=encode({"edition": EDITION}))
        self.assertEqual(status, 403)
        self.regenerator.start.assert_not_called()
        status, _, body = self.request(
            "POST", path="/api/regenerate",
            headers={**self.headers, "X-X-Picks-Action": "regenerate"},
            body=encode({"edition": EDITION}))
        self.assertEqual(status, 202)
        self.assertEqual(json.loads(body), {"state": "running", "edition": EDITION})
        self.regenerator.start.assert_called_once_with(EDITION)
        self.publisher.status.assert_not_called()
        self.publisher.submit.assert_not_called()


if __name__ == "__main__":
    unittest.main()
