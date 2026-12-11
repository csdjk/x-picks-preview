"""Preview a verified daily selection on this computer."""

import argparse
import json
import os
import sys
from datetime import datetime, timedelta
import re
import shutil
import tempfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qsl
from zipfile import BadZipFile

from batch import BEIJING, validate_archive, validate_manifest
from selection_history import ASSET, BATCH_ID, SelectionHistory
from media_sizes import embed_media_sizes


PROJECT = Path(__file__).resolve().parents[1]
PACKAGE_NAME = re.compile(r"x-picks-(\d{4}-\d{2}-\d{2})(?:-[\w-]+)?\.zip")


def latest_archive(directory):
    candidates = []
    for path in directory.glob("x-picks-*.zip"):
        match = PACKAGE_NAME.fullmatch(path.name)
        if match and path.is_file():
            candidates.append((match[1], path.stat().st_mtime_ns, path))
    if not candidates:
        raise ValueError("没有找到选题包，请在命令后指定 selection.zip 的路径。")
    return max(candidates)[2]


class PreviewSite:
    """Activate complete editions atomically. Open tabs keep access to their old media."""

    def __init__(self, directory, history=None):
        self.history = history
        self.root = directory
        self.media = directory / "media"
        self.media.mkdir()
        self.active = None

    def activate(self, archive):
        stage = Path(tempfile.mkdtemp(prefix="edition-", dir=self.root))
        try:
            batch = validate_archive(archive, stage)
            for asset in ("index.html", "style.css", "app.js", "feedback.js", "regenerate.js", "publisher.js", "x-import.js", "publication-history.js", "selection-history.js", "generation-prompt.js", "analytics.js", "analytics.css", "comments.js", "comments.css", "x-text.js", "floating-window.js", "favorites.js"):
                shutil.copyfile(PROJECT / "site" / asset, stage / asset)
            embed_media_sizes(stage, validate_manifest(batch))
            # Media names contain their SHA-256, so editions can safely share them.
            for asset in (stage / "media").glob("*"):
                target = self.media / asset.name
                if target.exists():
                    asset.unlink()
                else:
                    os.replace(asset, target)
            if self.history is not None:
                self.history.record_archive(archive, source="imported")
            self.active = stage
            return batch
        except Exception:
            shutil.rmtree(stage, ignore_errors=True)
            raise


class PreviewHandler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        if getattr(self, "history_asset", None) is not None:
            return str(self.history_asset)
        site = getattr(self.server, "preview_site", None)
        if site is None:
            return super().translate_path(path)
        self.directory = str(site.active)
        local = Path(super().translate_path(path))
        relative = local.relative_to(self.directory)
        if relative.parts[:1] == ("media",):
            return str(site.root / relative)
        return str(local)

    def _api(self):
        path = urlsplit(self.path).path
        return (path in {"/api/x-import", "/api/regenerate", "/api/publish", "/api/publish/history",
                        "/api/selection/history", "/api/selection/batch", "/api/favorites",
                        "/api/analytics", "/api/analytics/status", "/api/analytics/reports", "/api/analytics/report",
                        "/api/comments", "/api/comments/status", "/api/comments/items"}
                or path.startswith(("/api/publish/media/", "/api/selection/media/", "/api/x-import/media/", "/api/favorites/media/")))

    def _authorize(self, write=False):
        # Check Host as well as Origin before touching the local worker.
        port = self.server.server_address[1]
        hosts = {f"localhost:{port}", f"127.0.0.1:{port}"}
        origins = {"https://csdjk.github.io", *(f"http://{host}" for host in hosts)}
        origin = self.headers.get("Origin")
        if self.headers.get("Host", "").lower() not in hosts or (origin not in origins and (origin or write)):
            self._json(403, {"message": "此来源无法使用本机选题服务。"})
            return False
        self.api_origin = origin
        return True

    def _json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        # Some POSTs are rejected from their headers alone. On Windows, closing
        # with unread body bytes can reset the socket before the 4xx reaches the
        # caller. Discard a bounded amount without parsing it or dispatching work.
        if self.command == "POST" and 400 <= code < 500 and self.close_connection:
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if size > 0:
                    self.connection.settimeout(0.15)
                    self.rfile.read1(min(size, 120000))
            except (OSError, ValueError):
                pass

    def do_OPTIONS(self):
        if not self._api():
            self.send_error(404)
            return
        if not self._authorize(write=True):
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-X-Picks-Action")
        if self.headers.get("Access-Control-Request-Private-Network") == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if not self._api():
            super().do_GET()
            return
        if self._authorize():
            path = urlsplit(self.path).path
            if path == "/api/x-import":
                from x_imports import handle
                handle(self, "GET")
                return
            if path.startswith("/api/comments"):
                from comments_api import get
                get(self)
                return
            if path.startswith("/api/analytics"):
                from analytics_api import get
                get(self)
                return
            if path == "/api/favorites" or path.startswith("/api/favorites/media/"):
                from favorites_api import get
                get(self)
                return
            if path == "/api/selection/history":
                self._selection_history_get()
                return
            if path == "/api/selection/batch":
                self._selection_batch_get()
                return
            if path.startswith(("/api/selection/media/", "/api/x-import/media/")):
                self._selection_media_get()
                return
            if path == "/api/publish/history":
                self._publish_history_get()
                return
            if path.startswith("/api/publish/media/"):
                self._publish_media_get()
                return
            if path == "/api/publish":
                self._publish_get()
                return
            try:
                state = self.server.regenerator.status()
            except (OSError, RuntimeError):
                self._json(503, {"message": "暂时无法读取本机任务。"})
                return
            self._json(200, state)

    def do_POST(self):
        if not self._api():
            self.send_error(404)
            return
        if not self._authorize(write=True):
            return
        path = urlsplit(self.path).path
        if path == "/api/x-import":
            from x_imports import handle
            handle(self, "POST")
            return
        if path.startswith("/api/x-import/media/"):
            self._json(405, {"message": "导入素材只供查看。"})
            return
        if path.startswith("/api/comments"):
            from comments_api import post
            post(self)
            return
        if path.startswith("/api/analytics"):
            from analytics_api import post
            post(self)
            return
        if path == "/api/favorites":
            from favorites_api import post
            post(self)
            return
        if path.startswith("/api/favorites/media/"):
            self._json(405, {"message": "收藏素材只供读取。"})
            return
        if path.startswith("/api/selection/"):
            self._json(405, {"message": "选题历史只供查看。"})
            return
        if path == "/api/publish/history" or path.startswith("/api/publish/media/"):
            self._json(405, {"message": "发布记录只供查看。"})
            return
        if path == "/api/publish":
            self._publish_post()
            return
        if self.headers.get("X-X-Picks-Action") != "regenerate":
            self._json(403, {"message": "请从选题页点击换一批。"})
            return
        if self.headers.get_content_type() != "application/json":
            self._json(415, {"message": "选题请求格式错误。"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 512 or "Transfer-Encoding" in self.headers:
                raise ValueError
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict) or set(payload) not in ({"edition"}, {"edition", "source", "slot"}):
                raise ValueError
            edition = payload["edition"]
            scheduled = "source" in payload
            if scheduled:
                if payload["source"] != "scheduled" or not isinstance(payload["slot"], str):
                    raise ValueError
                slot = datetime.fromisoformat(payload["slot"])
                if (slot.tzinfo is None or slot.utcoffset() != timedelta(hours=8)
                        or slot.hour not in (6, 12, 18) or slot.minute or slot.second or slot.microsecond
                        or slot > datetime.now(BEIJING)):
                    raise ValueError
            if not isinstance(edition, str) or len(edition) > 50 or datetime.fromisoformat(edition.replace("Z", "+00:00")).tzinfo is None:
                raise ValueError
        except (ValueError, TypeError, RecursionError):
            self._json(400, {"message": "当前批次无效，请刷新后重试。"})
            return
        try:
            state = (self.server.regenerator.start(edition, source="scheduled", slot=payload["slot"])
                     if scheduled else self.server.regenerator.start(edition))
        except (ValueError, OSError, RuntimeError):
            self._json(503, {"message": "本机选题服务暂时无法启动，请重试。"})
            return
        self._json(202 if state["state"] in {"queued", "running"} else 200, state)

    def do_HEAD(self):
        if not self._api():
            return super().do_HEAD()
        if not self._authorize():
            return
        if urlsplit(self.path).path.startswith(("/api/selection/media/", "/api/x-import/media/")):
            self._selection_media_get(head_only=True)
            return
        if urlsplit(self.path).path.startswith("/api/favorites/media/"):
            from favorites_api import get
            get(self, head_only=True)
            return
        if urlsplit(self.path).path.startswith("/api/publish/media/"):
            self._publish_media_get(head_only=True)
            return
        self.send_response(405)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _selection_context(self):
        site = getattr(self.server, "preview_site", None)
        edition, removed = "", []
        if site is not None and site.active is not None:
            manifest = site.active / "data/latest.json"
            if manifest.is_file():
                edition = json.loads(manifest.read_text(encoding="utf-8"))["updated_at"]
            publication = site.active / "data/publication.json"
            if publication.is_file():
                removed = json.loads(publication.read_text(encoding="utf-8")).get("removed", [])
        return edition, removed

    def _selection_history_get(self):
        if urlsplit(self.path).query:
            self._json(400, {"message": "选题历史查询格式无效。"})
            return
        try:
            edition, removed = self._selection_context()
            base = f"http://127.0.0.1:{self.server.server_port}"
            result = self.server.selection_history.index(current_edition=edition, base_url=base, removed=removed)
        except (OSError, ValueError, RuntimeError, AttributeError):
            self._json(503, {"message": "暂时无法读取选题历史。"})
            return
        self._json(200, result)

    def _selection_batch_get(self):
        try:
            pairs = parse_qsl(urlsplit(self.path).query, keep_blank_values=True,
                              strict_parsing=True, max_num_fields=1)
            if len(pairs) != 1 or pairs[0][0] != "id" or not BATCH_ID.fullmatch(pairs[0][1]):
                raise ValueError
        except (ValueError, TypeError):
            self._json(400, {"message": "历史批次标识无效。"})
            return
        try:
            _, removed = self._selection_context()
            batch = self.server.selection_history.manifest(pairs[0][1], removed=removed)
        except ValueError as error:
            self._json(404, {"message": str(error)[:300]})
            return
        except (OSError, RuntimeError, AttributeError):
            self._json(503, {"message": "暂时无法读取这批选题。"})
            return
        self._json(200, batch)

    def _selection_media_get(self, head_only=False):
        parsed = urlsplit(self.path)
        manual = parsed.path.startswith("/api/x-import/media/")
        name = parsed.path.removeprefix("/api/x-import/media/" if manual else "/api/selection/media/")
        if parsed.query or not ASSET.fullmatch(name):
            self._json(400, {"message": "历史素材标识无效。"})
            return
        try:
            service = self.server.x_imports if manual else self.server.selection_history
            self.history_asset = service.media(name)
            source = self.send_head()
            if source:
                try:
                    if not head_only:
                        self.copyfile(source, self.wfile)
                finally:
                    source.close()
        except ValueError:
            self._json(404, {"message": "这条历史素材已过期或不可用。"})
        except (OSError, RuntimeError, AttributeError):
            self._json(503, {"message": "暂时无法读取历史素材。"})
        finally:
            self.history_asset = None

    def _publish_history_get(self):
        if urlsplit(self.path).query:
            self._json(400, {"message": "发布记录查询格式无效。"})
            return
        try:
            state = self.server.publisher.history()
        except (OSError, RuntimeError, AttributeError):
            self._json(503, {"message": "暂时无法读取发布记录。"})
            return
        self._json(200, state)

    def _publish_media_get(self, head_only=False):
        parsed = urlsplit(self.path)
        name = parsed.path.removeprefix("/api/publish/media/")
        if parsed.query or not re.fullmatch(r"[a-f0-9]{64}\.(?:mp4|png|jpe?g|gif)", name):
            self._json(400, {"message": "历史素材标识无效。"})
            return
        try:
            self.history_asset = self.server.publisher.history_media(name)
            source = self.send_head()
            if source:
                try:
                    if not head_only:
                        self.copyfile(source, self.wfile)
                finally:
                    source.close()
        except ValueError:
            self._json(404, {"message": "这条历史素材不可用。"})
        except (OSError, RuntimeError, AttributeError):
            self._json(503, {"message": "暂时无法读取历史素材。"})
        finally:
            self.history_asset = None

    def _publish_get(self):
        try:
            query = parse_qsl(urlsplit(self.path).query, keep_blank_values=True, strict_parsing=True, max_num_fields=3)
            values = dict(query)
            if len(values) != len(query) or not {"edition", "event"} <= set(values) or set(values) - {"edition", "event", "job_id"}:
                raise ValueError("发布查询格式无效。")
            if any(not isinstance(value, str) or not value or len(value) > 160 for value in values.values()):
                raise ValueError("发布查询格式无效。")
            state = self.server.publisher.status(values["edition"], values["event"], values.get("job_id"))
        except ValueError as error:
            self._json(400, {"message": str(error)[:300] or "选题无效，请刷新后重试。"})
            return
        except (OSError, RuntimeError, AttributeError):
            self._json(503, {"message": "暂时无法读取本机发布任务。"})
            return
        self._json(200, state)

    def _publish_post(self):
        if self.headers.get("X-X-Picks-Action") != "publish":
            self._json(403, {"message": "请从选题页的发布面板操作。"})
            return
        if urlsplit(self.path).query:
            self._json(400, {"message": "发布请求格式无效。"})
            return
        if self.headers.get_content_type() != "application/json":
            self._json(415, {"message": "发布请求格式错误。"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 120000 or "Transfer-Encoding" in self.headers:
                raise ValueError("发布请求过大或格式无效。")
            def unique_object(pairs):
                obj = {}
                for key, value in pairs:
                    if key in obj:
                        raise ValueError("发布请求含重复字段。")
                    obj[key] = value
                return obj
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8"), object_pairs_hook=unique_object)
            except (UnicodeError, json.JSONDecodeError, RecursionError):
                raise ValueError("发布请求格式无效。") from None
            if not isinstance(payload, dict):
                raise ValueError("发布请求格式无效。")
            state = self.server.publisher.submit(payload)
        except (UnicodeError, ValueError, TypeError, RecursionError) as error:
            message = str(error)[:300] if isinstance(error, ValueError) else "发布请求格式无效。"
            self._json(400, {"message": message or "发布请求格式无效。"})
            return
        except (OSError, RuntimeError, AttributeError):
            self._json(503, {"message": "本机发布服务暂时无法启动，请重试。"})
            return
        self._json(202 if state["state"] in {"queued", "running"} else 200, state)

    def list_directory(self, path):
        self.send_error(404)
        return None

    def end_headers(self):
        if getattr(self, "api_origin", None):
            self.send_header("Access-Control-Allow-Origin", self.api_origin)
            self.send_header("Vary", "Origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        if getattr(self, "is_video", False):
            self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store" if self._api() else "no-cache")
        super().end_headers()

    def send_head(self):
        self.remaining = None
        path = Path(self.translate_path(self.path))
        self.is_video = path.suffix.lower() == ".mp4" and path.is_file()
        requested = self.headers.get("Range")
        if not self.is_video or not requested or len(requested) > 100:
            return super().send_head()
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", requested)
        if not match or not any(match.groups()):
            return super().send_head()
        source = path.open("rb")
        try:
            size = path.stat().st_size
            left, right = match.groups()
            start = int(left) if left else max(0, size - int(right))
            end = min(int(right), size - 1) if left and right else size - 1
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                source.close()
                return None
            source.seek(start)
            self.remaining = end - start + 1
            self.send_response(206)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("Content-Length", str(self.remaining))
            self.end_headers()
            return source
        except BaseException:
            source.close()
            raise

    def copyfile(self, source, output):
        if self.remaining is None:
            return super().copyfile(source, output)
        while self.remaining > 0:
            chunk = source.read(min(64 * 1024, self.remaining))
            if not chunk:
                break
            output.write(chunk)
            self.remaining -= len(chunk)


def install_startup():
    """Start only the local preview service at Windows sign-in. Generation requires a click."""
    import subprocess
    import winreg

    interpreter = Path(sys.executable).with_name("pythonw.exe")
    if not interpreter.is_file():
        raise ValueError("请使用带 pythonw.exe 的 Windows Python 安装")
    command = subprocess.list2cmdline([str(interpreter), "-B", str(Path(__file__).resolve())])
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run") as key:
        winreg.SetValueEx(key, "LcLXPicksPreview", 0, winreg.REG_SZ, command)


def main():
    parser = argparse.ArgumentParser(description="预览最近生成的 X 选题包")
    parser.add_argument("archive", type=Path, nargs="?", help="指定要预览的 ZIP")
    parser.add_argument("--port", type=int, default=18741, help="本机端口，默认 18741")
    parser.add_argument("--install-startup", action="store_true", help="Windows 登录时启动本机选题服务")
    args = parser.parse_args()
    if args.install_startup:
        try:
            install_startup()
        except (ImportError, OSError, ValueError) as error:
            parser.exit(1, f"无法注册本机启动项：{error}\n")
        print("已注册当前用户的选题服务启动项。")
        return
    if not 0 <= args.port <= 65535:
        parser.error("端口应在 0 至 65535 之间")
    try:
        archive = args.archive or latest_archive(PROJECT.parent / "Temp")
        with tempfile.TemporaryDirectory(prefix="x-picks-preview-") as scratch:
            from regenerate import Regenerator
            from publisher import Publisher

            history = SelectionHistory()
            site = PreviewSite(Path(scratch), history=history)
            batch = site.activate(archive)
            with ThreadingHTTPServer(("127.0.0.1", args.port), PreviewHandler) as server:
                server.preview_site = site
                server.selection_history = history
                from favorites import Favorites
                server.favorites = Favorites(PROJECT.parent / "Temp")
                server.regenerator = Regenerator(PROJECT.parent / "Temp" / "x-picks-regeneration", site.activate)
                server.publisher = Publisher(PROJECT.parent / "Temp" / "x-picks-publications")
                print(f"{batch['date']} · {len(batch['items'])} 条 · {archive.name}", flush=True)
                print(f"http://127.0.0.1:{server.server_port}/", flush=True)
                from x_imports import XImports, prior_event
                server.x_imports = XImports(PROJECT.parent / "Temp", resolve=lambda ident: prior_event(server, ident))
                from analytics_service import Analytics
                server.analytics = Analytics()
                server.analytics.start_scheduler()
                from comments_service import Comments
                server.comments = Comments()
                server.comments.start_scheduler()
                try:
                    server.serve_forever()
                finally:
                    server.comments.close()
                    server.analytics.close()
                    server.x_imports.close()
    except KeyboardInterrupt:
        pass
    except (BadZipFile, KeyError, OSError, ValueError) as error:
        parser.exit(1, f"无法启动本机预览：{error}\n")


if __name__ == "__main__":
    if sys.stderr is None:  # pythonw at Windows sign-in has no console.
        sys.stderr = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = sys.stderr
    main()
