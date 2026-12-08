"""Open one locally exported X selection in the signed-in Ego browser on Windows."""

import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit
from zipfile import BadZipFile, ZipFile

from batch import EVENT, MANIFEST, MAX_MANIFEST_BYTES, MAX_SITE_BYTES, digest, require, timestamp, validate_manifest

PROJECT = Path(__file__).resolve().parents[1]
SCHEME = "xpicks-draft"
APP_NAME = "X 选题草稿"
MIME = {".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif"}


def parse_link(raw):
    require(len(raw) <= 430 and raw.isascii() and not re.search(r'[\x00-\x20"\\<>]', raw), "选题链接格式无效")
    url = urlsplit(raw)
    require(url.scheme == SCHEME and url.netloc == "compose" and not url.fragment, "未知的选题操作")
    parts = url.path.split("/")
    require(len(parts) == 3 and not parts[0] and re.fullmatch(r"\d{4}-\d{2}-\d{2}", parts[1])
            and EVENT.fullmatch(parts[2]), "选题标识无效")
    query = parse_qsl(url.query, strict_parsing=True, keep_blank_values=True, max_num_fields=1)
    require(len(query) == 1 and query[0][0] == "edition", "缺少选题版本")
    edition = query[0][1]
    require(timestamp(edition).date().isoformat() == parts[1], "选题日期与版本不一致")
    return parts[1], parts[2], edition


def find_entry(directory, day, event, edition):
    archives = sorted(directory.glob(f"x-picks-{day}*.zip"), key=lambda path: path.stat().st_mtime_ns, reverse=True)
    for path in archives:
        try:
            with ZipFile(path) as archive:
                info = archive.getinfo(MANIFEST)
                require(info.file_size <= MAX_MANIFEST_BYTES, "选题清单过大")
                manifest = json.loads(archive.read(info))
                if manifest.get("updated_at") != edition or manifest.get("date") != day:
                    continue
                attachments = validate_manifest(manifest)
                entry = next((item for item in manifest["items"] if item["id"] == event), None)
                if entry:
                    return path, entry, attachments
        except (BadZipFile, KeyError):
            continue
    raise ValueError("本机没有这个版本的选题。请刷新选题页重试，或使用网页版并下载素材。")


def prepare_request(link, directory, cache):
    path, entry, attachments = find_entry(directory, *parse_link(link))
    media = entry["media"]
    result = {"text": entry["body"], "media_file": None, "mime": None}
    if not media:
        return result
    name = media.get("preview_video") or media["path"]
    expected = attachments[name]
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / Path(name).name
    cutoff = time.time() - 7 * 86400
    for old in cache.iterdir():
        if old != target and re.fullmatch(r"[a-f0-9]{64}\.(mp4|png|jpe?g|gif)", old.name):
            try:
                if old.stat().st_mtime < cutoff:
                    old.unlink()
            except OSError:
                pass
    if not target.is_file() or digest(target) != expected:
        with ZipFile(path) as archive:
            info = archive.getinfo(name)
            require(0 < info.file_size <= MAX_SITE_BYTES, "原片大小异常")
            with tempfile.NamedTemporaryFile(dir=cache, delete=False) as stage:
                pending = Path(stage.name)
            try:
                with archive.open(info) as source, pending.open("wb") as output:
                    shutil.copyfileobj(source, output, 1024 * 1024)
                require(digest(pending) == expected, "原片指纹与选题包不符，请重新导出选题包。")
                os.replace(pending, target)
            finally:
                pending.unlink(missing_ok=True)
    result.update(media_file=str(target), mime=MIME[target.suffix])
    return result


def ego_browser():
    usual = Path.home() / ".local/share/ego/active_version_dir/ego-browser.exe"
    if usual.is_file():
        return usual
    found = shutil.which("ego-browser.exe")
    require(found, "未找到 Ego Browser。请安装并登录 X，或使用选题页上的网页版。")
    return Path(found).resolve()


def install():
    import winreg

    ego_browser()
    require((PROJECT / "scripts/x_draft.mjs").is_file(), "缺少 X 草稿脚本")
    pythonw = Path(sys.executable).with_name("pythonw.exe")
    require(pythonw.is_file(), "请用带 pythonw.exe 的 Windows Python 安装")
    root = rf"Software\Classes\{SCHEME}"
    command = f'"{pythonw}" -B "{Path(__file__).resolve()}" "%1"'
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, root) as previous:
            require(winreg.QueryValue(previous, "") == "URL:" + APP_NAME, "该协议已被其他应用使用")
    except FileNotFoundError:
        pass
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, root) as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, "URL:" + APP_NAME)
        winreg.SetValueEx(key, "URL Protocol", 0, winreg.REG_SZ, "")
        with winreg.CreateKey(key, r"shell\open\command") as action:
            winreg.SetValueEx(action, "", 0, winreg.REG_SZ, command)
    ctypes.windll.shell32.SHChangeNotify(0x08000000, 0, None, None)
    print("已为当前 Windows 用户启用 X 选题草稿。")


@contextmanager
def opening(root):
    import msvcrt

    root.mkdir(parents=True, exist_ok=True)
    with (root / "opening.lock").open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            yield False
            return
        try:
            yield True
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def same_opening(root, key):
    try:
        report = json.loads((root / "last-result.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return (report.get("state") == "opening"
            and (report.get("date"), report.get("id"), report.get("edition")) == key)


def record_status(root, key, state, detail=""):
    day, event, edition = key
    report = {"state": state, "date": day, "id": event, "edition": edition, "detail": detail, "time": time.time()}
    pending = root / "last-result.tmp"
    pending.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
    os.replace(pending, root / "last-result.json")


def run_editor(root, key, request):
    request = {**request, "draft_key": "/".join(key), "workspace_file": str(root / "workspace.json")}
    with tempfile.TemporaryDirectory(prefix="draft-", dir=root) as directory:
        request_path = Path(directory) / "request.json"
        request_path.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
        script = PROJECT / "scripts/x_draft.mjs"
        code = ("globalThis.xPicksDraftRequest=" + json.dumps(str(request_path)) +
                "; await import(" + json.dumps(script.as_uri()) + ")")
        try:
            result = subprocess.run([str(ego_browser()), "nodejs", "-e", code], cwd=PROJECT,
                                    capture_output=True, encoding="utf-8", errors="replace", timeout=215,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("X 准备草稿超时。请在草稿窗口检查进度，也可以从选题页再次打开。") from error
    output = result.stdout + "\n" + result.stderr
    if result.returncode == 0:
        markers = output.split()
        if "DRAFT_READY" in markers:
            return "ready"
        if "DRAFT_REOPENED" in markers:
            return "reopened"
        if "DRAFT_USER_EDITING" in markers:
            return "user_editing"
        if "DRAFT_LOGIN" in markers:
            return "login"
    diagnostic = next((line.partition("DRAFT_ERROR")[2].strip(" :") for line in output.splitlines()
                       if "DRAFT_ERROR" in line), "")
    raise RuntimeError(diagnostic[:300] or "未能确认 X 草稿已就绪。请检查 Ego 中的 X 登录状态及网络，然后重试。")


def open_draft(link):
    key = parse_link(link)
    root = Path(os.environ["LOCALAPPDATA"]) / "X Picks Draft"
    # Two different selections may arrive while the first video is uploading.
    # Serve them in turn, coalescing repeat clicks on the selection being prepared.
    started = time.monotonic()
    deadline = started + 450
    while time.monotonic() < deadline:
        with opening(root) as acquired:
            if acquired:
                record_status(root, key, "opening")
                try:
                    request = prepare_request(link, PROJECT.parent / "Temp", root / "media")
                    # A queued click may finish waiting after the writer has switched windows.
                    # Do not request foreground activation once its original gesture is stale.
                    request["activate"] = time.monotonic() - started < 2
                    state = run_editor(root, key, request)
                except Exception as error:
                    record_status(root, key, "error", str(error)[:300])
                    raise
                record_status(root, key, state)
                return
            if same_opening(root, key):
                return
        time.sleep(0.25)
    raise ValueError("草稿窗口长时间没有响应。请检查 Ego 中的草稿后重试。")


def main():
    try:
        require(os.name == "nt" and len(sys.argv) == 2, "用法：python scripts/draft_bridge.py --install")
        if sys.argv[1] == "--install":
            install()
        else:
            open_draft(sys.argv[1])
    except Exception as error:
        message = "打开 X 选题草稿失败。\n\n" + str(error)
        if os.name == "nt" and Path(sys.executable).stem.lower() == "pythonw":
            ctypes.windll.user32.MessageBoxW(None, message, APP_NAME, 0x30)
        else:
            print(message, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
