"""Import one public X status. No account, cookies or caller-provided download hosts."""
import hashlib
from html import unescape
from http.client import HTTPException
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from PIL import Image

_MIB = 1024 ** 2
_POST_HOSTS = {prefix + host for prefix in ("", "www.", "mobile.") for host in ("x.com", "twitter.com")}
_STATUS = re.compile(r"/([A-Za-z0-9_]{1,15}|i/web)/status/([1-9][0-9]{0,19})(?:/(?:photo|video)/[1-4])?/?")
_BAD_LINK = "请粘贴完整的 X 帖子链接，例如 https://x.com/作者/status/帖子编号。"


def normalize_x_url(url):
    """Strip share parameters and attachment suffixes. The ID identifies the post."""
    if not isinstance(url, str):
        raise ValueError(_BAD_LINK)
    url = url.strip()
    if len(url) > 4096 or re.search(r"[\x00-\x20\\\x7f]", url):
        raise ValueError(_BAD_LINK)
    try:
        parsed = urlsplit(url if "://" in url else "https://" + url)
    except ValueError:
        raise ValueError(_BAD_LINK) from None
    match = _STATUS.fullmatch(parsed.path)
    if not match or parsed.scheme not in ("http", "https") or parsed.netloc.lower() not in _POST_HOSTS:
        raise ValueError(_BAD_LINK)
    author, ident = match.groups()
    return "https://x.com/{}/status/{}".format("i" if author == "i/web" else author, ident)


class _NoRedirect(HTTPRedirectHandler):
    # All fetches must use a fixed endpoint or a verified X media URL.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _read(url, limit, sink=None, timeout=15):
    request = Request(url, headers={"Accept-Encoding": "identity", "User-Agent": "X-Picks/1.0"})
    deadline = time.monotonic() + timeout
    try:
        with build_opener(_NoRedirect).open(request, timeout=min(timeout, 15)) as response:
            size = response.headers.get("Content-Length")
            if response.status != 200 or size and not size.isdecimal():
                raise RuntimeError("X 返回的内容不完整，请稍后重试。")
            if size and int(size) > limit:
                raise RuntimeError("原帖内容超过单次导入大小上限。")
            data = bytearray()
            total = 0
            while True:
                if time.monotonic() > deadline:
                    raise RuntimeError("读取 X 超时，请稍后重试。")
                chunk = response.read1(min(256 * 1024, limit - total + 1))
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise RuntimeError("原帖内容超过单次导入大小上限。")
                if sink is not None:
                    sink.write(chunk)
                else:
                    data.extend(chunk)
            if not total or size and total != int(size):
                raise RuntimeError("从 X 获取的内容不完整，请重试。")
            return data
    except (HTTPException, OSError, ValueError):
        raise RuntimeError("无法读取 X 公开内容，请检查网络和帖子可见性后重试。") from None


def _json(url):
    try:
        item = json.loads(_read(url, 2 * _MIB))
        if isinstance(item, dict):
            return item
    except (ValueError, RecursionError):
        pass
    raise RuntimeError("X 暂未返回有效的帖子数据，请稍后重试。")


def _post(ident):
    # Syndication returns only the preview of a long post. Only after verifying
    # public visibility, use its numeric ID to retrieve and cross-check the rest.
    raw = _json(f"https://cdn.syndication.twimg.com/tweet-result?id={ident}&lang=en&token=0")
    user = raw.get("user") or {}
    author = user.get("screen_name", "")
    if (raw.get("id_str") != ident or not re.fullmatch(r"[A-Za-z0-9_]{1,15}", author)
            or user.get("protected") or raw.get("__typename") != "Tweet"):
        raise ValueError("找不到可读取的公开帖子，请确认原帖未删除且可公开访问。")
    text = raw.get("text") or ""
    entities = raw.get("entities") or {}
    for media in entities.get("media") or []:
        text = text.replace(media.get("url", ""), "")
    links = []
    for link in entities.get("urls") or []:
        if link.get("expanded_url") and link.get("url"):
            links.append(link["expanded_url"])
            text = text.replace(link["url"], link["expanded_url"])
    text = unescape(text).strip()
    views = None
    if raw.get("note_tweet"):
        try:
            full = _json(f"https://api.fxtwitter.com/i/status/{ident}").get("tweet") or {}
        except RuntimeError:
            raise RuntimeError("暂时无法读取 X 长帖全文，已停止导入，请稍后重试。") from None
        by = full.get("author") or {}
        body = full.get("text") or ""
        preview = " ".join(text.split()).rstrip("…")
        normalized = " ".join(body.split())
        if (full.get("id") != ident or by.get("screen_name", "").lower() != author.lower()
                or by.get("protected") or not user.get("id_str") or by.get("id") != user["id_str"]
                or not preview or len(normalized) < len(preview) or not normalized.startswith(preview[:120])):
            raise RuntimeError("未能核对 X 长帖全文，已停止导入以免文案缺失。")
        text = body.strip()
        links = [item["replacement"] for item in (full.get("raw_text") or {}).get("facets", [])
                 if item.get("type") == "url" and item.get("replacement")]
        if type(full.get("views")) is int:
            views = full["views"]
    source = {"id": ident, "url": f"https://x.com/{author}/status/{ident}", "author": author,
              "name": user.get("name") or author, "lang": raw.get("lang") or "und", "text": text,
              "created_at": raw.get("created_at", ""), "views": views,
              "links": list(dict.fromkeys(link for link in links if re.fullmatch(r"https?://[^\s<>]+", link)))}
    attachments = raw.get("mediaDetails") or []
    if not attachments and (entities.get("media") or raw.get("photos") or raw.get("video")):
        raise RuntimeError("X 未提供可用的原始附件，无法完整导入。")
    if not text and not attachments:
        raise ValueError("这条帖子没有可导入的正文或附件。")
    return source, attachments


def _media_url(link, host):
    if not isinstance(link, str) or len(link) > 4096 or re.search(r"[\x00-\x20\\\x7f]", link):
        raise ValueError("X 返回的附件地址无效。")
    parsed = urlsplit(link)
    if parsed.scheme != "https" or parsed.netloc != host or parsed.fragment:
        raise ValueError("原帖附件不在 X 的公开素材域名下。")
    return parsed


def _download(item, target, remaining):
    kind = item.get("type")
    if kind == "photo":
        url = _media_url(item.get("media_url_https"), "pbs.twimg.com")
        if not re.fullmatch(r"/media/[\w-]+\.(?:png|jpe?g)", url.path, re.ASCII | re.I):
            raise ValueError("暂不支持这条帖子的图片格式。")
        sources = [f"https://pbs.twimg.com{url.path}:orig", f"https://pbs.twimg.com{url.path}"]
        remaining = min(remaining, 32 * _MIB)
    elif kind in ("video", "animated_gif"):
        variants = [v for v in (item.get("video_info") or {}).get("variants", [])
                    if v.get("content_type") == "video/mp4"]
        sources = [v["url"] for v in sorted(variants, key=lambda v: v.get("bitrate", 0), reverse=True)]
        if not sources:
            raise ValueError("该视频缺少可直接下载的 MP4 原片。")
        for link in sources:
            if not _media_url(link, "video.twimg.com").path.endswith(".mp4"):
                raise ValueError("X 视频附件地址无效。")
    else:
        raise ValueError("该帖包含暂不支持的附件类型。")
    # Highest bitrate first. A missing/oversized rendition need not block the next one.
    for link in sources[:6]:
        try:
            with target.open("wb") as stream:
                _read(link, remaining, stream, timeout=90)
            return kind
        except RuntimeError as exc:
            failure = exc
    raise failure


def _picture(path):
    try:
        with Image.open(path) as img:
            if img.format not in ("JPEG", "PNG") or img.width * img.height > 64_000_000 or getattr(img, "n_frames", 1) != 1:
                raise ValueError("X 图片格式或尺寸不受支持。")
            suffix = ".png" if img.format == "PNG" else ".jpg"
            img.load()
        return suffix
    except (OSError, Image.DecompressionBombError, SyntaxError):
        raise ValueError("原图不完整或无法解码，请重新导入。") from None


def _poster(video, frame):
    with video.open("rb") as stream:
        if stream.read(12)[4:8] != b"ftyp":
            raise ValueError("视频内容不是有效的 MP4 文件。")
    # Local input only. Decode a real, representative frame rather than using
    # a possibly unrelated social-preview image or an externally hosted poster.
    try:
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-protocol_whitelist", "file,pipe",
                        "-f", "mov", "-i", str(video), "-vf", "thumbnail=8", "-frames:v", "1",
                        "-q:v", "2", "-y", str(frame)], check=True, capture_output=True, timeout=30)
        _picture(frame)
    except FileNotFoundError:
        raise RuntimeError("未找到 FFmpeg 可执行文件，无法生成发布封面。") from None
    except subprocess.SubprocessError:
        raise RuntimeError("视频解码失败，无法生成发布封面。") from None


def _store(path, folder, extension):
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    name = digest + extension
    path.replace(folder / name)
    return "media/" + name


def fetch_x_post(url, directory):
    """Return the canonical source and existing batch-compatible, content-addressed media."""
    ident = normalize_x_url(url).rsplit("/", 1)[1]
    try:
        source, items = _post(ident)
        if len(items) > 4:
            raise ValueError("单帖导入最多支持四个附件。")
        folder = Path(directory) / "media"
        folder.mkdir(exist_ok=True, parents=True)
        attachments = []
        remaining = 512 * _MIB
        with tempfile.TemporaryDirectory(dir=folder) as scratch:
            for item in items:
                temp = Path(scratch) / "attachment"
                kind = _download(item, temp, remaining)
                remaining -= temp.stat().st_size
                video = kind != "photo"
                ext = ".mp4" if video else _picture(temp)
                media = {"type": "video" if video else "image", "source": source["url"],
                         "filename": ("原片" if video else "原图") + ext, "ai_generated": False}
                if video:
                    frame = Path(scratch) / "poster.jpg"
                    _poster(temp, frame)
                    media["poster"] = _store(frame, folder, ".jpg")
                media["path"] = _store(temp, folder, ext)
                media["sha256"] = Path(media["path"]).stem
                attachments.append(media)
        first = next((a for a in attachments if a["type"] == "video"), attachments[0] if attachments else None)
        return {**source, "media": first, "attachments": attachments}
    except (KeyError, TypeError, AttributeError, IndexError):
        raise RuntimeError("X 帖子或附件数据不完整，暂时无法导入。") from None
