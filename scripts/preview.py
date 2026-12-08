"""Preview a verified daily selection on this computer."""

import argparse
import re
import shutil
import tempfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zipfile import BadZipFile

from batch import validate_archive, validate_manifest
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


class PreviewHandler(SimpleHTTPRequestHandler):
    def list_directory(self, path):
        self.send_error(404)
        return None

    def end_headers(self):
        if getattr(self, "is_video", False):
            self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-cache")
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


def main():
    parser = argparse.ArgumentParser(description="预览最近生成的 X 选题包")
    parser.add_argument("archive", type=Path, nargs="?", help="指定要预览的 ZIP")
    parser.add_argument("--port", type=int, default=18741, help="本机端口，默认 18741")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("端口应在 0 至 65535 之间")
    try:
        archive = args.archive or latest_archive(PROJECT.parent / "Temp")
        with tempfile.TemporaryDirectory(prefix="x-picks-preview-") as scratch:
            root = Path(scratch)
            batch = validate_archive(archive, root)
            for asset in ("index.html", "style.css", "app.js", "feedback.js"):
                shutil.copyfile(PROJECT / "site" / asset, root / asset)
            embed_media_sizes(root, validate_manifest(batch))
            handler = partial(PreviewHandler, directory=str(root))
            with ThreadingHTTPServer(("127.0.0.1", args.port), handler) as server:
                print(f"{batch['date']} · {len(batch['items'])} 条 · {archive.name}", flush=True)
                print(f"http://127.0.0.1:{server.server_port}/", flush=True)
                server.serve_forever()
    except KeyboardInterrupt:
        pass
    except (BadZipFile, KeyError, OSError, ValueError) as error:
        parser.exit(1, f"无法启动本机预览：{error}\n")


if __name__ == "__main__":
    main()
